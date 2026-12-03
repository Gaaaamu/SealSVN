import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { windowsPowerShellExecutable } from "./windows-powershell.js";

const MAX_ICON_KEYS = 128;
const MAX_ICON_BYTES = 128 * 1024;
export const MAX_FILE_ICON_HELPER_OUTPUT_BYTES = 4 * 1024 * 1024;
export const FILE_ICON_HELPER_TIMEOUT_MS = 8_000;
const POSITIVE_CACHE_MS = 30 * 60 * 1000;
const NEGATIVE_CACHE_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 512;
const MAX_CONCURRENT_PROVIDER_LOADS = 2;

export interface FileIconProvider {
  load(keys: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

interface CacheEntry {
  dataUrl: string | null;
  expiresAt: number;
}

export interface FileIconHelperReadable {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  destroy(): unknown;
}

export interface FileIconHelperWritable {
  on(event: "error", listener: (error: Error) => void): this;
  end(input: string): unknown;
  destroy(): unknown;
}

export interface FileIconHelperChildProcess {
  readonly pid: number | undefined;
  readonly stdin: FileIconHelperWritable | null;
  readonly stdout: FileIconHelperReadable | null;
  readonly stderr: FileIconHelperReadable | null;
  kill(): boolean;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "exit", listener: (code: number | null) => void): this;
  on(event: "close", listener: (code: number | null) => void): this;
}

export interface FileIconHelperRuntime {
  spawn(
    command: string,
    args: readonly string[],
    options: {
      windowsHide: true;
      shell: false;
      stdio: ["pipe", "pipe", "pipe"];
    },
  ): FileIconHelperChildProcess;
}

const defaultFileIconHelperRuntime: FileIconHelperRuntime = {
  spawn: (command, args, options) => (
    spawn(command, [...args], options) as unknown as FileIconHelperChildProcess
  ),
};

function iconHelperPath(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/windows-file-icons.ps1");
}

function isPngDataUrl(value: string): boolean {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match?.[1]) return false;
  const bytes = Buffer.from(match[1], "base64");
  return bytes.length > 0
    && bytes.length <= MAX_ICON_BYTES
    && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
}

export function normalizeFileIconKey(input: string): string | undefined {
  const key = input.normalize("NFC").trim().toLocaleLowerCase();
  if (key === "folder:closed" || key === "folder:open" || key === "file") return key;
  if (!key.startsWith("ext:.")) return undefined;
  const extension = key.slice("ext:".length);
  if (extension.length < 2 || extension.length > 65 || /[\\/:\0\r\n\t]/u.test(extension)) return undefined;
  return `ext:${extension}`;
}

export function runWindowsIconHelper(
  scriptPath: string,
  keys: readonly string[],
  runtime: FileIconHelperRuntime = defaultFileIconHelperRuntime,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    let child: FileIconHelperChildProcess;
    try {
      child = runtime.spawn(
        windowsPowerShellExecutable(),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
        { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rejectPromise(new Error(`Windows shell icon helper could not start: ${message}`));
      return;
    }

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let settled = false;
    let processExited = false;
    let processExitCode: number | null = null;
    let terminationError: Error | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const safelyDestroy = (stream: { destroy(): unknown } | null | undefined) => {
      try {
        stream?.destroy();
      } catch {
        // Cleanup must not replace the first terminal result.
      }
    };
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      safelyDestroy(child.stdin);
      safelyDestroy(child.stdout);
      safelyDestroy(child.stderr);
    };
    const settle = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (terminationError) {
        rejectPromise(terminationError);
        return;
      }
      if (exitCode !== 0) {
        const diagnostic = Buffer.concat(stderr).toString("utf8").trim().slice(0, 1_200);
        rejectPromise(new Error(
          `Windows shell icon helper exited with code ${exitCode ?? "unknown"}.${diagnostic ? ` ${diagnostic}` : ""}`,
        ));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(stdout).toString("utf8")) as unknown;
        resolvePromise(
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : {},
        );
      } catch {
        rejectPromise(new Error("Windows shell icon helper returned invalid JSON."));
      }
    };
    const requestStop = (error: Error) => {
      if (settled || terminationError) return;
      terminationError = error;
      try {
        child.kill();
      } catch {
        // A failed kill request is not proof that the OS process exited.
      }
      if (processExited) settle(processExitCode);
    };
    const collect = (target: Buffer[]) => (chunk: Buffer | string) => {
      if (settled || terminationError) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outputBytes + buffer.length > MAX_FILE_ICON_HELPER_OUTPUT_BYTES) {
        requestStop(new Error("Windows shell icon helper returned too much data."));
        return;
      }
      outputBytes += buffer.length;
      target.push(buffer);
    };

    child.on("error", (error) => {
      const startError = new Error(`Windows shell icon helper could not start: ${error.message}`);
      if (child.pid === undefined) {
        if (!terminationError) terminationError = startError;
        settle(null);
        return;
      }
      requestStop(startError);
    });
    child.on("exit", (code) => {
      if (settled) return;
      processExited = true;
      processExitCode = code;
      if (terminationError) settle(code);
    });
    child.on("close", (code) => {
      if (settled || terminationError) return;
      settle(code ?? processExitCode);
    });

    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    const stdinStream = child.stdin;
    if (!stdoutStream || !stderrStream || !stdinStream) {
      requestStop(new Error("Windows shell icon helper stdio streams were unavailable."));
    } else {
      stdoutStream.on("data", collect(stdout));
      stderrStream.on("data", collect(stderr));
      stdoutStream.on("error", (error) => {
        requestStop(new Error(`Windows shell icon helper stdout failed: ${error.message}`));
      });
      stderrStream.on("error", (error) => {
        requestStop(new Error(`Windows shell icon helper stderr failed: ${error.message}`));
      });
      stdinStream.on("error", (error) => {
        requestStop(new Error(`Windows shell icon helper input failed: ${error.message}`));
      });
    }

    if (settled) return;
    timer = setTimeout(() => {
      requestStop(new Error("Windows shell icon helper timed out."));
    }, FILE_ICON_HELPER_TIMEOUT_MS);

    if (stdinStream && !terminationError) {
      try {
        stdinStream.end(JSON.stringify({ keys }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        requestStop(new Error(`Windows shell icon helper input failed: ${message}`));
      }
    }
  });
}

