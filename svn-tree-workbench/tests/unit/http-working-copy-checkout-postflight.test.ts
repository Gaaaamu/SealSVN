import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo, WriteApprovalRequest } from "../../server/src/types.js";
import {
  WorkingCopyRegistryStore,
  workingCopyRegistryId,
  type PreparedWorkingCopyRegistryInfo,
  type WorkingCopyRegistryEntry,
} from "../../server/src/working-copy-registry.js";
import type { WriteApprovalGate } from "../../server/src/write-approval.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function writeHeaders(token: string, origin: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Origin: origin,
  };
}

function info(workingCopyRoot: string, revision = 1): WorkingCopyInfo {
  return {
    scopePath: workingCopyRoot,
    workingCopyRoot,
    repositoryRoot: "svn://example.test/project",
    repositoryUrl: `svn://example.test/project/${path.basename(workingCopyRoot)}`,
    repositoryUuid: "repository",
    revision,
  };
}

async function waitForJob(
  origin: string,
  token: string,
  jobId: string,
): Promise<Record<string, unknown>> {
  let snapshot: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const response = await fetch(`${origin}/api/jobs/${jobId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    snapshot = await response.json() as Record<string, unknown>;
    expect(snapshot.state).toMatch(/succeeded|failed|cancelled/);
  });
  return snapshot;
}

function checkoutApproval(sessionId: string, previewId: string): WriteApprovalRequest {
  return {
    sessionId,
    previewId,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    operationDigest: `checkout-${previewId}`,
    category: "operation",
    kind: "checkout",
    title: "Approve Checkout",
    description: "Checkout test",
    paths: [],
    details: [],
    warnings: [],
  };
}

function checkoutService(
  infos: ReadonlyMap<string, WorkingCopyInfo>,
  resultInfo: WorkingCopyInfo,
): SvnService {
  return {
    validateCheckoutBase: async (basePath: string) => path.normalize(basePath),
    info: async (scopePath: string) => {
      const found = infos.get(path.normalize(scopePath));
      if (!found) throw new Error("Path is not an SVN working copy.");
      return { ...found };
    },
    checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) =>
      path.dirname(target.workingCopyRoot),
    isWorkingCopyWriteProtected: () => false,
    clearSession: () => undefined,
    writeApprovalRequest: (sessionId: string, previewId: string) =>
      checkoutApproval(sessionId, previewId),
    discardWritePreview: () => undefined,
    executeOperation: async () => ({
      kind: "checkout" as const,
      paths: [resultInfo.workingCopyRoot],
      output: "Checked out.",
      info: { ...resultInfo },
    }),
  } as unknown as SvnService;
}

const approvalGate: WriteApprovalGate = {
  approve: async () => undefined,
};

describe("working-copy checkout postflight", () => {
  it("restores the most recently opened valid working copy before falling back to the launcher", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-reopen-last-working-copy-"));
    temporaryPaths.push(root);
    const olderRoot = path.join(root, "older-copy");
    const recentRoot = path.join(root, "recent-copy");
    await Promise.all([mkdir(olderRoot), mkdir(recentRoot)]);
    const olderInfo = info(olderRoot, 3);
    const recentInfo = info(recentRoot, 7);
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-27T08:00:00.000Z"));
      await registry.register(olderInfo);
      vi.setSystemTime(new Date("2026-07-27T08:00:01.000Z"));
      await registry.register(recentInfo);
    } finally {
      vi.useRealTimers();
    }
    const server = new WorkbenchHttpServer(
      checkoutService(new Map([
        [path.normalize(olderRoot), olderInfo],
        [path.normalize(recentRoot), recentInfo],
      ]), recentInfo),
      root,
      undefined,
      undefined,
      approvalGate,
      undefined,
      new OperationJobManager(),
      registry,
    );

    try {
      const opened = await server.openLastWorkingCopyOrLauncher(root);
      expect(opened.session).toMatchObject({
        mode: "working-copy",
        workingCopyId: workingCopyRegistryId(recentRoot),
        info: recentInfo,
      });
    } finally {
      await server.close();
    }
  });

  it("shows the launcher when registered working copies can no longer be opened", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-reopen-launcher-fallback-"));
    temporaryPaths.push(root);
    const staleRoot = path.join(root, "stale-copy");
    await mkdir(staleRoot);
    const staleInfo = info(staleRoot, 4);
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    await registry.register(staleInfo);
    const server = new WorkbenchHttpServer(
      checkoutService(new Map(), staleInfo),
      root,
      undefined,
      undefined,
      approvalGate,
      undefined,
      new OperationJobManager(),
      registry,
    );

    try {
      const opened = await server.openLastWorkingCopyOrLauncher(root);
      expect(opened.session).toMatchObject({ mode: "checkout" });
      expect(opened.session.workingCopyId).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("binds a checkout launcher to the completed working copy without replacing its token", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-launcher-postflight-"));
    temporaryPaths.push(root);
    const checkoutRoot = path.join(root, "checked-out-copy");
    await mkdir(checkoutRoot);
    const checkoutInfo = info(checkoutRoot, 7);
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      checkoutService(new Map(), checkoutInfo),
      root,
      undefined,
      undefined,
      approvalGate,
      undefined,
      jobs,
      registry,
    );

    try {
      const opened = await server.openLauncher(root);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      expect(opened.session.mode).toBe("checkout");
      expect(opened.session.workingCopyId).toBeUndefined();

      const response = await fetch(`${origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, origin),
        body: JSON.stringify({ previewId: "launcher-checkout" }),
      });
      expect(response.status).toBe(202);
      const { id: jobId } = await response.json() as { id: string };
      const job = await waitForJob(origin, token, jobId);
      expect(job).toMatchObject({ state: "succeeded" });
      expect(job.result).not.toHaveProperty("workbenchWarning");

      const sessionResponse = await fetch(`${origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(sessionResponse.status).toBe(200);
      expect(await sessionResponse.json()).toMatchObject({
        sessionId: opened.session.id,
        workingCopyId: workingCopyRegistryId(checkoutRoot),
        mode: "working-copy",
        info: checkoutInfo,
      });
      expect(await registry.get(workingCopyRegistryId(checkoutRoot))).toMatchObject({
        workingCopyRoot: path.normalize(checkoutRoot),
        scopePath: path.normalize(checkoutRoot),
      });
    } finally {
      await server.close();
    }
  });

  it("registers a checkout started from an existing working copy without rebinding that session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-manager-postflight-"));
    temporaryPaths.push(root);
    const currentRoot = path.join(root, "current-copy");
    const checkoutRoot = path.join(root, "new-copy");
    await Promise.all([mkdir(currentRoot), mkdir(checkoutRoot)]);
    const currentInfo = info(currentRoot, 3);
    const checkoutInfo = info(checkoutRoot, 8);
    const infos = new Map([
      [path.normalize(currentRoot), currentInfo],
      [path.normalize(checkoutRoot), checkoutInfo],
    ]);
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      checkoutService(infos, checkoutInfo),
      root,
      undefined,
      undefined,
      approvalGate,
      undefined,
      jobs,
      registry,
    );

    try {
      const opened = await server.open(currentRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const originalWorkingCopyId = opened.session.workingCopyId;

      const response = await fetch(`${origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, origin),
        body: JSON.stringify({ previewId: "manager-checkout" }),
      });
      expect(response.status).toBe(202);
      const { id: jobId } = await response.json() as { id: string };
      expect(await waitForJob(origin, token, jobId)).toMatchObject({ state: "succeeded" });

      const originalSession = await fetch(`${origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((result) => result.json()) as {
        workingCopyId: string;
        info: WorkingCopyInfo;
      };
      expect(originalSession.workingCopyId).toBe(originalWorkingCopyId);
      expect(originalSession.info.workingCopyRoot).toBe(path.normalize(currentRoot));

      const checkoutId = workingCopyRegistryId(checkoutRoot);
      expect(server.sessions.allowedWorkingCopyIds(opened.session)).toContain(checkoutId);
      const list = await fetch(`${origin}/api/working-copies`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((result) => result.json()) as {
        entries: Array<{ id: string; sessionOpen: boolean }>;
      };
      expect(list.entries).toContainEqual(expect.objectContaining({
        id: checkoutId,
        sessionOpen: false,
      }));

      const activation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: writeHeaders(token, origin),
        body: JSON.stringify({ id: checkoutId }),
      });
      expect(activation.status).toBe(200);
      const activated = await activation.json() as {
        token: string;
        session: { info: WorkingCopyInfo };
      };
      expect(activated.token).not.toBe(token);
      expect(activated.session.info.workingCopyRoot).toBe(path.normalize(checkoutRoot));
    } finally {
      await server.close();
    }
  });

  it("reports checkout success with a warning when registry persistence fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-postflight-warning-"));
    temporaryPaths.push(root);
    const checkoutRoot = path.join(root, "checked-out-copy");
    await mkdir(checkoutRoot);
    const checkoutInfo = info(checkoutRoot, 5);
    class FailingRegistry extends WorkingCopyRegistryStore {
      override async register(_info: WorkingCopyInfo): Promise<WorkingCopyRegistryEntry> {
        throw new Error("Injected registry persistence failure.");
      }

      override async registerPrepared(
        _prepared: PreparedWorkingCopyRegistryInfo,
      ): Promise<WorkingCopyRegistryEntry> {
        throw new Error("Injected registry persistence failure.");
      }
    }
    const registry = new FailingRegistry(path.join(root, "state"));
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      checkoutService(new Map(), checkoutInfo),
      root,
      undefined,
      undefined,
      approvalGate,
      undefined,
      jobs,
      registry,
    );

    try {
      const opened = await server.openLauncher(root);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const response = await fetch(`${origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, origin),
        body: JSON.stringify({ previewId: "checkout-warning" }),
      });
      expect(response.status).toBe(202);
      const { id: jobId } = await response.json() as { id: string };
      const job = await waitForJob(origin, token, jobId);
      expect(job.state).toBe("succeeded");
      expect(job.result).toMatchObject({
        kind: "checkout",
        info: checkoutInfo,
        workbenchWarning: expect.stringContaining("SVN completed"),
      });

      const session = await fetch(`${origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((result) => result.json()) as {
        mode: string;
        workingCopyId: string;
        info: WorkingCopyInfo;
      };
      expect(session).toMatchObject({
        mode: "working-copy",
        workingCopyId: workingCopyRegistryId(checkoutRoot),
        info: checkoutInfo,
      });
      expect(await registry.list()).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
