import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import path from "node:path";
import iconv from "iconv-lite";
import type { SvnCredentials } from "./credentials.js";
import { createUtf8LineFallbackDecoder, nativeTextEncoding, type StreamTextDecoder } from "./windows-encoding.js";

export interface RunSvnOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
  outputEncoding?: "utf8" | "native" | "buffer";
  credentials?: SvnCredentials;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface SvnRunResult {
  stdout: string;
  stdoutBuffer?: Buffer;
  stderr: string;
  exitCode: number;
}

export interface SvnRunnerClient {
  readonly executable: string;
  run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult>;
}

interface SvnExecutableResolverOptions {
  platform?: NodeJS.Platform;
  environment?: Readonly<Record<string, string | undefined>>;
  isExecutableFile?: (candidate: string, platform: NodeJS.Platform) => boolean;
  canonicalize?: (candidate: string) => string;
}

function executableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function unquotePathEntry(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith("\"") && trimmed.endsWith("\"")
    ? trimmed.slice(1, -1)
    : trimmed;
}

export function findSvnExecutable(
  explicit?: string,
  options: SvnExecutableResolverOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const isExecutableFile = options.isExecutableFile ?? executableFile;
  const canonicalize = options.canonicalize ?? realpathSync.native;
  const configured = explicit || environment.SVN_TREE_WORKBENCH_SVN;
  if (configured) {
    if (!pathApi.isAbsolute(configured)) {
      throw new Error("SVN executable configuration must be an absolute path.");
    }
    if (!isExecutableFile(configured, platform)) {
      throw new Error("SVN executable configuration does not identify an executable file.");
    }
    const resolved = canonicalize(configured);
    if (!pathApi.isAbsolute(resolved)) {
      throw new Error("SVN executable configuration did not resolve to an absolute path.");
    }
    return resolved;
  }

  const defaultCandidates: string[] = [];
  if (platform === "win32") {
    const programFileRoots = [
      environment.ProgramFiles,
      environment["ProgramFiles(x86)"],
    ].filter((programFiles): programFiles is string => (
      Boolean(programFiles) && path.win32.isAbsolute(programFiles!)
    ));
    if (!programFileRoots.length) programFileRoots.push("C:\\Program Files");
    for (const programFiles of programFileRoots) {
      for (const relativePath of [
        ["TortoiseSVN", "bin", "svn.exe"],
        ["SlikSvn", "bin", "svn.exe"],
        ["VisualSVN Server", "bin", "svn.exe"],
      ]) {
        const candidate = path.win32.join(programFiles, ...relativePath);
        if (!defaultCandidates.includes(candidate)) defaultCandidates.push(candidate);
      }
    }
  }

  const executableName = platform === "win32" ? "svn.exe" : "svn";
  const pathValue = platform === "win32"
    ? environment.Path ?? environment.PATH ?? ""
    : environment.PATH ?? "";
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const pathCandidates = pathValue
    .split(pathDelimiter)
    .map(unquotePathEntry)
    .filter((entry) => entry.length > 0 && pathApi.isAbsolute(entry))
    .map((entry) => pathApi.join(entry, executableName));

  for (const candidate of [...defaultCandidates, ...pathCandidates]) {
    if (!isExecutableFile(candidate, platform)) continue;
    try {
      const resolved = canonicalize(candidate);
      if (pathApi.isAbsolute(resolved)) return resolved;
    } catch {
      // Keep searching other trusted absolute candidates.
    }
  }

  // Preserve a stable, absolute health-check failure when SVN is not installed.
  return platform === "win32"
    ? defaultCandidates[0] ?? "C:\\Program Files\\TortoiseSVN\\bin\\svn.exe"
    : "/usr/bin/svn";
}

