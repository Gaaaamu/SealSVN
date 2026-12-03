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

describe("HTTP status resource limits", () => {
  it("maps working-copy and repository status safety-limit failures to 413", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-status-limit-"));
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
      status: async (_scope: string, execution?: { signal?: AbortSignal }) => {
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        throw new Error("SVN status XML exceeded the safety limit (33554432 UTF-8 bytes).");
      },
      repositoryStatus: async (
        _scope: string,
        _options: unknown,
        execution?: { signal?: AbortSignal },
      ) => {
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        throw new Error("SVN repository status aggregate result exceeded the safety limit (10000 items).");
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);

    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const headers = { Authorization: `Bearer ${tokenFrom(opened.url)}` };

      const statusResponse = await fetch(`${parsed.origin}/api/status`, { headers });
      expect(statusResponse.status).toBe(413);
      expect(await statusResponse.json()).toMatchObject({
        error: "SVN status XML exceeded the safety limit (33554432 UTF-8 bytes).",
        code: "REQUEST_TOO_LARGE",
        httpStatus: 413,
      });

      const repositoryResponse = await fetch(`${parsed.origin}/api/repository-status`, { headers });
      expect(repositoryResponse.status).toBe(413);
      expect(await repositoryResponse.json()).toMatchObject({
        error: "SVN repository status aggregate result exceeded the safety limit (10000 items).",
        code: "REQUEST_TOO_LARGE",
        httpStatus: 413,
      });
    } finally {
      await server.close();
    }
  });
});