export class WindowsShellIconProvider implements FileIconProvider {
  constructor(private readonly scriptPath = iconHelperPath()) {}

  async load(keys: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (process.platform !== "win32" || keys.length === 0) return new Map();
    try {
      await access(this.scriptPath);
      const result = await runWindowsIconHelper(this.scriptPath, keys);
      const icons = new Map<string, string>();
      for (const key of keys) {
        const base64 = result[key];
        if (typeof base64 !== "string") continue;
        const dataUrl = `data:image/png;base64,${base64}`;
        if (isPngDataUrl(dataUrl)) icons.set(key, dataUrl);
      }
      return icons;
    } catch {
      return new Map();
    }
  }
}

export class FileIconService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private activeProviderLoads = 0;
  private readonly providerLoadQueue: Array<() => void> = [];

  constructor(private readonly provider: FileIconProvider = new WindowsShellIconProvider()) {}

  private cached(key: string, now = Date.now()): string | null | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.cache.delete(key);
      return undefined;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.dataUrl;
  }

  private store(key: string, dataUrl: string | null): void {
    this.cache.delete(key);
    this.cache.set(key, {
      dataUrl,
      expiresAt: Date.now() + (dataUrl ? POSITIVE_CACHE_MS : NEGATIVE_CACHE_MS),
    });
    while (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (!oldest) break;
      this.cache.delete(oldest);
    }
  }

  private reserveProviderLoad(): Promise<() => void> {
    if (this.activeProviderLoads < MAX_CONCURRENT_PROVIDER_LOADS) {
      this.activeProviderLoads += 1;
      return Promise.resolve(this.createProviderLoadRelease());
    }
    return new Promise<void>((resolve) => {
      this.providerLoadQueue.push(resolve);
    }).then(() => this.createProviderLoadRelease());
  }

  private createProviderLoadRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.providerLoadQueue.shift();
      if (next) {
        next();
        return;
      }
      this.activeProviderLoads -= 1;
    };
  }

  private async loadProvider(keys: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const release = await this.reserveProviderLoad();
    try {
      return await this.provider.load(keys);
    } catch {
      return new Map();
    } finally {
      release();
    }
  }

  async resolve(rawKeys: readonly string[]): Promise<Record<string, string>> {
    if (rawKeys.length > MAX_ICON_KEYS) throw new Error(`A maximum of ${MAX_ICON_KEYS} file icon keys can be requested at once.`);
    const keys = [...new Set(rawKeys.map((key) => {
      const normalized = normalizeFileIconKey(key);
      if (!normalized) throw new Error("File icon key is invalid.");
      return normalized;
    }))];
    const fresh = keys.filter((key) => this.cached(key) === undefined && !this.pending.has(key));
    if (fresh.length > 0) {
      const batch = this.loadProvider(fresh);
      for (const key of fresh) {
        const pending = batch
          .then((loaded) => {
            const candidate = loaded.get(key);
            const dataUrl = candidate && isPngDataUrl(candidate) ? candidate : null;
            this.store(key, dataUrl);
            return dataUrl;
          })
          .finally(() => {
            if (this.pending.get(key) === pending) this.pending.delete(key);
          });
        this.pending.set(key, pending);
      }
    }
    await Promise.all(keys.map(async (key) => {
      if (this.cached(key) !== undefined) return;
      await this.pending.get(key);
    }));
    return Object.fromEntries(keys.flatMap((key) => {
      const dataUrl = this.cached(key);
      return dataUrl ? [[key, dataUrl]] : [];
    }));
  }
}
