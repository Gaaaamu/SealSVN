import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostMessage } from "./host-messages.js";
import { DEFAULT_LOCALE, type Locale } from "./locale.js";
import { windowsPowerShellExecutable } from "./windows-powershell.js";

export const PICKER_TIMEOUT_MS = 10 * 60_000;
export const MAX_PICKER_OUTPUT_BYTES = 16 * 1024;

export class WorkingCopyPickerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkingCopyPickerUnavailableError";
  }
}

export class WorkingCopyPickerBusyError extends Error {
  constructor() {
    super("A native working-copy selection is already open.");
    this.name = "WorkingCopyPickerBusyError";
  }
}

export interface WorkingCopyPicker {
  pick(signal?: AbortSignal, locale?: Locale): Promise<string | undefined>;
  cancel?(): void;
}

export interface PickerOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
}

export interface PickerChildProcess {
  stdout: PickerOutputStream;
  stderr: PickerOutputStream;
  kill(): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number | null) => void): this;
}

export interface WorkingCopyPickerRuntime {
  platform: NodeJS.Platform;
  spawn(
    command: string,
    args: readonly string[],
    options: {
      shell: false;
      windowsHide: true;
      stdio: ["ignore", "pipe", "pipe"];
    },
  ): PickerChildProcess;
}

export type WorkingCopyPickerPrompt = (signal: AbortSignal, locale: Locale) => Promise<string | undefined>;

function helperPath(): string {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return resolve(pluginRoot, "scripts", "windows-working-copy-picker.ps1");
}

const defaultRuntime: WorkingCopyPickerRuntime = {
  platform: process.platform,
  spawn: (command, args, options) => spawn(command, [...args], options),
};

export function runWindowsPicker(
  signal: AbortSignal,
  runtime: WorkingCopyPickerRuntime = defaultRuntime,
  locale: Locale = DEFAULT_LOCALE,
): Promise<string | undefined> {
  if (runtime.platform !== "win32") {
    return Promise.reject(
      new WorkingCopyPickerUnavailableError("Native working-copy selection is unavailable on this platform."),
    );
  }
  if (signal.aborted) {
    return Promise.reject(
      new WorkingCopyPickerUnavailableError("Native working-copy selection was cancelled."),
    );
  }
  return new Promise<string | undefined>((resolvePromise, rejectPromise) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let child: PickerChildProcess | undefined;
    const finish = (error?: Error, selectedPath?: string) => {
      if (settled) return;
      settled = true;
      if (timeout !== undefined) clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      if (error) rejectPromise(error);
      else resolvePromise(selectedPath);
    };
    const terminate = (error: Error) => {
      if (settled) return;
      try {
        child?.kill();
      } catch {
        // The original bounded failure remains the useful diagnostic.
      }
      finish(error);
    };
    const cancel = () => {
      terminate(new WorkingCopyPickerUnavailableError("Native working-copy selection was cancelled."));
    };
    const collect = (target: Buffer[], chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += buffer.length;
      if (outputBytes > MAX_PICKER_OUTPUT_BYTES) {
        terminate(
          new WorkingCopyPickerUnavailableError("Native working-copy selection returned too much output."),
        );
        return;
      }
      target.push(buffer);
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) {
      cancel();
      return;
    }
    try {
      child = runtime.spawn(
        windowsPowerShellExecutable(),
        [
          "-NoLogo",
          "-NoProfile",
          "-STA",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          helperPath(),
          "-Title",
          hostMessage(locale, "native.workingCopyPicker.title"),
        ],
        {
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (error) {
      finish(new WorkingCopyPickerUnavailableError(
        `Native working-copy selection could not start: ${error instanceof Error ? error.message : String(error)}`,
      ));
      return;
    }
    if (settled) {
      try {
        child.kill();
      } catch {
        // The cancellation already settled the request.
      }
      return;
    }
    child.stdout.on("data", (chunk) => collect(stdout, chunk));
    child.stderr.on("data", (chunk) => collect(stderr, chunk));
    child.once("error", (error) => {
      finish(new WorkingCopyPickerUnavailableError(`Native working-copy selection could not start: ${error.message}`));
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        const diagnostic = Buffer.concat(stderr).toString("utf8").trim();
        finish(new WorkingCopyPickerUnavailableError(
          diagnostic || `Native working-copy selection exited with code ${code ?? "unknown"}.`,
        ));
        return;
      }
      let result: unknown;
      try {
        result = JSON.parse(Buffer.concat(stdout).toString("utf8")) as unknown;
      } catch {
        finish(new WorkingCopyPickerUnavailableError("Native working-copy selection returned invalid JSON."));
        return;
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        finish(new WorkingCopyPickerUnavailableError("Native working-copy selection returned an invalid result."));
        return;
      }
      const candidate = result as { selected?: unknown; path?: unknown };
      if (candidate.selected === false) {
        finish();
        return;
      }
      if (candidate.selected !== true || typeof candidate.path !== "string" || candidate.path.length === 0) {
        finish(new WorkingCopyPickerUnavailableError("Native working-copy selection returned an invalid path."));
        return;
      }
      finish(undefined, candidate.path);
    });
    timeout = setTimeout(() => {
      terminate(new WorkingCopyPickerUnavailableError("Native working-copy selection timed out."));
    }, PICKER_TIMEOUT_MS);
  });
}

export class NativeWorkingCopyPicker implements WorkingCopyPicker {
  private pending: Promise<string | undefined> | undefined;
  private controller: AbortController | undefined;

  constructor(
    private readonly prompt: WorkingCopyPickerPrompt = (signal, locale) => runWindowsPicker(signal, defaultRuntime, locale),
  ) {}

  pick(signal?: AbortSignal, locale: Locale = DEFAULT_LOCALE): Promise<string | undefined> {
    if (this.pending) {
      return Promise.reject(new WorkingCopyPickerBusyError());
    }
    const controller = new AbortController();
    this.controller = controller;
    const cancelFromRequest = () => controller.abort();
    signal?.addEventListener("abort", cancelFromRequest, { once: true });
    if (signal?.aborted) controller.abort();
    const pending = Promise.resolve().then(() => this.prompt(controller.signal, locale)).finally(() => {
      signal?.removeEventListener("abort", cancelFromRequest);
      if (this.pending === pending) {
        this.pending = undefined;
        this.controller = undefined;
      }
    });
    this.pending = pending;
    return pending;
  }

  cancel(): void {
    this.controller?.abort();
  }
}
