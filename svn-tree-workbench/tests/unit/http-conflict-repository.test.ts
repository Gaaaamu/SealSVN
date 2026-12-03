import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { RepositoryBrowseRequest } from "../../server/src/repository-browser.js";
import type { SvnExecutionOptions, SvnService } from "../../server/src/svn-service.js";
import type {
  ConflictDocument,
  ConflictEditRequest,
  OperationPreview,
  WorkingCopyInfo,
  WriteApprovalRequest,
  WritePreviewCategory,
} from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import type { WriteApprovalGate } from "../../server/src/write-approval.js";

const temporaryPaths: string[] = [];
const CONFLICT_RESULT_LIMIT_BYTES = 2 * 1024 * 1024;

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-conflict-"));
  temporaryPaths.push(root);
  return root;
}

function workingCopyInfo(root: string): WorkingCopyInfo {
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "test-repository-uuid",
    revision: 7,
  };
}

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function readHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function writeHeaders(token: string, origin: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Origin: origin,
  };
}

function conflictDocument(pathValue = "conflicted.txt"): ConflictDocument {
  return {
    path: pathValue,
    token: "a".repeat(64),
    aspects: ["text"],
    classification: "text",
    editable: true,
    artifacts: [
      {
        role: "working",
        relativePath: pathValue,
        state: "text",
        byteLength: 19,
        sha256: "b".repeat(64),
        encoding: "utf8",
        eol: "lf",
        text: "mine and incoming\n",
      },
    ],
    markerHunks: [],
    propertyConflicts: [],
    treeConflicts: [],
  };
}

function conflictPreview(previewId: string, root: string): OperationPreview {
  return {
    previewId,
    kind: "conflict-edit",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    title: "Approve Conflict Result Save",
    description: "Save the reviewed result.",
    paths: [path.join(root, "conflicted.txt")],
    details: [
      { label: "Mode", value: "Save result only" },
      { label: "Result SHA-256", value: "c".repeat(64) },
    ],
    warnings: ["The path remains conflicted."],
  };
}

async function waitForJob(
  origin: string,
  token: string,
  jobId: string,
): Promise<Record<string, unknown>> {
  let snapshot: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const response = await fetch(`${origin}/api/jobs/${jobId}`, { headers: readHeaders(token) });
    snapshot = await response.json() as Record<string, unknown>;
    expect(snapshot.state).toMatch(/succeeded|failed|cancelled/);
  });
  return snapshot;
}

