import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import { WorkingCopyRegistryStore } from "../../server/src/working-copy-registry.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-lifecycle-"));
  temporaryPaths.push(root);
  return root;
}

function workingCopyInfo(root: string): WorkingCopyInfo {
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "lifecycle-uuid",
    revision: 1,
  };
}

function createServer(service: SvnService, root: string): WorkbenchHttpServer {
  return new WorkbenchHttpServer(
    service,
    root,
    undefined,
    new UiPreferenceStore(path.join(root, "state", "preferences.json")),
    undefined,
    undefined,
    undefined,
    new WorkingCopyRegistryStore(path.join(root, "state", "working-copies")),
  );
}

async function rawRequest(
  origin: string,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  const target = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: target.hostname,
      port: target.port,
      method: options.method ?? "GET",
      path: requestPath,
      headers: options.headers,
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.once("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

describe("HTTP server lifecycle", () => {
  it("shares concurrent starts and closes a listener whose startup races with shutdown", async () => {
    const root = await createRoot();
    const service = {} as SvnService;
    const server = createServer(service, root);

    const firstStart = server.start();
    expect(server.start()).toBe(firstStart);
    await expect(firstStart).resolves.toBeGreaterThan(0);
    await server.close();

    const racingStart = server.start();
    const rejectedStart = expect(racingStart).rejects.toThrow(/lifecycle changed/i);
    const racingClose = server.close();
    await Promise.all([rejectedStart, racingClose]);

    await expect(server.start()).resolves.toBeGreaterThan(0);
    await server.close();
  });

  it("invalidates a working-copy open that is still resolving identity during close", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let releaseInfo!: () => void;
    const infoBarrier = new Promise<void>((resolve) => {
      releaseInfo = resolve;
    });
    let blockInfo = true;
    const infoStarted = vi.fn();
    const clearedSessions: string[] = [];
    const service = {
      info: async () => {
        if (blockInfo) {
          infoStarted();
          await infoBarrier;
        }
        return info;
      },
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: (sessionId: string) => clearedSessions.push(sessionId),
    } as unknown as SvnService;
    const server = createServer(service, root);
    let closed = false;
    try {
      const opening = server.open(root);
      const rejectedOpen = expect(opening).rejects.toThrow(/lifecycle changed/i);
      await vi.waitFor(() => expect(infoStarted).toHaveBeenCalledOnce());

      let closeSettled = false;
      const closing = server.close().then(() => {
        closeSettled = true;
      });
      expect(closeSettled).toBe(false);

      blockInfo = false;
      releaseInfo();
      await Promise.all([rejectedOpen, closing]);
      expect(clearedSessions).toEqual([]);

      const reopened = await server.open(root);
      expect(new URL(reopened.url).port).not.toBe("");
      await server.close();
      closed = true;
    } finally {
      blockInfo = false;
      releaseInfo();
      if (!closed) await server.close();
    }
  });

  it("clears a launcher session created after close invalidates its checkout-base lookup", async () => {
    const root = await createRoot();
    let releaseBase!: () => void;
    const baseBarrier = new Promise<void>((resolve) => {
      releaseBase = resolve;
    });
    let blockBase = true;
    const baseStarted = vi.fn();
    const clearedSessions: string[] = [];
    const service = {
      validateCheckoutBase: async () => {
        if (blockBase) {
          baseStarted();
          await baseBarrier;
        }
        return root;
      },
      clearSession: (sessionId: string) => clearedSessions.push(sessionId),
    } as unknown as SvnService;
    const server = createServer(service, root);
    let closed = false;
    try {
      const opening = server.openLauncher(root);
      const rejectedOpen = expect(opening).rejects.toThrow(/lifecycle changed/i);
      await vi.waitFor(() => expect(baseStarted).toHaveBeenCalledOnce());

      const closing = server.close();
      blockBase = false;
      releaseBase();
      await Promise.all([rejectedOpen, closing]);
      expect(clearedSessions).toHaveLength(1);

      const reopened = await server.openLauncher(root);
      expect(new URL(reopened.url).port).not.toBe("");
      await server.close();
      closed = true;
      expect(clearedSessions).toHaveLength(2);
    } finally {
      blockBase = false;
      releaseBase();
      if (!closed) await server.close();
    }
  });

  it("returns 400 for malformed percent encoding without poisoning later requests", async () => {
    const root = await createRoot();
    const service = {
      validateCheckoutBase: async () => root,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const server = createServer(service, root);
    let closed = false;
    try {
      const opened = await server.openLauncher(root);
      const parsed = new URL(opened.url);
      const token = decodeURIComponent(parsed.hash.slice("#token=".length));
      const authorization = { Authorization: `Bearer ${token}` };
      const writeHeaders = {
        ...authorization,
        "Content-Type": "application/json",
        Origin: parsed.origin,
      };

      const malformedRequests = [
        rawRequest(parsed.origin, "/%ZZ"),
        rawRequest(parsed.origin, "/api/jobs/%ZZ", { headers: authorization }),
        rawRequest(parsed.origin, "/api/jobs/%ZZ/events", { headers: authorization }),
        rawRequest(parsed.origin, "/api/jobs/%ZZ/cancel", {
          method: "POST",
          headers: writeHeaders,
          body: "{}",
        }),
      ];
      for (const response of await Promise.all(malformedRequests)) {
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toMatchObject({
          error: expect.stringMatching(/invalid percent encoding/i),
        });
      }

      const health = await rawRequest(parsed.origin, "/healthz");
      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({ status: "ok" });

      await server.close();
      closed = true;
    } finally {
      if (!closed) await server.close();
    }
  });

  it("serves bootstrap UI and health anonymously while protecting every API route", async () => {
    const root = await createRoot();
    await writeFile(path.join(root, "index.html"), "<!doctype html><title>Workbench bootstrap</title>", "utf8");
    const service = {
      validateCheckoutBase: async () => root,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const server = createServer(service, root);
    let closed = false;
    try {
      const opened = await server.openLauncher(root);
      const origin = new URL(opened.url).origin;

      const bootstrap = await rawRequest(origin, "/");
      expect(bootstrap).toMatchObject({
        status: 200,
        body: expect.stringContaining("Workbench bootstrap"),
      });
      const health = await rawRequest(origin, "/healthz");
      expect(health.status).toBe(200);

      const anonymousApi = await rawRequest(origin, "/api/session");
      expect(anonymousApi.status).toBe(401);
      expect(JSON.parse(anonymousApi.body)).toMatchObject({
        error: expect.stringMatching(/authorization/i),
      });

      await server.close();
      closed = true;
    } finally {
      if (!closed) await server.close();
    }
  });
});
