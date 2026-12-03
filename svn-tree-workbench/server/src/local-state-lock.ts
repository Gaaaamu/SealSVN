import { createHash } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";

const LOCK_RETRY_INTERVAL_MS = 40;
const SOCKET_KEY_HEX_LENGTH = 32;

export interface LocalStateLockRuntime {
  platform: NodeJS.Platform;
  createServer: typeof createServer;
  now: () => number;
  wait: (milliseconds: number) => Promise<void>;
}

interface LocalStateLockOptions {
  endpointName: string;
  timeoutMs: number;
  busyError: () => Error;
  runtime?: LocalStateLockRuntime;
}

interface LocalStateMutex {
  server: Server;
  sockets: Set<Socket>;
}

export interface ResolvedLocalStateLockEndpoint {
  kind: "named-pipe";
  address: string;
  key: string;
}

export interface ResolveLocalStateLockEndpointOptions {
  platform: NodeJS.Platform;
  endpointName: string;
  identityPath: string;
}

type MutexAcquisition =
  | { kind: "acquired"; mutex: LocalStateMutex }
  | { kind: "busy" }
  | { kind: "retry" };

function normalizeWindowsIdentityPath(input: string): string {
  return path.win32.normalize(path.win32.resolve(input)).toLocaleLowerCase("en-US");
}

function defaultWait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const defaultRuntime: LocalStateLockRuntime = {
  platform: process.platform,
  createServer,
  now: Date.now,
  wait: defaultWait,
};

export function resolveLocalStateLockEndpoint(
  options: ResolveLocalStateLockEndpointOptions,
): ResolvedLocalStateLockEndpoint {
  assertWindowsWorkbenchPlatform(options.platform);
  if (!/^[a-z0-9-]+$/u.test(options.endpointName)) {
    throw new Error("Local state lock endpoint name is invalid.");
  }
  const digest = createHash("sha256")
    .update(options.endpointName, "utf8")
    .update("\0", "utf8")
    .update(normalizeWindowsIdentityPath(options.identityPath), "utf8")
    .digest("hex");
  const key = digest.slice(0, SOCKET_KEY_HEX_LENGTH);

  return {
    kind: "named-pipe",
    address: `\\\\.\\pipe\\${options.endpointName}-${key}`,
    key,
  };
}

async function listenForMutex(
  server: Server,
  address: string,
): Promise<"listening" | "address-in-use"> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      if (error.code === "EADDRINUSE") resolve("address-in-use");
      else reject(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve("listening");
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen({ path: address, exclusive: true });
    } catch (error) {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      reject(error);
    }
  });
}

async function closeMutex(mutex: LocalStateMutex): Promise<void> {
  for (const socket of mutex.sockets) socket.destroy();
  await new Promise<void>((resolve, reject) => {
    mutex.server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function tryAcquireMutex(
  endpoint: ResolvedLocalStateLockEndpoint,
  runtime: LocalStateLockRuntime,
): Promise<MutexAcquisition> {
  const sockets = new Set<Socket>();
  const server = runtime.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.destroy();
  });
  const listenResult = await listenForMutex(server, endpoint.address);
  if (listenResult === "address-in-use") {
    return { kind: "busy" };
  }

  server.unref();
  return { kind: "acquired", mutex: { server, sockets } };
}

export async function withLocalStateLock<T>(
  identityPath: string,
  options: LocalStateLockOptions,
  action: () => Promise<T>,
): Promise<T> {
  const runtime = options.runtime ?? defaultRuntime;
  assertWindowsWorkbenchPlatform(runtime.platform);
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0) {
    throw new Error("Local state lock timeout is invalid.");
  }
  const endpoint = resolveLocalStateLockEndpoint({
    platform: runtime.platform,
    endpointName: options.endpointName,
    identityPath,
  });
  const deadline = runtime.now() + options.timeoutMs;

  let mutex: LocalStateMutex | undefined;
  while (!mutex) {
    const acquisition = await tryAcquireMutex(endpoint, runtime);
    if (acquisition.kind === "acquired") {
      mutex = acquisition.mutex;
      break;
    }
    if (runtime.now() >= deadline) throw options.busyError();
    await runtime.wait(LOCK_RETRY_INTERVAL_MS);
  }
  try {
    return await action();
  } finally {
    await closeMutex(mutex).catch(() => undefined);
  }
}
