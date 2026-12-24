import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { defaultWorkingCopyRegistryDirectory } from "./working-copy-registry.js";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";
import { LOCAL_STATUS_TIMEOUT_MS } from "./status-limits.js";
import {
  RUNTIME_FRAME_LIMIT, RUNTIME_PROTOCOL, RUNTIME_VERSION, RuntimeError,
  type RuntimeClientKind, type RuntimeIdentity, type RuntimeMethod, type RuntimeResponse,
} from "./runtime-protocol.js";

const runFile = promisify(execFile);
export const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const bridgePath = resolve(runtimeRoot, "server/dist/runtime-bridge.exe");
/**
 * How long a CLI or MCP tool call waits for the runtime. The first local scan
 * of a large working copy with a cold file cache can take minutes, and giving
 * up earlier only leaves the Agent retrying while the scan keeps running, so
 * the wait matches the runtime's own guard on that scan.
 */
export const TOOL_CALL_DEADLINE_MS = LOCAL_STATUS_TIMEOUT_MS;

export async function runtimeEndpoint(): Promise<{ name: string; stateDirectory: string; policy: string }> {
  assertWindowsWorkbenchPlatform();
  const state = dirname(defaultWorkingCopyRegistryDirectory());
  await mkdir(state, { recursive: true });
  const stateDirectory = await realpath(state);
  const { stdout } = await runFile(bridgePath, ["--identity"], { windowsHide: true, shell: false, timeout: 5_000 });
  const sid = stdout.trim();
  if (!/^S-1-\d+(?:-\d+)+$/u.test(sid)) throw new RuntimeError("IPC_IDENTITY", "Could not resolve the Windows user SID.");
  const key = createHash("sha256").update(`${sid}\0${stateDirectory.toLowerCase()}`).digest("hex").slice(0, 32);
  // Different root-protection policies cannot silently join and weaken one another.
  const policy = createHash("sha256").update(JSON.stringify([
    process.env.SVN_TREE_WORKBENCH_READ_ONLY_ROOTS ?? "", process.env.SVN_TREE_WORKBENCH_SVN ?? "",
  ])).digest("hex");
  return { name: `svn-tree-workbench-runtime-${key}`, stateDirectory, policy };
}

export class SharedRuntimeClient {
  identity!: RuntimeIdentity;
  private sequence = 0;
  private ended = false;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; dispose(): void; timer: NodeJS.Timeout }>();
  private readonly closed: Promise<void>;

  constructor(private readonly child: ChildProcessWithoutNullStreams) {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line === "CONNECTED") return;
      if (line.length > RUNTIME_FRAME_LIMIT) { this.fail(new RuntimeError("IPC_FRAME", "Runtime response is too large.")); return; }
      try {
        const response = JSON.parse(line) as RuntimeResponse;
        const request = this.pending.get(response.id);
        if (!request) return;
        this.pending.delete(response.id);
        clearTimeout(request.timer);
        request.dispose();
        if (response.error) request.reject(new RuntimeError(response.error.code, response.error.message));
        else request.resolve(response.result);
      } catch { this.fail(new RuntimeError("IPC_PROTOCOL", "Invalid response from the shared runtime.")); }
    });
    let diagnostic = "";
    child.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString("utf8")).slice(0, 2048); });
    child.stdin.on("error", () => undefined);
    child.once("error", (error) => this.fail(error));
    this.closed = new Promise((resolveClosed) => {
      child.once("close", (code) => {
        this.fail(new RuntimeError(code === 3 ? "RUNTIME_ABSENT" : "RUNTIME_DISCONNECTED",
          diagnostic.trim() || "The shared runtime connection ended. Reconnect and inspect current state before retrying a mutation."));
        lines.close();
        resolveClosed();
      });
    });
  }

  private fail(error: Error): void {
    this.ended = true;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.dispose(); request.reject(error); }
    this.pending.clear();
  }

  request<T = unknown>(method: RuntimeMethod, params?: unknown, timeoutMs = 120_000, signal?: AbortSignal): Promise<T> {
    if (this.ended) return Promise.reject(new RuntimeError("RUNTIME_DISCONNECTED", "The shared runtime connection has closed."));
    const id = ++this.sequence;
    const frame = JSON.stringify({ id, method, params, generation: this.identity?.generation });
    if (frame.length > RUNTIME_FRAME_LIMIT) return Promise.reject(new RuntimeError("IPC_FRAME", "Request exceeds the runtime frame limit."));
    const cancellable = method === "tools/call" && (params as { name?: string } | undefined)?.name === "commit_diff";
    const cancelRead = () => { if (cancellable) void this.request("cancel", { requestId: id }).catch(() => undefined); };
    if (signal?.aborted && cancellable) return Promise.reject(new RuntimeError("REQUEST_CANCELLED", "The Diff request was cancelled."));
    return new Promise<T>((resolveRequest, reject) => {
      const dispose = () => signal?.removeEventListener("abort", cancelRead);
      const timer = setTimeout(() => {
        this.pending.delete(id);
        dispose();
        cancelRead();
        reject(new RuntimeError("RUNTIME_TIMEOUT", "The runtime did not respond before the deadline. The operation may still be running; inspect current state before retrying."));
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolveRequest(value as T), reject, dispose, timer });
      this.child.stdin.write(`${frame}\n`, (error) => { if (error) this.fail(error); });
      if (cancellable) signal?.addEventListener("abort", cancelRead, { once: true });
    });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await this.closed;
  }
}