describe("HTTP conflict editor and repository browser routes", () => {
  it("keeps repository browsing and conflict inspection read-only, cancellable, and available in a read-only session", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const listCalls: Array<{ scope: string; request: RepositoryBrowseRequest; execution?: SvnExecutionOptions; expected?: WorkingCopyInfo }> = [];
    const fileCalls: Array<{ scope: string; request: RepositoryBrowseRequest; execution?: SvnExecutionOptions; expected?: WorkingCopyInfo }> = [];
    const conflictInventoryCalls: Array<{ scope: string; execution?: SvnExecutionOptions }> = [];
    const conflictCalls: Array<{ scope: string; path: string; execution?: SvnExecutionOptions }> = [];
    let approvalCalls = 0;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      conflicts: async (scope: string, execution?: SvnExecutionOptions) => {
        conflictInventoryCalls.push({ scope, ...(execution ? { execution } : {}) });
        return {
          generatedAt: "2026-07-23T00:00:00.000Z",
          state: "complete" as const,
          conflicts: [],
          issues: [],
        };
      },
      repositoryList: async (
        scope: string,
        request: RepositoryBrowseRequest,
        execution?: SvnExecutionOptions,
        expected?: WorkingCopyInfo,
      ) => {
        listCalls.push({ scope, request, ...(execution ? { execution } : {}), ...(expected ? { expected } : {}) });
        return {
          repositoryRoot: info.repositoryRoot,
          repositoryUuid: info.repositoryUuid,
          path: request.path ?? "/",
          url: "file:///repository/folder%20name",
          resolvedUrl: "file:///repository/folder%20name",
          revision: 17,
          pegRevision: 19,
          parentPath: "/",
          entries: [],
        };
      },
      repositoryFile: async (
        scope: string,
        request: RepositoryBrowseRequest,
        execution?: SvnExecutionOptions,
        expected?: WorkingCopyInfo,
      ) => {
        fileCalls.push({ scope, request, ...(execution ? { execution } : {}), ...(expected ? { expected } : {}) });
        return {
          repositoryRoot: info.repositoryRoot,
          repositoryUuid: info.repositoryUuid,
          path: request.path ?? "/",
          url: "file:///repository/folder%20name/file%402.txt",
          resolvedUrl: "file:///repository/folder%20name/file%402.txt",
          revision: 17,
          pegRevision: 19,
          contentKind: "text" as const,
          binary: false,
          tooLarge: false,
          text: "historical contents\n",
          encoding: "utf8" as const,
          eol: "lf" as const,
        };
      },
      conflict: async (scope: string, filePath: string, execution?: SvnExecutionOptions) => {
        conflictCalls.push({ scope, path: filePath, ...(execution ? { execution } : {}) });
        return conflictDocument(filePath);
      },
    } as unknown as SvnService;
    const gate: WriteApprovalGate = {
      approve: async () => {
        approvalCalls += 1;
        throw new Error("Read-only HTTP routes must not enter the write confirmation path.");
      },
    };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
    );
    try {
      const opened = await server.open(root, true);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const credentialResponse = await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({
          username: "repository-reader",
          password: "temporary-test-password",
          repositoryRoot: info.repositoryRoot,
        }),
      });
      expect(credentialResponse.status).toBe(200);

      const listQuery = new URLSearchParams({ path: "/folder name", revision: "17", pegRevision: "19" });
      const listResponse = await fetch(`${parsed.origin}/api/repository/list?${listQuery}`, {
        headers: readHeaders(token),
      });
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toMatchObject({ path: "/folder name", revision: 17, pegRevision: 19 });

      const fileQuery = new URLSearchParams({ path: "/folder name/file@2.txt", revision: "17", pegRevision: "19" });
      const fileResponse = await fetch(`${parsed.origin}/api/repository/file?${fileQuery}`, {
        headers: readHeaders(token),
      });
      expect(fileResponse.status).toBe(200);
      expect(await fileResponse.json()).toMatchObject({
        path: "/folder name/file@2.txt",
        revision: 17,
        pegRevision: 19,
        text: "historical contents\n",
      });

      const conflictQuery = new URLSearchParams({ path: "nested/conflicted file.txt" });
      const conflictInventoryResponse = await fetch(`${parsed.origin}/api/conflicts`, {
        headers: readHeaders(token),
      });
      expect(conflictInventoryResponse.status).toBe(200);
      expect(await conflictInventoryResponse.json()).toMatchObject({
        state: "complete",
        conflicts: [],
        issues: [],
      });

      const conflictResponse = await fetch(`${parsed.origin}/api/conflict?${conflictQuery}`, {
        headers: readHeaders(token),
      });
      expect(conflictResponse.status).toBe(200);
      expect(await conflictResponse.json()).toMatchObject({
        path: "nested/conflicted file.txt",
        token: "a".repeat(64),
        editable: true,
      });

      expect(listCalls).toHaveLength(1);
      expect(listCalls[0]).toMatchObject({
        scope: root,
        request: { path: "/folder name", revision: "17", pegRevision: "19" },
        execution: { credentials: { username: "repository-reader", repositoryRoot: info.repositoryRoot } },
        expected: info,
      });
      expect(fileCalls).toHaveLength(1);
      expect(fileCalls[0]).toMatchObject({
        scope: root,
        request: { path: "/folder name/file@2.txt", revision: "17", pegRevision: "19" },
        execution: { credentials: { username: "repository-reader", repositoryRoot: info.repositoryRoot } },
        expected: info,
      });
      expect(conflictCalls).toHaveLength(1);
      expect(conflictCalls[0]).toMatchObject({ scope: root, path: "nested/conflicted file.txt" });
      expect(conflictInventoryCalls).toHaveLength(1);
      expect(conflictInventoryCalls[0]).toMatchObject({ scope: root });
      expect(conflictInventoryCalls[0]?.execution?.credentials).toBeUndefined();
      expect(listCalls[0]?.execution?.signal).toBeInstanceOf(AbortSignal);
      expect(fileCalls[0]?.execution?.signal).toBeInstanceOf(AbortSignal);
      expect(conflictInventoryCalls[0]?.execution?.signal).toBeInstanceOf(AbortSignal);
      expect(conflictCalls[0]?.execution?.signal).toBeInstanceOf(AbortSignal);
      expect(approvalCalls).toBe(0);
    } finally {
      await server.close();
    }
  });

  it("requires a writable session for conflict previews and never echoes the reviewed result", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const captured: Array<{ sessionId: string; request: ConflictEditRequest }> = [];
    const retainedResultBytes = new Map<string, Buffer>();
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: (sessionId: string) => {
        retainedResultBytes.get(sessionId)?.fill(0);
        retainedResultBytes.delete(sessionId);
      },
      previewConflictEdit: async (sessionId: string, _scope: string, request: ConflictEditRequest) => {
        captured.push({ sessionId, request });
        retainedResultBytes.set(sessionId, Buffer.from(request.result));
        return conflictPreview("safe-preview", root);
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const readOnly = await server.open(root, true);
      const writable = await server.open(root);
      const parsed = new URL(writable.url);
      const reviewedResult = "private reviewed merge text that must not be echoed";
      const body = JSON.stringify({
        path: "conflicted.txt",
        token: "a".repeat(64),
        result: reviewedResult,
        mode: "save-and-resolve",
        acknowledgeAdditionalAspects: true,
        acknowledgeMarkers: true,
      });

      const readOnlyResponse = await fetch(`${parsed.origin}/api/conflict/preview`, {
        method: "POST",
        headers: writeHeaders(tokenFrom(readOnly.url), parsed.origin),
        body,
      });
      expect(readOnlyResponse.status).toBe(403);
      expect(captured).toEqual([]);

      const writableResponse = await fetch(`${parsed.origin}/api/conflict/preview`, {
        method: "POST",
        headers: writeHeaders(tokenFrom(writable.url), parsed.origin),
        body,
      });
      const responseText = await writableResponse.text();
      expect(writableResponse.status).toBe(200);
      expect(responseText).not.toContain(reviewedResult);
      expect(responseText).not.toContain(Buffer.from(reviewedResult).toString("base64"));
      expect(Object.keys(JSON.parse(responseText) as Record<string, unknown>).sort()).toEqual([
        "description",
        "details",
        "expiresAt",
        "kind",
        "paths",
        "previewId",
        "title",
        "warnings",
      ]);
      expect(captured).toEqual([{
        sessionId: writable.session.id,
        request: {
          path: "conflicted.txt",
          token: "a".repeat(64),
          result: reviewedResult,
          mode: "save-and-resolve",
          acknowledgeAdditionalAspects: true,
          acknowledgeMarkers: true,
        },
      }]);
    } finally {
      await server.close();
    }
  });

  it("rejects conflict results above the editor limit and JSON bodies above the endpoint limit", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let previewCalls = 0;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewConflictEdit: async (_sessionId: string, _scope: string, request: ConflictEditRequest) => {
        previewCalls += 1;
        if (Buffer.byteLength(request.result, "utf8") > CONFLICT_RESULT_LIMIT_BYTES) {
          throw new Error(`Conflict result exceeds the ${CONFLICT_RESULT_LIMIT_BYTES}-byte editor limit.`);
        }
        return conflictPreview("unused", root);
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const headers = writeHeaders(tokenFrom(opened.url), parsed.origin);

      const oversizedResult = await fetch(`${parsed.origin}/api/conflict/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          path: "conflicted.txt",
          token: "a".repeat(64),
          result: "x".repeat(CONFLICT_RESULT_LIMIT_BYTES + 1),
          mode: "save",
        }),
      });
      expect(oversizedResult.status).toBe(413);
      expect(await oversizedResult.json()).toMatchObject({ error: expect.stringMatching(/editor limit/i) });
      expect(previewCalls).toBe(1);

      const oversizedJson = await fetch(`${parsed.origin}/api/conflict/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          path: "conflicted.txt",
          token: "a".repeat(64),
          result: "y".repeat(8 * 1024 * 1024),
          mode: "save",
        }),
      });
      expect(oversizedJson.status).toBe(413);
      expect(await oversizedJson.json()).toMatchObject({ error: expect.stringMatching(/body is too large/i) });
      expect(previewCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("returns client error statuses for bounded conflict validation failures", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const failures = new Map<string, { message: string; status: number }>([
      ["oversized-review", {
        message: "The exact conflict change review exceeds 65536 bytes; use an external merge editor for this change.",
        status: 413,
      }],
      ["property-only", {
        message: "This conflict does not have an editable text aspect.",
        status: 422,
      }],
      ["binary-artifact", {
        message: "The file contains binary control characters.",
        status: 422,
      }],
      ["utf32-artifact", {
        message: "UTF-32 conflict files are not supported.",
        status: 422,
      }],
      ["aggregate-limit", {
        message: "The conflict document exceeds its aggregate text safety limit.",
        status: 422,
      }],
      ["missing-acknowledgement", {
        message: "Marking this combined conflict resolved requires acknowledging its property or tree conflict aspects.",
        status: 400,
      }],
    ]);
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewConflictEdit: async (_sessionId: string, _scope: string, request: ConflictEditRequest) => {
        const failure = failures.get(request.result);
        if (!failure) throw new Error("Unexpected validation test input.");
        throw new Error(failure.message);
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const headers = writeHeaders(tokenFrom(opened.url), parsed.origin);
      for (const [result, expected] of failures) {
        const response = await fetch(`${parsed.origin}/api/conflict/preview`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            path: "conflicted.txt",
            token: "a".repeat(64),
            result,
            mode: "save-and-resolve",
          }),
        });
        expect(response.status, result).toBe(expected.status);
        expect(await response.json()).toMatchObject({ error: expected.message });
      }
    } finally {
      await server.close();
    }
  });

  it("binds conflict execution to the preview owner, enters the confirmation path, and rejects reuse", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const previews = new Map<string, { owner: string; resultBytes: Buffer; preview: OperationPreview }>();
    const approvals: WriteApprovalRequest[] = [];
    const discarded: Array<{ sessionId: string; previewId: string }> = [];
    const executeCalls: Array<{ sessionId: string; previewId: string }> = [];
    let previewCounter = 0;
    let notifyApproval!: () => void;
    let releaseApproval!: () => void;
    const approvalStarted = new Promise<void>((resolve) => { notifyApproval = resolve; });
    const approvalReleased = new Promise<void>((resolve) => { releaseApproval = resolve; });
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: (sessionId: string) => {
        for (const [id, stored] of previews) {
          if (stored.owner !== sessionId) continue;
          stored.resultBytes.fill(0);
          previews.delete(id);
        }
      },
      previewConflictEdit: async (sessionId: string, _scope: string, request: ConflictEditRequest) => {
        const preview = conflictPreview(`conflict-preview-${++previewCounter}`, root);
        previews.set(preview.previewId, { owner: sessionId, resultBytes: Buffer.from(request.result), preview });
        return preview;
      },
      writeApprovalRequest: (
        sessionId: string,
        previewId: string,
        category: WritePreviewCategory,
      ): WriteApprovalRequest => {
        const stored = previews.get(previewId);
        if (!stored || stored.owner !== sessionId) {
          throw new Error("SVN write preview is invalid or belongs to another session.");
        }
        if (category !== "conflict") throw new Error("Unexpected write preview category.");
        return {
          sessionId,
          previewId,
          expiresAt: stored.preview.expiresAt,
          operationDigest: "d".repeat(64),
          category: "conflict",
          kind: "conflict-edit",
          title: stored.preview.title,
          description: stored.preview.description,
          paths: [...stored.preview.paths],
          details: [
            { label: "Canonical working copy root", value: root },
            { label: "Canonical absolute victim", value: path.join(root, "conflicted.txt") },
            ...stored.preview.details.map((detail) => ({ ...detail })),
            { label: "Exact working-to-result review", value: stored.resultBytes.toString("utf8") },
          ],
          warnings: [...stored.preview.warnings],
        };
      },
      discardWritePreview: (sessionId: string, previewId: string) => {
        discarded.push({ sessionId, previewId });
        const stored = previews.get(previewId);
        if (stored?.owner !== sessionId) return;
        stored.resultBytes.fill(0);
        previews.delete(previewId);
      },
      executeConflictEdit: async (sessionId: string, previewId: string) => {
        const stored = previews.get(previewId);
        previews.delete(previewId);
        if (!stored || stored.owner !== sessionId) throw new Error("Conflict edit preview is invalid or has already been used.");
        executeCalls.push({ sessionId, previewId });
        stored.resultBytes.fill(0);
        return { kind: "conflict-edit" as const, paths: [...stored.preview.paths], output: "", resolved: true };
      },
    } as unknown as SvnService;
    const gate: WriteApprovalGate = {
      async approve(request) {
        approvals.push(request);
        notifyApproval();
        await approvalReleased;
      },
    };
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      undefined,
      jobs,
    );
    try {
      const owner = await server.open(root);
      const stranger = await server.open(root);
      const parsed = new URL(owner.url);
      const ownerToken = tokenFrom(owner.url);
      const strangerToken = tokenFrom(stranger.url);
      const reviewedResult = "approved result kept only in the service preview";
      const previewResponse = await fetch(`${parsed.origin}/api/conflict/preview`, {
        method: "POST",
        headers: writeHeaders(ownerToken, parsed.origin),
        body: JSON.stringify({
          path: "conflicted.txt",
          token: "a".repeat(64),
          result: reviewedResult,
          mode: "save-and-resolve",
        }),
      });
      expect(previewResponse.status).toBe(200);
      const preview = await previewResponse.json() as OperationPreview;

      const strangerExecute = await fetch(`${parsed.origin}/api/conflict/execute`, {
        method: "POST",
        headers: writeHeaders(strangerToken, parsed.origin),
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      expect(strangerExecute.status).toBe(400);
      expect(approvals).toEqual([]);
      expect(executeCalls).toEqual([]);
      expect(previews.has(preview.previewId)).toBe(true);

      const ownerExecutePromise = fetch(`${parsed.origin}/api/conflict/execute`, {
        method: "POST",
        headers: writeHeaders(ownerToken, parsed.origin),
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      await approvalStarted;
      expect(executeCalls).toEqual([]);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]).toMatchObject({
        sessionId: owner.session.id,
        previewId: preview.previewId,
        category: "conflict",
        kind: "conflict-edit",
      });
      expect(JSON.stringify(approvals[0])).toContain(reviewedResult);
      expect(JSON.stringify(preview)).not.toContain(reviewedResult);

      releaseApproval();
      const ownerExecute = await ownerExecutePromise;
      expect(ownerExecute.status).toBe(202);
      const created = await ownerExecute.json() as { id: string; kind: string };
      expect(created.kind).toBe("conflict-edit");
      expect(await waitForJob(parsed.origin, ownerToken, created.id)).toMatchObject({
        state: "succeeded",
        result: { kind: "conflict-edit", resolved: true },
      });
      expect(executeCalls).toEqual([{ sessionId: owner.session.id, previewId: preview.previewId }]);

      const reused = await fetch(`${parsed.origin}/api/conflict/execute`, {
        method: "POST",
        headers: writeHeaders(ownerToken, parsed.origin),
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      expect(reused.status).toBe(400);
      expect(approvals).toHaveLength(1);
      expect(executeCalls).toHaveLength(1);
      expect(discarded).toEqual([
        { sessionId: stranger.session.id, previewId: preview.previewId },
        { sessionId: owner.session.id, previewId: preview.previewId },
      ]);
    } finally {
      releaseApproval();
      await server.close();
    }
  });
});
