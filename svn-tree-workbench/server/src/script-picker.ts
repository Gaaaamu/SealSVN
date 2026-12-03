import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostMessage } from "./host-messages.js";
import { DEFAULT_LOCALE, type Locale } from "./locale.js";
import { windowsPowerShellExecutable } from "./windows-powershell.js";

export const SCRIPT_PICKER_TIMEOUT_MS = 10 * 60_000;
export const MAX_SCRIPT_PICKER_OUTPUT_BYTES = 16 * 1024;

export class ScriptPickerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptPickerUnavailableError";
  }
}

export class ScriptPickerBusyError extends Error {
  constructor() {
    super("A native automation script selection is already open.");
    this.name = "ScriptPickerBusyError";
  }
}

export interface ScriptPicker {
  pick(signal?: AbortSignal, locale?: Locale): Promise<string | undefined>;
  cancel?(): void;
}

export interface ScriptPickerOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
}

export interface ScriptPickerChildProcess {
  stdout: ScriptPickerOutputStream;
  stderr: ScriptPickerOutputStream;
  kill(): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number | null) => void): this;
}

export interface ScriptPickerRuntime {
  platform: NodeJS.Platform;
  spawn(
    command: string,
    args: readonly string[],
    options: {
      shell: false;
      windowsHide: true;
      stdio: ["ignore", "pipe", "pipe"];
    },
  ): ScriptPickerChildProcess;
}

export type ScriptPickerPrompt = (signal: AbortSignal, locale: Locale) => Promise<string | undefined>;

function helperPath(): string {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return resolve(pluginRoot, "scripts", "windows-script-picker.ps1");
}

const defaultRuntime: ScriptPickerRuntime = {
  platform: process.platform,
  spawn: (command, args, options) => spawn(command, [...args], options),
};

export function runWindowsScriptPicker(
  signal: AbortSignal,
  runtime: ScriptPickerRuntime = defaultRuntime,
  locale: Locale = DEFAULT_LOCALE,
): Promise<string | undefined> {
  if (runtime.platform !== "win32") {
    return Promise.reject(
      new ScriptPickerUnavailableError("Native automation script selection is unavailable on this platform."),
    );
  }
  if (signal.aborted) {
    return Promise.reject(
      new ScriptPickerUnavailableError("Native automation script selection was cancelled."),
    );
  }

  return new Promise<string | undefined>((resolvePromise, rejectPromise) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let child: ScriptPickerChildProcess | undefined;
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
      terminate(new ScriptPickerUnavailableError("Native automation script selection was cancelled."));
    };
    const collect = (target: Buffer[], chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += buffer.length;
      if (outputBytes > MAX_SCRIPT_PICKER_OUTPUT_BYTES) {
        terminate(new ScriptPickerUnavailableError("Native automation script selection returned too much output."));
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
          hostMessage(locale, "native.scriptPicker.title"),
          "-Filter",
          hostMessage(locale, "native.scriptPicker.filter"),
        ],
        { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (error) {
      finish(new ScriptPickerUnavailableError(
        `Native automation script selection could not start: ${error instanceof Error ? error.message : String(error)}`,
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

    timeout = setTimeout(() => {
      terminate(new ScriptPickerUnavailableError("Native automation script selection timed out."));
    }, SCRIPT_PICKER_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => collect(stdout, chunk));
    child.stderr.on("data", (chunk) => collect(stderr, chunk));
    child.once("error", (error) => {
      finish(new ScriptPickerUnavailableError(`Native automation script selection could not start: ${error.message}`));
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        const diagnostic = Buffer.concat(stderr).toString("utf8").trim();
        finish(new ScriptPickerUnavailableError(
          diagnostic || `Native automation script selection exited with code ${code ?? "unknown"}.`,
        ));
        return;
      }
      let result: unknown;
      try {
        result = JSON.parse(Buffer.concat(stdout).toString("utf8")) as unknown;
      } catch {
        finish(new ScriptPickerUnavailableError("Native automation script selection returned invalid JSON."));
        return;
      }
      if (!result || typeof result !== "object" || Array.isArray(result)) {
        finish(new ScriptPickerUnavailableError("Native automation script selection returned an invalid result."));
        return;
      }
      const candidate = result as { selected?: unknown; path?: unknown };
      if (candidate.selected === false) {
        finish();
        return;
      }
      if (candidate.selected !== true || typeof candidate.path !== "string" || candidate.path.length === 0) {
        finish(new ScriptPickerUnavailableError("Native automation script selection returned an invalid path."));
        return;
      }
      finish(undefined, candidate.path);
    });
  });
}

export class NativeScriptPicker implements ScriptPicker {
  private pending: Promise<string | undefined> | undefined;
  private controller: AbortController | undefined;

  constructor(
    private readonly prompt: ScriptPickerPrompt = (signal, locale) => runWindowsScriptPicker(signal, defaultRuntime, locale),
  ) {}

  pick(signal?: AbortSignal, locale: Locale = DEFAULT_LOCALE): Promise<string | undefined> {
    if (this.pending) return Promise.reject(new ScriptPickerBusyError());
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