async function launchRuntime(stateDirectory: string): Promise<void> {
  const defaultState = resolve(process.env.LOCALAPPDATA ?? resolve(homedir(), "AppData/Local"), "SVN Tree Workbench");
  const canonicalDefault = await realpath(defaultState).catch(() => defaultState);
  if (stateDirectory.toLowerCase() === canonicalDefault.toLowerCase()) {
    const { stdout } = await runFile(bridgePath, ["--legacy-desktop"], { windowsHide: true, shell: false, timeout: 5_000 });
    if (stdout.trim()) throw new RuntimeError("LEGACY_RUNTIME_ACTIVE", "An older SealSVN desktop is still running. Finish its operations and close it before starting the shared runtime. No process was stopped.");
  }
  // Packaged entries (GUI, sealsvn.com, a portable's installed program
  // directory) run this module in SealSVN.exe with ELECTRON_RUN_AS_NODE, so the
  // backend starts from the same program directory without another launcher.
  const env: NodeJS.ProcessEnv = { ...process.env, SVN_TREE_WORKBENCH_STATE_DIR: stateDirectory };
  // It outlives its caller and opens editors, so it must hold neither the
  // caller's directory nor the program directory an update replaces.
  const child = spawn(process.execPath, [resolve(runtimeRoot, "server/dist/runtime.mjs")],
    { cwd: homedir(), env, detached: true, shell: false, windowsHide: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
}

export async function connectSharedRuntime(options: { kind?: RuntimeClientKind; readOnly?: boolean } = {}): Promise<SharedRuntimeClient> {
  const endpoint = await runtimeEndpoint();
  const deadline = Date.now() + 15_000;
  let launched = false;
  for (;;) {
    const child = spawn(bridgePath, ["--client", endpoint.name], { windowsHide: true, shell: false, stdio: "pipe" });
    const client = new SharedRuntimeClient(child);
    try {
      client.identity = await client.request<RuntimeIdentity>("hello", {
        protocol: RUNTIME_PROTOCOL, version: RUNTIME_VERSION, policy: endpoint.policy,
        kind: options.kind ?? "agent", readOnly: options.readOnly ?? false,
      }, 5_000);
      if (client.identity.protocol !== RUNTIME_PROTOCOL || client.identity.version !== RUNTIME_VERSION) {
        throw new RuntimeError("RUNTIME_INCOMPATIBLE", "The running SealSVN version is incompatible. Close its clients after operations finish, then retry.");
      }
      return client;
    } catch (error) {
      await client.close();
      if (!(error instanceof RuntimeError) || error.code !== "RUNTIME_ABSENT") throw error;
      if (Date.now() >= deadline) throw new RuntimeError("RUNTIME_START_FAILED", "The shared runtime could not start. Check the App runtime files and Windows IPC access, then retry.");
      if (!launched) { await launchRuntime(endpoint.stateDirectory); launched = true; }
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
    }
  }
}
