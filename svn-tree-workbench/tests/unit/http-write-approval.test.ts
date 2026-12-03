import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { OperationPreview, WorkingCopyInfo, WriteApprovalRequest, WritePreviewCategory } from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import {
  WriteApprovalDeniedError,
  WriteApprovalUnavailableError,
  type WriteApprovalGate,
} from "../../server/src/write-approval.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

type ExecuteCategory = "commit" | "add" | "operation";

interface Harness {
  root: string;
  server: WorkbenchHttpServer;
  executeCalls: ExecuteCategory[];
  discarded: string[];
  approvals: WriteApprovalRequest[];
}

async function createHarness(
  decision: "approve" | "deny" | "unavailable" | "invalid-preview" | "execution-fails" = "approve",
  useDefaultGate = false,
  approveHook?: (request: WriteApprovalRequest) => Promise<void>,
  jobs?: OperationJobManager,
): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-approval-"));
  temporaryPaths.push(root);
  const info: WorkingCopyInfo = {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "test-uuid",
    revision: 1,
  };
  const executeCalls: ExecuteCategory[] = [];
  const discarded: string[] = [];
  const approvals: WriteApprovalRequest[] = [];
  const previews = new Set(["commit-preview", "add-preview", "operation-preview"]);
  const consume = (category: ExecuteCategory, previewId: string) => {
    if (!previews.delete(previewId)) throw new Error("SVN write preview is invalid or has already been used.");
    executeCalls.push(category);
  };
  const fakeService = {
    info: async () => info,
    checkoutBaseForWorkingCopy: async () => path.dirname(root),
    isWorkingCopyWriteProtected: () => false,
    clearSession: () => undefined,
    writeApprovalRequest: (sessionId: string, previewId: string, category: WritePreviewCategory): WriteApprovalRequest => {
      if (decision === "invalid-preview" || !previews.has(previewId)) {
        throw new Error("SVN write preview is invalid or expired.");
      }
      return {
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: `digest-${category}-${previewId}`,
        category,
        kind: category === "operation" ? "cleanup" : category === "conflict" ? "conflict-edit" : category,
        title: `Approve ${category}`,
        description: "Server generated description",
        paths: [root],
        details: [],
        warnings: [],
      };
    },
    discardWritePreview: (_sessionId: string, previewId: string) => {
      discarded.push(previewId);
      previews.delete(previewId);
    },
    executeCommit: async (_sessionId: string, previewId: string) => {
      if (decision === "execution-fails") {
        throw new Error("Selected file status or content changed after preview; the commit was cancelled.");
      }
      consume("commit", previewId);
      return { revision: 2 };
    },
    executeAdd: async (_sessionId: string, previewId: string) => {
      consume("add", previewId);
      return { paths: ["file.txt"] };
    },
    executeOperation: async (_sessionId: string, previewId: string): Promise<OperationPreview> => {
      consume("operation", previewId);
      return {
        previewId: "completed",
        kind: "cleanup",
        expiresAt: new Date().toISOString(),
        title: "Cleanup complete",
        description: "Complete",
        paths: [root],
        details: [],
        warnings: [],
      };
    },
  } as unknown as SvnService;
  const gate: WriteApprovalGate = {
    async approve(request) {
      approvals.push(request);
      if (approveHook) {
        await approveHook(request);
        return;
      }
      if (decision === "deny") throw new WriteApprovalDeniedError();
      if (decision === "unavailable") throw new WriteApprovalUnavailableError("Approval host unavailable.");
    },
  };
  const preferences = new UiPreferenceStore(path.join(root, "state", "ui-preferences.json"));
  return {
    root,
    server: useDefaultGate
      ? new WorkbenchHttpServer(fakeService, root, undefined, preferences, undefined, undefined, jobs)
      : new WorkbenchHttpServer(fakeService, root, undefined, preferences, gate, undefined, jobs),
    executeCalls,
    discarded,
    approvals,
  };
}

async function executeAt(openedUrl: string, category: ExecuteCategory): Promise<Response> {
  const parsed = new URL(openedUrl);
  const token = decodeURIComponent(parsed.hash.slice("#token=".length));
  return fetch(`${parsed.origin}/api/${category}/execute`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Origin: parsed.origin,
    },
    body: JSON.stringify({ previewId: `${category}-preview` }),
  });
}

async function executeRequest(harness: Harness, category: ExecuteCategory): Promise<Response> {
  const opened = await harness.server.open(harness.root);
  return executeAt(opened.url, category);
}