export class SvnCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(message: string, exitCode: number | null, stderr: string) {
    super(message);
    this.name = "SvnCommandError";
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export class SvnRunner implements SvnRunnerClient {
  readonly executable: string;

  constructor(executable?: string) {
    this.executable = findSvnExecutable(executable);
  }

  protected spawnChild(
    executable: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess {
    return spawn(executable, [...args], options);
  }

  run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    if (options.signal?.aborted) {
      return Promise.reject(new SvnCommandError("SVN command was cancelled.", null, ""));
    }
    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxOutputBytes = options.maxOutputBytes ?? 128 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const rawStdout = options.outputEncoding === "buffer";
      if (rawStdout && options.onStdoutLine) {
        reject(new SvnCommandError("Raw SVN output cannot be combined with line callbacks.", null, ""));
        return;
      }
      const commandArguments = [...args];
      let passwordInput: Buffer | undefined;
      const clearPasswordInput = () => {
        passwordInput?.fill(0);
        passwordInput = undefined;
      };
      if (options.credentials) {
        if (!commandArguments.length) {
          reject(new SvnCommandError("SVN command is missing its subcommand.", null, ""));
          return;
        }
        commandArguments.splice(
          1,
          0,
          "--username",
          options.credentials.username,
          "--password-from-stdin",
          "--no-auth-cache",
        );
        passwordInput = Buffer.from(options.credentials.password);
      }
      let child: ChildProcess;
      try {
        child = this.spawnChild(
          this.executable,
          commandArguments,
          {
            cwd: options.cwd,
            shell: false,
            windowsHide: true,
            stdio: [passwordInput ? "pipe" : "ignore", "pipe", "pipe"],
          },
        );
      } catch (error) {
        clearPasswordInput();
        const message = error instanceof Error ? error.message : String(error);
        reject(new SvnCommandError(`Unable to start svn.exe: ${message}`, null, ""));
        return;
      }
      const encoding = options.outputEncoding === "native" || rawStdout ? nativeTextEncoding() : "utf8";
      const stdoutDecoder = rawStdout ? undefined : iconv.getDecoder(encoding);
      // svn.exe writes OS error text (e.g. E731001 host lookup failures) in the ANSI code page even
      // when the rest of stderr is ASCII/UTF-8, so UTF-8 stderr falls back to the native encoding per line.
      const stderrDecoder: StreamTextDecoder = encoding === "utf8"
        ? createUtf8LineFallbackDecoder()
        : iconv.getDecoder(encoding);
      const stdout: string[] = [];
      const stdoutBuffers: Buffer[] = [];
      const stderr: string[] = [];
      let stdoutLineBuffer = "";
      let stderrLineBuffer = "";
      let outputBytes = 0;
      let settled = false;
      let processExited = false;
      let processExitCode: number | null = null;
      let decodersEnded = false;
      let terminationError: SvnCommandError | undefined;
      let timer: NodeJS.Timeout | undefined;

      const safelyDestroy = (stream: { destroy(): unknown } | null | undefined) => {
        try {
          stream?.destroy();
        } catch {
          // The process has already exited; cleanup must not replace the original result.
        }
      };

      const emitLines = (value: string, stream: "stdout" | "stderr") => {
        const callback = stream === "stdout" ? options.onStdoutLine : options.onStderrLine;
        if (!callback) return;
        let lineBuffer = (stream === "stdout" ? stdoutLineBuffer : stderrLineBuffer) + value;
        let newlineIndex = lineBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const rawLine = lineBuffer.slice(0, newlineIndex);
          callback(rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine);
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          newlineIndex = lineBuffer.indexOf("\n");
        }
        if (stream === "stdout") stdoutLineBuffer = lineBuffer;
        else stderrLineBuffer = lineBuffer;
      };
      const collect = (
        target: string[],
        decoder: StreamTextDecoder | ReturnType<typeof iconv.getDecoder> | undefined,
        stream: "stdout" | "stderr",
      ) => (chunk: Buffer) => {
        if (settled) return;
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) {
          requestStop(new SvnCommandError("SVN command output exceeded the safety limit.", null, ""));
          return;
        }
        if (stream === "stdout" && rawStdout) {
          stdoutBuffers.push(Buffer.from(chunk));
          return;
        }
        if (!decoder) {
          requestStop(new SvnCommandError("SVN output decoder is unavailable.", null, ""));
          return;
        }
        const text = decoder.write(chunk);
        target.push(text);
        emitLines(text, stream);
      };

      const finishDecoders = () => {
        if (decodersEnded) return;
        decodersEnded = true;
        const stdoutTail = stdoutDecoder?.end() ?? "";
        const stderrTail = stderrDecoder.end() ?? "";
        stdout.push(stdoutTail);
        stderr.push(stderrTail);
        emitLines(stdoutTail, "stdout");
        emitLines(stderrTail, "stderr");
        if (options.onStdoutLine && stdoutLineBuffer) options.onStdoutLine(stdoutLineBuffer);
        if (options.onStderrLine && stderrLineBuffer) options.onStderrLine(stderrLineBuffer);
        stdoutLineBuffer = "";
        stderrLineBuffer = "";
      };

