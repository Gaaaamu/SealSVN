import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

describe("HTTP diff resource limits", () => {
  it("maps working-copy and revision diff limit failures to 413", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-diff-limit-"));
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
      diff: async (_scope: string, _path: string, signal?: AbortSignal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        throw new Error("SVN command output exceeded the safety limit.");
      },
      revisionDiff: async (_scope: string, revision: number, execution?: { signal?: AbortSignal }) => {
        expect(revision).toBe(7);
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        throw new Error("SVN diff line count exceeded the safety limit.");
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);

    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const headers = { Authorization: `Bearer ${tokenFrom(opened.url)}` };

      const workingResponse = await fetch(`${parsed.origin}/api/diff?path=file.txt`, { headers });
      expect(workingResponse.status).toBe(413);
      expect(await workingResponse.json()).toMatchObject({
        error: "SVN command output exceeded the safety limit.",
        code: "REQUEST_TOO_LARGE",
        httpStatus: 413,
      });

      const revisionResponse = await fetch(`${parsed.origin}/api/revision-diff?revision=7`, { headers });
      expect(revisionResponse.status).toBe(413);
      expect(await revisionResponse.json()).toMatchObject({
        error: "SVN diff line count exceeded the safety limit.",
        code: "REQUEST_TOO_LARGE",
        httpStatus: 413,
      });
    } finally {
      await server.close();
    }
  });
});
