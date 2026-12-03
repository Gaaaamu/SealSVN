import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import {
  AUTOMATION_SCRIPT_EXTENSIONS,
  type AutomationScriptExtension,
} from "./automation-profiles.js";
import { nativeTextEncoding } from "./windows-encoding.js";
import { windowsPowerShellExecutable, windowsSystem32Executable } from "./windows-powershell.js";

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface AutomationRunRequest {
  scriptPath: string;
  extension: AutomationScriptExtension;
  workingDirectory: string;
  signal: AbortSignal;
  onStdoutLine(line: string): void;
  onStderrLine(line: string): void;
}

export interface AutomationScriptRunner {
  run(request: AutomationRunRequest): Promise<void>;
  openForEditing(scriptPath: string): Promise<void>;
}

interface AutomationRunChildProcess {
  stdout: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    destroy(): void;
  };
  stderr: {
    on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
    destroy(): void;
  };
  kill(): boolean;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null) => void): unknown;
}

export class AutomationRunnerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationRunnerError";
  }
}
function runnerHelperPath(): string {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  return resolve(pluginRoot, "scripts", "windows-run-automation.ps1");
}

async function assertRunnableScript(scriptPath: string, extension: AutomationScriptExtension): Promise<void> {
  if (!path.isAbsolute(scriptPath)) throw new AutomationRunnerError("The registered automation script path is invalid.");
  if (!(AUTOMATION_SCRIPT_EXTENSIONS as readonly string[]).includes(path.extname(scriptPath).toLowerCase())) {
    throw new AutomationRunnerError("The registered automation script type is not supported.");
  }
  if (path.extname(scriptPath).toLowerCase() !== extension) {
    throw new AutomationRunnerError("The registered automation script type changed after it was selected.");
  }
  let metadata;
  try {
    metadata = await stat(scriptPath);
  } catch {
    throw new AutomationRunnerError("The registered automation script file is no longer available.");
  }
  if (!metadata.isFile()) throw new AutomationRunnerError("The registered automation script is no longer a regular file.");
}

export class NativeOutputLineDecoder {
  private readonly decoder = iconv.getDecoder(nativeTextEncoding());
  private pending = "";

  constructor(private readonly emit: (line: string) => void) {}

  write(chunk: Buffer): void {
    this.pending += this.decoder.write(chunk);
    for (;;) {
      const newline = this.pending.indexOf("\n");
      if (newline < 0) return;
      const line = this.pending.slice(0, newline).replace(/\r$/u, "");
      this.pending = this.pending.slice(newline + 1);
      if (line) this.emit(line);
    }
  }

  end(): void {
    this.pending += this.decoder.end();
    const line = this.pending.replace(/\r$/u, "");
    if (line) this.emit(line);
    this.pending = "";
  }
}