      const cleanup = (destroyStdio: boolean) => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        options.signal?.removeEventListener("abort", onAbort);
        if (destroyStdio) {
          safelyDestroy(child.stdin);
          safelyDestroy(child.stdout);
          safelyDestroy(child.stderr);
        }
        clearPasswordInput();
      };

      const settle = (exitCode: number | null, destroyStdio: boolean) => {
        if (settled) return;
        settled = true;
        cleanup(destroyStdio);
        try {
          finishDecoders();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          reject(new SvnCommandError(`Unable to decode SVN output: ${message}`, exitCode, stderr.join("").trim()));
          return;
        }
        const stdoutText = rawStdout ? "" : stdout.join("");
        const stdoutBuffer = rawStdout ? Buffer.concat(stdoutBuffers) : undefined;
        const stderrText = stderr.join("");
        if (terminationError) {
          reject(new SvnCommandError(terminationError.message, terminationError.exitCode, stderrText.trim()));
          return;
        }
        if (exitCode !== 0) {
          const authenticationHint = /authentication|authorization|credentials|E170001|E215004/i.test(stderrText)
            ? " SVN authentication failed; provide session credentials and retry."
            : "";
          const diagnostic = stderrText.trim().slice(0, 1200);
          reject(
            new SvnCommandError(
              `SVN command failed with exit code ${exitCode}.${authenticationHint}${diagnostic ? ` ${diagnostic}` : ""}`,
              exitCode,
              stderrText.trim(),
            ),
          );
          return;
        }
        resolve({
          stdout: stdoutText,
          ...(stdoutBuffer ? { stdoutBuffer } : {}),
          stderr: stderrText,
          exitCode: exitCode ?? 0,
        });
      };

      function requestStop(error: SvnCommandError): void {
        if (settled || terminationError) return;
        terminationError = error;
        try {
          child.kill();
        } catch {
          // A failed kill request is not proof that the OS process exited.
        }
        if (processExited) settle(processExitCode, true);
      }

      function onAbort(): void {
        requestStop(new SvnCommandError("SVN command was cancelled.", null, ""));
      }

      child.on("error", (error) => {
        const startError = new SvnCommandError(`Unable to start svn.exe: ${error.message}`, null, "");
        if (child.pid === undefined) {
          if (!terminationError) terminationError = startError;
          settle(null, true);
          return;
        }
        requestStop(startError);
      });
      child.on("exit", (exitCode) => {
        if (settled) return;
        processExited = true;
        processExitCode = exitCode;
        if (terminationError) settle(exitCode, true);
      });
      child.on("close", (exitCode) => {
        if (settled || terminationError) return;
        settle(exitCode ?? processExitCode, false);
      });

      const stdoutStream = child.stdout;
      const stderrStream = child.stderr;
      if (!stdoutStream || !stderrStream) {
        requestStop(new SvnCommandError("SVN command output streams were unavailable.", null, ""));
      } else {
        stdoutStream.on("data", collect(stdout, stdoutDecoder, "stdout"));
        stderrStream.on("data", collect(stderr, stderrDecoder, "stderr"));
        stdoutStream.on("error", (error) => {
          requestStop(new SvnCommandError(`Unable to read SVN stdout: ${error.message}`, null, ""));
        });
        stderrStream.on("error", (error) => {
          requestStop(new SvnCommandError(`Unable to read SVN stderr: ${error.message}`, null, ""));
        });
      }

      if (settled) return;
      timer = setTimeout(() => {
        requestStop(new SvnCommandError(`SVN command timed out after ${timeoutMs} ms.`, null, ""));
      }, timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();

      if (passwordInput) {
        if (!child.stdin) {
          clearPasswordInput();
          requestStop(new SvnCommandError("Unable to provide SVN credentials: stdin was unavailable.", null, ""));
        } else if (!terminationError) {
          child.stdin.on("error", (error) => {
            requestStop(new SvnCommandError(`Unable to provide SVN credentials: ${error.message}`, null, ""));
          });
          try {
            child.stdin.end(passwordInput, clearPasswordInput);
          } catch (error) {
            clearPasswordInput();
            const message = error instanceof Error ? error.message : String(error);
            requestStop(new SvnCommandError(`Unable to provide SVN credentials: ${message}`, null, ""));
          }
        } else {
          clearPasswordInput();
        }
      }
    });
  }
}