describe("write execution confirmation", () => {
  it("uses the reviewed in-manager confirmation path by default", async () => {
    const harness = await createHarness("approve", true);
    try {
      const response = await executeRequest(harness, "commit");

      expect(response.status).toBe(202);
      await vi.waitFor(() => expect(harness.executeCalls).toEqual(["commit"]));
      expect(harness.approvals).toEqual([]);
    } finally {
      await harness.server.close();
    }
  });

  it.each<ExecuteCategory>(["commit", "add", "operation"])("requires approval before %s execution", async (category) => {
    const harness = await createHarness("approve");
    try {
      const response = await executeRequest(harness, category);

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ kind: category === "operation" ? "cleanup" : category });
      await vi.waitFor(() => expect(harness.executeCalls).toEqual([category]));
      expect(harness.approvals).toHaveLength(1);
      expect(harness.approvals[0]).toMatchObject({
        category,
        previewId: `${category}-preview`,
        operationDigest: `digest-${category}-${category}-preview`,
      });
      expect(harness.discarded).toEqual([]);
    } finally {
      await harness.server.close();
    }
  });

  it("does not let a valid bearer token and exact Origin bypass a declined approval", async () => {
    const harness = await createHarness("deny");
    try {
      const response = await executeRequest(harness, "commit");

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: expect.stringMatching(/declined/i) });
      expect(harness.approvals).toHaveLength(1);
      expect(harness.executeCalls).toEqual([]);
      expect(harness.discarded).toEqual(["commit-preview"]);
    } finally {
      await harness.server.close();
    }
  });

  it("fails closed and consumes the preview when the approval host is unavailable", async () => {
    const harness = await createHarness("unavailable");
    try {
      const response = await executeRequest(harness, "operation");

      expect(response.status).toBe(503);
      expect(harness.executeCalls).toEqual([]);
      expect(harness.discarded).toEqual(["operation-preview"]);
    } finally {
      await harness.server.close();
    }
  });

  it("does not invoke the approval host for an invalid preview and consumes only the caller-owned preview", async () => {
    const harness = await createHarness("invalid-preview");
    try {
      const response = await executeRequest(harness, "add");

      expect(response.status).toBe(409);
      expect(harness.approvals).toEqual([]);
      expect(harness.executeCalls).toEqual([]);
      expect(harness.discarded).toEqual(["add-preview"]);
    } finally {
      await harness.server.close();
    }
  });

  it("preserves a commit precondition failure as the failed HTTP job message", async () => {
    const harness = await createHarness("execution-fails");
    try {
      const opened = await harness.server.open(harness.root);
      const parsed = new URL(opened.url);
      const token = decodeURIComponent(parsed.hash.slice("#token=".length));
      const response = await executeAt(opened.url, "commit");
      expect(response.status).toBe(202);
      const job = await response.json() as { id: string };

      await vi.waitFor(async () => {
        const jobResponse = await fetch(`${parsed.origin}/api/jobs/${encodeURIComponent(job.id)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(jobResponse.status).toBe(200);
        await expect(jobResponse.json()).resolves.toMatchObject({
          state: "failed",
          planId: "commit-preview",
          error: "Selected file status or content changed after preview; the commit was cancelled.",
        });
      });
    } finally {
      await harness.server.close();
    }
  });

  it("reserves a confirmed preview so a duplicate execute cannot invalidate the accepted job", async () => {
    let releaseFirstApproval!: () => void;
    const firstApproval = new Promise<void>((resolve) => {
      releaseFirstApproval = resolve;
    });
    let approvalCalls = 0;
    const harness = await createHarness("approve", false, async () => {
      approvalCalls += 1;
      if (approvalCalls === 1) await firstApproval;
    });
    try {
      const opened = await harness.server.open(harness.root);
      const firstResponsePromise = executeAt(opened.url, "commit");
      await vi.waitFor(() => expect(harness.approvals).toHaveLength(1));

      const duplicateResponse = await executeAt(opened.url, "commit");
      expect(duplicateResponse.status).toBe(409);
      expect(await duplicateResponse.json()).toMatchObject({ error: expect.stringMatching(/already running/i) });

      releaseFirstApproval();
      const acceptedResponse = await firstResponsePromise;
      expect(acceptedResponse.status).toBe(202);
      // The plan id is the preview id: the accepted job carries it so the UI
      // can bind the result to the reviewed plan.
      expect(await acceptedResponse.json()).toMatchObject({ planId: "commit-preview" });
      await vi.waitFor(() => expect(harness.executeCalls).toEqual(["commit"]));
      expect(harness.approvals).toHaveLength(1);
      expect(harness.discarded).toEqual([]);
    } finally {
      releaseFirstApproval();
      await harness.server.close();
    }
  });

  it("discards and releases a reserved preview when its queued job is cancelled", async () => {
    const scheduled: Array<() => void> = [];
    const jobs = new OperationJobManager({
      schedule: (task) => scheduled.push(task),
    });
    const harness = await createHarness("approve", false, undefined, jobs);
    try {
      const opened = await harness.server.open(harness.root);
      const acceptedResponse = await executeAt(opened.url, "commit");
      expect(acceptedResponse.status).toBe(202);
      const accepted = await acceptedResponse.json() as { id: string };
      expect(scheduled).toHaveLength(1);
      expect(harness.executeCalls).toEqual([]);

      const parsed = new URL(opened.url);
      const token = decodeURIComponent(parsed.hash.slice("#token=".length));
      const cancelResponse = await fetch(`${parsed.origin}/api/jobs/${encodeURIComponent(accepted.id)}/cancel`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: parsed.origin,
        },
        body: "{}",
      });

      expect(cancelResponse.status).toBe(200);
      expect(await cancelResponse.json()).toMatchObject({ id: accepted.id, state: "cancelling" });
      expect(harness.executeCalls).toEqual([]);
      expect(harness.discarded).toEqual(["commit-preview"]);

      const retryResponse = await executeAt(opened.url, "commit");
      expect(retryResponse.status).toBe(409);
      expect(await retryResponse.json()).toMatchObject({
        error: expect.not.stringMatching(/already running/i),
      });
      expect(harness.approvals).toHaveLength(1);
    } finally {
      await harness.server.close();
    }
  });
});