export class WindowsAutomationScriptRunner implements AutomationScriptRunner {
  async run(request: AutomationRunRequest): Promise<void> {
    if (process.platform !== "win32") {
      throw new AutomationRunnerError("Automation scripts are currently available on Windows only.");
    }
    if (request.signal.aborted) throw new AutomationRunnerError("Automation script was cancelled.");
    await assertRunnableScript(request.scriptPath, request.extension);
    if (request.signal.aborted) throw new AutomationRunnerError("Automation script was cancelled.");
    const executable = request.extension === ".exe" ? request.scriptPath : windowsPowerShellExecutable();
    const args = request.extension === ".ps1"
      ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", request.scriptPath]
      : request.extension === ".exe"
        ? []
        : [
            "-NoLogo",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            runnerHelperPath(),
            "-ScriptPath",
            request.scriptPath,
            "-WorkingDirectory",
            request.workingDirectory,
          ];
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const stdoutDecoder = new NativeOutputLineDecoder(request.onStdoutLine);
      const stderrDecoder = new NativeOutputLineDecoder(request.onStderrLine);
      let child: AutomationRunChildProcess | undefined;
      let outputBytes = 0;
      let terminalError: Error | undefined;
      let settled = false;
      let cancellationRequested = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        request.signal.removeEventListener("abort", cancel);
        if (error) rejectPromise(error);
        else resolvePromise();
      };
      const cancelledError = () => new AutomationRunnerError("Automation script was cancelled.");
      const destroyOutput = () => {
        try {
          child?.stdout.destroy();
        } catch {
          // A terminal outcome is already known; stream cleanup is best-effort.
        }
        try {
          child?.stderr.destroy();
        } catch {
          // A terminal outcome is already known; stream cleanup is best-effort.
        }
      };
      const cancel = () => {
        cancellationRequested = true;
        if (!child || settled) return;
        try {
          if (!child.kill()) {
            // No exit is guaranteed when the runtime cannot confirm delivery.
            // Settle the request and release our handles without claiming that
            // the operating-system process itself has terminated.
            destroyOutput();
            finish(cancelledError());
          }
        } catch {
          // A throwing runtime cannot provide a reliable future exit boundary.
          destroyOutput();
          finish(cancelledError());
        }
      };
      const completeAfterScriptExit = (code: number | null) => {
        if (settled) return;
        // A script can launch an editor or another long-running tool. That
        // descendant may keep inherited output handles open after the script
        // host exits, so the host exit is the automation completion boundary.
        setImmediate(() => {
          if (settled) return;
          stdoutDecoder.end();
          stderrDecoder.end();
          destroyOutput();
          if (terminalError) {
            finish(terminalError);
            return;
          }
          if (request.signal.aborted) {
            finish(new AutomationRunnerError("Automation script was cancelled."));
            return;
          }
          if (code !== 0) {
            finish(new AutomationRunnerError(`Automation script exited with code ${code ?? "unknown"}.`));
            return;
          }
          finish();
        });
      };
      const collect = (chunk: Buffer | string, decoder: NativeOutputLineDecoder) => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        outputBytes += buffer.length;
        if (outputBytes > MAX_OUTPUT_BYTES) {
          terminalError ??= new AutomationRunnerError("Automation script output exceeded the 16 MiB safety limit.");
          try {
            if (!child?.kill()) {
              destroyOutput();
              finish(terminalError);
            }
          } catch {
            destroyOutput();
            finish(terminalError);
          }
          return;
        }
        decoder.write(buffer);
      };
      request.signal.addEventListener("abort", cancel, { once: true });
      if (request.signal.aborted) {
        finish(cancelledError());
        return;
      }
      let spawnedChild: AutomationRunChildProcess;
      try {
        spawnedChild = spawn(executable, args, {
          cwd: request.workingDirectory,
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish(
          cancellationRequested || request.signal.aborted
            ? cancelledError()
            : new AutomationRunnerError(
                `Automation script could not start: ${error instanceof Error ? error.message : String(error)}`,
              ),
        );
        return;
      }
      child = spawnedChild;
      spawnedChild.stdout.on("data", (chunk) => collect(chunk, stdoutDecoder));
      spawnedChild.stderr.on("data", (chunk) => collect(chunk, stderrDecoder));
      spawnedChild.once("error", (error) => {
        finish(
          cancellationRequested || request.signal.aborted
            ? cancelledError()
            : new AutomationRunnerError(`Automation script could not start: ${error.message}`),
        );
      });
      spawnedChild.once("exit", completeAfterScriptExit);
      if (cancellationRequested || request.signal.aborted) cancel();
    });
  }

  async openForEditing(scriptPath: string): Promise<void> {
    if (process.platform !== "win32") throw new AutomationRunnerError("Automation script editing is currently available on Windows only.");
    const extension = path.extname(scriptPath).toLowerCase() as AutomationScriptExtension;
    await assertRunnableScript(scriptPath, extension);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(windowsSystem32Executable("notepad.exe"), [scriptPath], {
        detached: true,
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", (error) => rejectPromise(new AutomationRunnerError(`Script editor could not start: ${error.message}`)));
      child.once("spawn", () => {
        child.unref();
        resolvePromise();
      });
    });
  }
}
