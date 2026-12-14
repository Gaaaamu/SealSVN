import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { z } from "zod/v4";
import { createAgentCatalog } from "./agent-tools.js";
import { createWorkbenchRuntime } from "./workbench-bootstrap.js";
import { bridgePath, runtimeEndpoint } from "./runtime-client.js";
import { cliInvocation, refreshInstalledAgentSkill } from "./agent-skill.js";
import {
  AGENT_MUTATION_TOOLS, RUNTIME_FRAME_LIMIT, RUNTIME_IDLE_MS, RUNTIME_PROTOCOL, RUNTIME_VERSION, RuntimeError,
  type RuntimeIdentity, type RuntimeRequest, type RuntimeResponse,
} from "./runtime-protocol.js";

const helloSchema = z.object({
  protocol: z.literal(RUNTIME_PROTOCOL), version: z.literal(RUNTIME_VERSION), policy: z.string(),
  kind: z.enum(["agent", "gui"]), readOnly: z.boolean(),
}).strict();
const callSchema = z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).optional() }).strict();
const guiSchema = z.object({
  mode: z.enum(["open", "last", "launcher"]), path: z.string().min(1), readOnly: z.boolean().default(false),
}).strict();

interface Connection {
  lastId: number;
  kind?: "agent" | "gui";
  identity?: RuntimeIdentity;
  tools?: ReturnType<typeof createAgentCatalog>;
  reads: Map<number, AbortController>;
  active: number;
  disconnected: boolean;
}

