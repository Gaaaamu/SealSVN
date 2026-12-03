import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type { RefreshOverviewProgress, SvnService } from "../../server/src/svn-service.js";
import type { StatusSnapshot, WorkingCopyInfo } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

async function readLine(reader: ReadableStreamDefaultReader<Uint8Array>, state: { buffered: string }): Promise<unknown> {
  const decoder = new TextDecoder();
  for (;;) {
    const newline = state.buffered.indexOf("\n");
    if (newline >= 0) {
      const line = state.buffered.slice(0, newline);
      state.buffered = state.buffered.slice(newline + 1);
      return JSON.parse(line);
    }
    const { done, value } = await reader.read();
    if (done) return undefined;
    state.buffered += decoder.decode(value, { stream: true });
  }
}

async function withServer(
  refreshOverview: (scope: string, options: unknown, execution: unknown, identity: unknown, progress: RefreshOverviewProgress) => Promise<unknown>,
  body: (origin: string, headers: Record<string, string>) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-refresh-stream-"));
  temporaryPaths.push(root);
  const workingCopy: WorkingCopyInfo = {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "test-uuid",
    revision: 7,
  };
  const fakeService = {
    info: async () => workingCopy,
    checkoutBaseForWorkingCopy: async () => path.dirname(root),
    isWorkingCopyWriteProtected: () => false,
    clearSession: () => undefined,
    refreshOverview,
  } as unknown as SvnService;
  const server = new WorkbenchHttpServer(fakeService, root);
  try {
    const opened = await server.open(root);
    await body(new URL(opened.url).origin, { Authorization: `Bearer ${tokenFrom(opened.url)}` });
  } finally {
    await server.close();
  }
}

const snapshot = {
  info: { scopePath: "C:/wc" },
  generatedAt: "2026-12-03T00:00:00.000Z",
  hash: "hash",
  items: [{ path: "a.txt", itemStatus: "modified", isDirectory: false }],
} as unknown as StatusSnapshot;

describe("HTTP Refresh overview stream", () => {
  it("writes the local snapshot before the remote part is ready", async () => {
    let release!: () => void;
    const remote = new Promise<void>((resolve) => { release = resolve; });
    await withServer(async (_scope, _options, _execution, _identity, progress) => {
      progress.onLocal?.(snapshot);
      await remote;
      return {
        local: { state: "complete", snapshot },
        conflicts: { generatedAt: "now", state: "complete", conflicts: [], issues: [] },
        repository: { state: "failed", issues: [] },
      };
    }, async (origin, headers) => {
      const response = await fetch(`${origin}/api/refresh-overview`, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/x-ndjson");
      const reader = response.body!.getReader();
      const state = { buffered: "" };
      expect(await readLine(reader, state)).toEqual({ type: "local", snapshot });
      release();
      const overview = await readLine(reader, state) as Record<string, unknown>;
      expect(overview).toMatchObject({ type: "overview", conflicts: { state: "complete" }, repository: { state: "failed" } });
      expect(overview).not.toHaveProperty("local");
      expect(await readLine(reader, state)).toBeUndefined();
    });
  });

  it("ends with an error line when the overview fails after the local snapshot", async () => {
    await withServer(async (_scope, _options, _execution, _identity, progress) => {
      progress.onLocal?.(snapshot);
      throw new Error("SVN refresh overview aggregate result exceeded the safety limit (10000 items).");
    }, async (origin, headers) => {
      const response = await fetch(`${origin}/api/refresh-overview`, { headers });
      const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
      expect(lines.map((line) => line.type)).toEqual(["local", "error"]);
      expect(lines[1]).toMatchObject({ code: "REQUEST_TOO_LARGE", httpStatus: 413 });
    });
  });

  it("answers with an ordinary JSON error when nothing was written yet", async () => {
    await withServer(async () => {
      throw new Error("SVN status XML exceeded the safety limit (33554432 UTF-8 bytes).");
    }, async (origin, headers) => {
      const response = await fetch(`${origin}/api/refresh-overview`, { headers });
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ code: "REQUEST_TOO_LARGE" });
    });
  });
});