export async function runSharedRuntime(): Promise<void> {
  const endpoint = await runtimeEndpoint();
  const bridge = spawn(bridgePath, ["--server", endpoint.name], { shell: false, windowsHide: true, stdio: "pipe" });
  const lines = createInterface({ input: bridge.stdout });
  const earlyFrames: string[] = [];
  const bufferEarlyFrames = (line: string) => { if (line !== "READY") earlyFrames.push(line); };
  lines.on("line", bufferEarlyFrames);
  const ready = new Promise<boolean>((resolveReady, reject) => {
    lines.once("line", (line) => resolveReady(line === "READY"));
    bridge.once("error", reject);
    bridge.once("exit", () => resolveReady(false));
  });
  bridge.stderr.resume(); // No IPC frames or credentials are logged.
  bridge.stdin.on("error", () => undefined);
  if (!await ready) return; // Another process won first-instance election.

  const runtime = createWorkbenchRuntime();
  // A new version starts a new runtime: bring an installed Agent skill up to
  // date. A source build never rewrites it to point at itself.
  const invocation = cliInvocation();
  if (invocation.packaged) void refreshInstalledAgentSkill(undefined, invocation.command).catch(() => undefined);
  const generation = randomUUID();
  const connections = new Map<number, Connection>();
  let inFlight = 0;
  let idleSince: number | undefined;
  let browserLaunchUntil = 0;
  let stopping = false;
  let finish!: () => void;
  const finished = new Promise<void>((resolveFinished) => { finish = resolveFinished; });

  const send = (connection: number, response: RuntimeResponse) => {
    const frame = JSON.stringify(response);
    const safeFrame = frame.length <= RUNTIME_FRAME_LIMIT ? frame : JSON.stringify({
      id: response.id, error: { code: "IPC_FRAME", message: "The result exceeds the transport limit. Request a narrower scope." },
    });
    if (!bridge.stdin.destroyed) bridge.stdin.write(`${connection}\t${safeFrame}\n`);
  };
  const dispose = async (id: number, connection: Connection) => {
    if (connection.active > 0) return;
    connections.delete(id);

  };
  const handle = async (connection: Connection, request: RuntimeRequest): Promise<unknown> => {
    if (stopping) throw new RuntimeError("RUNTIME_STOPPING", "The shared runtime is finishing shutdown. Reconnect before starting work.");
    if (!Number.isSafeInteger(request.id) || request.id <= connection.lastId) {
      throw new RuntimeError("IPC_REQUEST_ID", "A request ID must be unique and increasing on its connection.");
    }
    connection.lastId = request.id;
    if (request.method === "hello") {
      if (connection.identity) throw new RuntimeError("IPC_HANDSHAKE", "This connection has already completed its handshake.");
      const parsed = helloSchema.safeParse(request.params);
      if (!parsed.success || parsed.data.policy !== endpoint.policy) {
        throw new RuntimeError("RUNTIME_INCOMPATIBLE", "The running SealSVN protocol, product version or runtime policy (protected roots/SVN executable) differs. Finish active operations and close its clients before retrying.");
      }
      const identity: RuntimeIdentity = {
        protocol: RUNTIME_PROTOCOL, version: RUNTIME_VERSION, pid: process.pid, generation,
        clientId: randomUUID(), readOnly: parsed.data.readOnly,
      };
      // Set identity before awaiting tool setup so parallel frames cannot re-handshake.
      connection.identity = identity;
      connection.kind = parsed.data.kind;
      connection.tools = createAgentCatalog(runtime, { protocol: RUNTIME_PROTOCOL, version: RUNTIME_VERSION, pid: process.pid, generation });
      return identity;
    }
    if (!connection.identity || !connection.tools || request.generation !== generation) {
      throw new RuntimeError("IPC_HANDSHAKE", "Complete the current-generation runtime handshake before calling a method.");
    }
    if (request.method === "runtime/info") return {
      ...connection.identity, clients: [...connections.values()].filter((item) => !item.disconnected && item.identity).length,
      activeRequests: inFlight, activeOperations: runtime.httpServer.hasActiveOperations(),
      engine: { node: process.versions.node, electron: process.versions.electron ?? null },
    };
    if (request.method === "tools/list") return connection.tools.list();
    if (request.method === "cancel") {
      const params = z.object({ requestId: z.number().int().positive() }).strict().parse(request.params);
      const read = connection.reads.get(params.requestId);
      read?.abort();
      return { cancelled: Boolean(read) };
    }
    if (request.method === "tools/call") {
      const params = callSchema.parse(request.params);
      if (connection.identity.readOnly && AGENT_MUTATION_TOOLS.has(params.name)) {
        throw new RuntimeError("READ_ONLY", "This connection is read-only. Preparing changes or scheduling SVN Add is unavailable.");
      }
      const controller = new AbortController();
      if (params.name === "commit_diff") connection.reads.set(request.id, controller);
      // Await the actual business handler, not a transport timeout. A caller may
      // leave, but an exact Add or another preparation still owns this lifetime.
      const result = await connection.tools.call(params.name, params.arguments, controller.signal)
        .finally(() => connection.reads.delete(request.id));
      if ((params.name === "open_workbench" || params.name === "open_checkout") && !result.isError) {
        browserLaunchUntil = Date.now() + 30_000;
      }
      return result;
    }
    if (request.method === "gui/open") {
      if (connection.kind !== "gui") throw new RuntimeError("CAPABILITY_DENIED", "Agent connections cannot obtain GUI execution sessions.");
      const params = guiSchema.parse(request.params);
      const readOnly = connection.identity.readOnly || params.readOnly;
      const opened = params.mode === "last" ? await runtime.httpServer.openLastWorkingCopyOrLauncher(params.path, readOnly)
        : params.mode === "launcher" ? await runtime.httpServer.openLauncher(params.path, readOnly)
        : await runtime.httpServer.open(params.path, readOnly);
      return { url: opened.url };
    }
    throw new RuntimeError("METHOD_NOT_ALLOWED", "This method is not part of the shared runtime API.");
  };

  const receive = (line: string) => {
    if (line.startsWith("+")) {
      idleSince = undefined;
      connections.set(Number(line.slice(1)), { lastId: 0, active: 0, disconnected: false, reads: new Map() });
      return;
    }
    if (line.startsWith("-")) {
      const id = Number(line.slice(1));
      const connection = connections.get(id);
      if (connection) {
        connection.disconnected = true;
        for (const read of connection.reads.values()) read.abort();
        void dispose(id, connection);
      }
      return;
    }
    const separator = line.indexOf("\t");
    const id = Number(line.slice(0, separator));
    const connection = connections.get(id);
    if (separator < 1 || !connection || connection.disconnected) return;
    let request: RuntimeRequest;
    try { request = JSON.parse(line.slice(separator + 1)) as RuntimeRequest; }
    catch { send(id, { id: 0, error: { code: "IPC_JSON", message: "Malformed JSON request." } }); return; }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      send(id, { id: 0, error: { code: "IPC_JSON", message: "A runtime request must be a JSON object." } });
      return;
    }
    connection.active++;
    inFlight++;
    void handle(connection, request).then(
      (result) => send(id, { id: request.id, result }),
      (error: unknown) => send(id, { id: request.id, error: {
        code: error instanceof RuntimeError ? error.code : "REQUEST_FAILED",
        message: error instanceof Error ? error.message : "The shared runtime request failed.",
      } }),
    ).finally(() => {
      connection.active--;
      inFlight--;
      if (connection.disconnected) void dispose(id, connection);
    });
  };
  lines.removeListener("line", bufferEarlyFrames);
  lines.on("line", receive);
  for (const frame of earlyFrames) receive(frame);

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(idleTimer);
    await runtime.httpServer.close();
    for (const [id, connection] of connections) await dispose(id, connection);
    bridge.stdin.end();
  };
  const idleTimer = setInterval(() => {
    if (runtime.httpServer.hasRuntimeLeases()) browserLaunchUntil = 0;
    if (connections.size || inFlight || runtime.httpServer.hasActiveOperations() || runtime.httpServer.hasRuntimeLeases()
      || Date.now() < browserLaunchUntil) { idleSince = undefined; return; }
    idleSince ??= Date.now();
    if (Date.now() - idleSince >= RUNTIME_IDLE_MS) void stop();
  }, 200);
  bridge.once("close", () => {
    clearInterval(idleTimer);
    // Losing the authenticated transport is a failure, never an excuse to cancel
    // an already confirmed operation. Let operations settle before closing HTTP.
    void (async () => {
      while (inFlight || runtime.httpServer.hasActiveOperations()) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      await runtime.httpServer.close();

      finish();
    })();
  });
  await finished;
  lines.close();
}

void runSharedRuntime().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "Shared runtime startup failed."}\n`);
  process.exitCode = 1;
});
