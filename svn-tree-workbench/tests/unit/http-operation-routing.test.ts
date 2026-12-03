import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCredentialStore } from "../../server/src/credentials.js";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import {
  CONFLICT_RESOLUTION_CHOICES,
  OperationPostflightError,
  type SvnService,
} from "../../server/src/svn-service.js";
import type { OperationRequest, WorkingCopyInfo, WriteApprovalRequest } from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import type { WriteApprovalGate } from "../../server/src/write-approval.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-routing-"));
  temporaryPaths.push(root);
  return root;
}

function info(root: string, repositoryUrl = "file:///repository/trunk", revision = 1): WorkingCopyInfo {
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl,
    repositoryUuid: "test-uuid",
    revision,
  };
}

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

async function waitForJob(origin: string, token: string, jobId: string): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const response = await fetch(`${origin}/api/jobs/${jobId}`, { headers: { Authorization: `Bearer ${token}` } });
    last = await response.json() as Record<string, unknown>;
    expect(last.state).toMatch(/succeeded|failed|cancelled/);
  });
  return last;
}

describe("HTTP operation request routing", () => {
  it("passes the session-open working-copy identity through every scope-bound route", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    const calls: string[] = [];
    const expectIdentity = (label: string, actual: unknown) => {
      expect(actual, label).toEqual(workingCopy);
      calls.push(label);
    };
    const preview = (kind: string) => ({
      previewId: `preview-${kind}`,
      kind,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      title: "Preview",
      description: "Preview",
      paths: [],
      details: [],
      warnings: [],
    });
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      status: async (
        _scope: string,
        execution: { signal?: AbortSignal } | undefined,
        expected: unknown,
      ) => {
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        expectIdentity("status", expected);
        return {};
      },
      conflicts: async (_scope: string, _execution: unknown, expected: unknown) => {
        expectIdentity("conflicts", expected);
        return {};
      },
      repositoryStatus: async (_scope: string, _request: unknown, _execution: unknown, expected: unknown) => {
        expectIdentity("repository-status", expected);
        return {};
      },
      diff: async (_scope: string, _path: string, _signal: unknown, expected: unknown) => {
        expectIdentity("diff", expected);
        return {};
      },
      revisionDiff: async (_scope: string, _revision: number, _execution: unknown, expected: unknown) => {
        expectIdentity("revision-diff", expected);
        return {};
      },
      log: async (_scope: string, _limit: number, _startRevision: number | undefined, _execution: unknown, expected: unknown) => {
        expectIdentity("log", expected);
        return {};
      },
      revision: async (_scope: string, _revision: number, _execution: unknown, expected: unknown) => {
        expectIdentity("revision", expected);
        return {};
      },
      conflict: async (_scope: string, _path: string, _execution: unknown, expected: unknown) => {
        expectIdentity("conflict", expected);
        return {};
      },
      previewConflictEdit: async (
        _sessionId: string,
        _scope: string,
        _request: unknown,
        _execution: unknown,
        expected: unknown,
      ) => {
        expectIdentity("conflict-preview", expected);
        return preview("conflict-edit");
      },
      previewCommit: async (
        _sessionId: string,
        _scope: string,
        _paths: string[],
        _message: string,
        expected: unknown,
      ) => {
        expectIdentity("commit-preview", expected);
        return preview("commit");
      },
      previewAdd: async (
        _sessionId: string,
        _scope: string,
        _paths: string[],
        expected: unknown,
      ) => {
        expectIdentity("add-preview", expected);
        return preview("add");
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const readHeaders = { Authorization: `Bearer ${token}` };
      const getRoutes = [
        "/api/status",
        "/api/conflicts",
        "/api/repository-status",
        "/api/diff?path=file.txt",
        "/api/revision-diff?revision=1",
        "/api/log",
        "/api/revision/1",
        "/api/conflict?path=file.txt",
      ];
      for (const route of getRoutes) {
        const response = await fetch(`${parsed.origin}${route}`, { headers: readHeaders });
        expect(response.status, route).toBe(200);
      }
      const writes = [
        ["/api/conflict/preview", {
          path: "file.txt",
          token: "a".repeat(64),
          result: "resolved\n",
          mode: "save",
        }],
        ["/api/commit/preview", { paths: ["file.txt"], message: "Reviewed change" }],
        ["/api/add/preview", { paths: ["new.txt"] }],
      ] as const;
      for (const [route, body] of writes) {
        const response = await fetch(`${parsed.origin}${route}`, {
          method: "POST",
          headers: writeHeaders(token, parsed.origin),
          body: JSON.stringify(body),
        });
        expect(response.status, route).toBe(200);
      }
      expect(calls).toEqual([
        "status",
        "conflicts",
        "repository-status",
        "diff",
        "revision-diff",
        "log",
        "revision",
        "conflict",
        "conflict-preview",
        "commit-preview",
        "add-preview",
      ]);
    } finally {
      await server.close();
    }
  });

  it("cancels status work when the HTTP client disconnects", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    let observedSignal: AbortSignal | undefined;
    let settleStatus: (() => void) | undefined;
    let reportCancellation: (() => void) | undefined;
    const cancellationObserved = new Promise<void>((resolve) => {
      reportCancellation = resolve;
    });
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      status: async (
        _scope: string,
        execution?: { signal?: AbortSignal },
      ) => new Promise<Record<string, never>>((complete, reject) => {
        observedSignal = execution?.signal;
        settleStatus = () => complete({});
        observedSignal?.addEventListener("abort", () => {
          reportCancellation?.();
          reject(new Error("Status request cancelled."));
        }, { once: true });
      }),
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    const controller = new AbortController();
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const pending = fetch(`${parsed.origin}/api/status`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });

      await vi.waitFor(() => expect(observedSignal).toBeInstanceOf(AbortSignal));
      controller.abort();

      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await cancellationObserved;
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      controller.abort();
      settleStatus?.();
      await server.close();
    }
  });

  it("parses working-copy and repository-tool operations with their exact request shapes", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    const captured: OperationRequest[] = [];
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewOperation: async (
        _sessionId: string,
        _basePath: string,
        _scope: string,
        request: OperationRequest,
        _execution: unknown,
        expectedIdentity: unknown,
      ) => {
        expect(expectedIdentity).toEqual(workingCopy);
        captured.push(request);
        return {
          previewId: `preview-${request.kind}`,
          kind: request.kind,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          title: "Preview",
          description: "Preview",
          paths: [],
          details: [],
          warnings: [],
        };
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const requests = [
        { kind: "delete", paths: ["old.txt"] },
        { kind: "move", source: "old.txt", destination: "folder/new.txt" },
        { kind: "rename", source: "folder/new.txt", name: "renamed.txt" },
        {
          kind: "switch",
          path: "branch",
          repositoryUrl: "file:///repository/branches/next",
          revision: "12",
          depth: "files",
          includeExternals: false,
        },
        {
          kind: "relocate",
          fromRepositoryRoot: "file:///old-repository",
          toRepositoryRoot: "file:///new-repository",
        },
        ...CONFLICT_RESOLUTION_CHOICES.map((accept): OperationRequest => ({
          kind: "resolve",
          paths: [`${accept}.txt`],
          accept,
        })),
        {
          kind: "branch",
          sourceUrl: "file:///repository/trunk",
          targetUrl: "file:///repository/branches/topic",
          sourceRevision: "12",
          message: "Create topic branch",
        },
        {
          kind: "tag",
          sourceUrl: "file:///repository/trunk",
          targetUrl: "file:///repository/tags/v1",
          sourceRevision: "12",
          message: "Create v1 tag",
        },
        {
          kind: "merge",
          sourceUrl: "file:///repository/branches/topic",
          targetPath: ".",
          revisionRange: "10:12",
        },
        {
          kind: "property-set",
          paths: ["file.txt"],
          name: "custom:reviewed",
          value: "yes",
          valueEncoding: "utf8",
        },
        { kind: "property-delete", paths: ["file.txt"], name: "custom:reviewed" },
        { kind: "patch-apply", patch: "Index: file.txt\n--- file.txt\n+++ file.txt\n", strip: 0 },
        { kind: "patch-apply", patch: "SW5kZXg6IGZpbGUudHh0Cg==", patchEncoding: "base64", strip: 1 },
      ] satisfies OperationRequest[];

      for (const request of requests) {
        const response = await fetch(`${parsed.origin}/api/operation/preview`, {
          method: "POST",
          headers: writeHeaders(token, parsed.origin),
          body: JSON.stringify(request),
        });
        expect(response.status, request.kind).toBe(200);
      }
      expect(captured).toEqual(requests);

      const invalidBoolean = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({
          kind: "switch",
          repositoryUrl: "file:///repository/branches/next",
          includeExternals: "false",
        }),
      });
      expect(invalidBoolean.status).toBe(400);
      const invalidPatchEncoding = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ kind: "patch-apply", patch: "", patchEncoding: "binary" }),
      });
      expect(invalidPatchEncoding.status).toBe(400);
      const invalidResolutionChoice = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ kind: "resolve", paths: ["file.txt"], accept: "base" }),
      });
      expect(invalidResolutionChoice.status).toBe(400);
      expect(captured).toHaveLength(requests.length);
    } finally {
      await server.close();
    }
  });

  it.each([
    {
      kind: "merge",
      sourceUrl: "file:///repository/branches/topic",
      targetPath: ".",
      revisionRange: "10:12",
    },
    {
      kind: "patch-apply",
      patch: "Index: file.txt\n--- file.txt\n+++ file.txt\n",
      strip: 0,
    },
  ] satisfies OperationRequest[])(
    "rejects $kind preview before any dry-run in a read-only session",
    async (request) => {
      const root = await createRoot();
      const workingCopy = info(root);
      let previewCalls = 0;
      const fakeService = {
        info: async () => workingCopy,
        checkoutBaseForWorkingCopy: async () => path.dirname(root),
        isWorkingCopyWriteProtected: () => false,
        clearSession: () => undefined,
        previewOperation: async () => {
          previewCalls += 1;
          throw new Error("Read-only operation preview reached the SVN service.");
        },
      } as unknown as SvnService;
      const server = new WorkbenchHttpServer(fakeService, root);
      try {
        const opened = await server.open(root, true);
        const parsed = new URL(opened.url);
        const response = await fetch(`${parsed.origin}/api/operation/preview`, {
          method: "POST",
          headers: writeHeaders(tokenFrom(opened.url), parsed.origin),
          body: JSON.stringify(request),
        });

        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: expect.stringMatching(/read-only/i) });
        expect(previewCalls).toBe(0);
      } finally {
        await server.close();
      }
    },
  );

  it("does not acquire or pass a session credential lease while previewing Checkout", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    let previewCredentials: { username?: string } | undefined;
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewOperation: async (
        _sessionId: string,
        _basePath: string,
        _scope: string,
        request: OperationRequest,
        execution?: { credentials?: { username: string } },
      ) => {
        if (request.kind !== "checkout") throw new Error("Expected Checkout preview.");
        previewCredentials = execution?.credentials;
        return {
          previewId: "checkout-offline-preview",
          kind: "checkout" as const,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          title: "Confirm Checkout",
          description: "Offline preview",
          paths: [request.destination],
          details: [],
          warnings: [],
        };
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const credentialResponse = await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ username: "checkout-user", password: "checkout-secret" }),
      });
      expect(credentialResponse.status).toBe(200);

      const previewResponse = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({
          kind: "checkout",
          repositoryUrl: "https://example.invalid/repository/trunk",
          destination: path.join(path.dirname(root), `${path.basename(root)}-checkout`),
        }),
      });

      expect(previewResponse.status).toBe(200);
      expect(previewCredentials).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("routes blame, direct property inspection, and read-only patch export without host write approval", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    const calls: Array<{ kind: string; value: unknown }> = [];
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      blame: async (_scope: string, target: string, request: unknown, _execution: unknown, expectedIdentity: unknown) => {
        expect(expectedIdentity).toEqual(workingCopy);
        calls.push({ kind: "blame", value: { target, request } });
        return { target, startRevision: 1, endRevision: 4, encoding: "utf8", byteLength: 4, sha256: "a", eol: "lf", endsWithNewline: true, lines: [] };
      },
      properties: async (_scope: string, target: string, _execution: unknown, expectedIdentity: unknown) => {
        expect(expectedIdentity).toEqual(workingCopy);
        calls.push({ kind: "properties", value: target });
        return [{ target, properties: [] }];
      },
      exportPatch: async (_scope: string, paths: string[], _execution: unknown, expectedIdentity: unknown) => {
        expect(expectedIdentity).toEqual(workingCopy);
        calls.push({ kind: "patch", value: paths });
        return { patch: "", patchBase64: "", byteLength: 0, sha256: "empty", targets: paths };
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root, true);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const readHeaders = { Authorization: `Bearer ${token}` };

      const blame = await fetch(`${parsed.origin}/api/blame?path=src%2Ffile.txt&startRevision=1&endRevision=4`, { headers: readHeaders });
      expect(blame.status).toBe(200);
      const properties = await fetch(`${parsed.origin}/api/properties?path=src%2Ffile.txt`, { headers: readHeaders });
      expect(properties.status).toBe(200);
      const patchResponse = await fetch(`${parsed.origin}/api/patch/export`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ paths: ["src/file.txt"] }),
      });
      expect(patchResponse.status).toBe(200);
      expect(calls).toEqual([
        { kind: "blame", value: { target: "src/file.txt", request: { startRevision: 1, endRevision: 4 } } },
        { kind: "properties", value: "src/file.txt" },
        { kind: "patch", value: ["src/file.txt"] },
      ]);
    } finally {
      await server.close();
    }
  });

  it("accepts a canonical-base64 16 MiB patch without relaxing ordinary JSON routes", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    const rawPatchBytes = 16 * 1024 * 1024;
    const patch = Buffer.alloc(rawPatchBytes, 0x61).toString("base64");
    const operationBody = JSON.stringify({ kind: "patch-apply", patch, patchEncoding: "base64", strip: 0 });
    expect(Buffer.byteLength(operationBody)).toBeGreaterThan(20 * 1024 * 1024);
    expect(Buffer.byteLength(operationBody)).toBeLessThan(24 * 1024 * 1024);

    let receivedPatchLength = 0;
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewOperation: async (
        _sessionId: string,
        _basePath: string,
        _scope: string,
        request: OperationRequest,
        _execution: unknown,
        expectedIdentity: unknown,
      ) => {
        if (request.kind !== "patch-apply") throw new Error("Expected a patch request.");
        expect(expectedIdentity).toEqual(workingCopy);
        receivedPatchLength = request.patch.length;
        return {
          previewId: "large-patch-preview",
          kind: request.kind,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          title: "Preview",
          description: "Preview",
          paths: ["large.patch"],
          details: [],
          warnings: [],
        };
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const operationResponse = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: operationBody,
      });
      expect(operationResponse.status).toBe(200);
      expect(receivedPatchLength).toBe(patch.length);

      const ordinaryBody = JSON.stringify({ keys: ["x".repeat(1024 * 1024)] });
      const ordinaryResponse = await fetch(`${parsed.origin}/api/file-icons`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: ordinaryBody,
      });
      expect(ordinaryResponse.status).toBe(413);
    } finally {
      await server.close();
    }
  });

  it("retries a private Relocate preview with credentials scoped to its target and promotes them only after success", async () => {
    const root = await createRoot();
    const initialInfo = info(root);
    const targetRoot = "svn://target.example.test/repository";
    const relocatedInfo: WorkingCopyInfo = {
      ...initialInfo,
      repositoryRoot: targetRoot,
      repositoryUrl: `${targetRoot}/trunk`,
    };
    const attempts: Array<{ kind: OperationRequest["kind"]; username?: string; repositoryRoot?: string }> = [];
    let executionCredentials: { username: string; repositoryRoot?: string } | undefined;
    const fakeService = {
      info: async () => initialInfo,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewOperation: async (
        _sessionId: string,
        _basePath: string,
        _scope: string,
        request: OperationRequest,
        execution?: { credentials?: { username: string; repositoryRoot?: string } },
      ) => {
        attempts.push({
          kind: request.kind,
          ...(execution?.credentials ? {
            username: execution.credentials.username,
            repositoryRoot: execution.credentials.repositoryRoot,
          } : {}),
        });
        if (
          request.kind === "relocate" &&
          (execution?.credentials?.repositoryRoot !== targetRoot || execution.credentials.username !== "target-user")
        ) {
          throw new Error("svn: E170001: Authentication failed.");
        }
        return {
          previewId: `preview-${request.kind}`,
          kind: request.kind,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          title: "Preview",
          description: "Preview",
          paths: [root],
          details: [],
          warnings: [],
        };
      },
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "relocate-digest",
        category: "operation",
        kind: "relocate",
        title: "Approve Relocate",
        description: "Test",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => targetRoot,
      executeOperation: async (
        _sessionId: string,
        _previewId: string,
        execution?: { credentials?: { username: string; repositoryRoot?: string } },
      ) => {
        executionCredentials = execution?.credentials ? {
          username: execution.credentials.username,
          ...(execution.credentials.repositoryRoot
            ? { repositoryRoot: execution.credentials.repositoryRoot }
            : {}),
        } : undefined;
        return { kind: "relocate", paths: [root], output: "", info: relocatedInfo };
      },
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const jobs = new OperationJobManager();
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      credentials,
      jobs,
    );
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const relocateRequest: OperationRequest = {
        kind: "relocate",
        fromRepositoryRoot: initialInfo.repositoryRoot,
        toRepositoryRoot: targetRoot,
      };

      await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ username: "source-user", password: "source-test-secret" }),
      });
      const firstPreview = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify(relocateRequest),
      });
      expect(firstPreview.status).toBe(401);
      expect(await firstPreview.json()).toMatchObject({ code: "SVN_AUTH_REQUIRED" });

      const scopedCredential = await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({
          username: "wrong-target-user",
          password: "wrong-target-test-secret",
          repositoryRoot: targetRoot,
        }),
      });
      expect(scopedCredential.status).toBe(200);
      expect(await scopedCredential.json()).toMatchObject({
        configured: true,
        username: "wrong-target-user",
        repositoryRoot: targetRoot,
      });

      const secondPreview = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify(relocateRequest),
      });
      expect(secondPreview.status).toBe(401);
      expect(await secondPreview.json()).toMatchObject({ code: "SVN_AUTH_REQUIRED" });

      await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({
          username: "target-user",
          password: "target-test-secret",
          repositoryRoot: targetRoot,
        }),
      });
      const thirdPreview = await fetch(`${parsed.origin}/api/operation/preview`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify(relocateRequest),
      });
      expect(thirdPreview.status).toBe(200);
      const preview = await thirdPreview.json() as { previewId: string };
      expect(attempts).toEqual([
        { kind: "relocate" },
        { kind: "relocate", username: "wrong-target-user", repositoryRoot: targetRoot },
        { kind: "relocate", username: "target-user", repositoryRoot: targetRoot },
      ]);

      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      expect(execute.status).toBe(202);
      const created = await execute.json() as { id: string };
      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({ state: "succeeded" });
      expect(executionCredentials).toEqual({ username: "target-user", repositoryRoot: targetRoot });

      const promotedSummary = await fetch(`${parsed.origin}/api/credentials`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(await promotedSummary.json()).toMatchObject({ configured: true, username: "target-user" });
      expect(credentials.get(opened.session.id)?.username).toBe("target-user");
      expect(credentials.get(opened.session.id, targetRoot)).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("retains the source lease when Relocate starts but fails with the working copy still on its original root", async () => {
    const root = await createRoot();
    const initialInfo = info(root);
    const targetRoot = "svn://target.example.test/repository";
    const fakeService = {
      info: async () => initialInfo,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "relocate-failure-digest",
        category: "operation",
        kind: "relocate",
        title: "Approve Relocate",
        description: "Test",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => targetRoot,
      executeOperation: async (
        _sessionId: string,
        _previewId: string,
        execution?: { onProgress?: (update: { phase: string; message: string }) => void },
      ) => {
        execution?.onProgress?.({ phase: "relocate", message: "Relocate started." });
        throw new Error("Injected Relocate failure before working-copy metadata changed.");
      },
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const jobs = new OperationJobManager();
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      credentials,
      jobs,
    );
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      credentials.set(opened.session.id, "source-user", "source-test-secret");
      credentials.set(opened.session.id, "target-user", "target-test-secret", targetRoot);

      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: "relocate-failure" }),
      });
      expect(execute.status).toBe(202);
      const created = await execute.json() as { id: string };
      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({ state: "failed" });
      expect(credentials.get(opened.session.id)?.username).toBe("source-user");
      expect(credentials.get(opened.session.id, targetRoot)?.username).toBe("target-user");
    } finally {
      await server.close();
    }
  });

  it("invalidates a failed Relocate when the original repository authority can no longer be proven", async () => {
    const root = await createRoot();
    const initialInfo = info(root);
    const targetRoot = "svn://target.example.test/repository";
    const relocatedInfo = {
      ...initialInfo,
      repositoryRoot: targetRoot,
      repositoryUrl: `${targetRoot}/trunk`,
    };
    let infoCalls = 0;
    const fakeService = {
      info: async () => {
        infoCalls += 1;
        return infoCalls === 1 ? initialInfo : relocatedInfo;
      },
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "relocate-changed-authority",
        category: "operation",
        kind: "relocate",
        title: "Approve Relocate",
        description: "Test",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => targetRoot,
      executeOperation: async (
        _sessionId: string,
        _previewId: string,
        execution?: { onProgress?: (update: { phase: string; message: string }) => void },
      ) => {
        execution?.onProgress?.({ phase: "relocate", message: "Relocate started." });
        throw new Error("Injected failure after the working-copy authority changed.");
      },
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const jobs = new OperationJobManager();
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      credentials,
      jobs,
    );

    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      credentials.set(opened.session.id, "source-user", "source-test-secret");
      credentials.set(opened.session.id, "target-user", "target-test-secret", targetRoot);
      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: "relocate-changed-authority" }),
      });
      const created = await execute.json() as { id: string };

      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({ state: "failed" });
      expect(credentials.get(opened.session.id)).toBeUndefined();
      expect(credentials.get(opened.session.id, targetRoot)).toBeUndefined();
      expect(await fetch(`${parsed.origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((response) => response.json())).toMatchObject({
        mode: "checkout",
        readOnly: true,
      });
    } finally {
      await server.close();
    }
  });

  it("refreshes the session directly from switch and relocate result info", async () => {
    const root = await createRoot();
    const initialInfo = info(root);
    let infoCalls = 0;
    const results: Record<string, WorkingCopyInfo> = {
      switch: info(root, "file:///repository/branches/next", 7),
      relocate: {
        ...info(root, "file:///new-repository/branches/next", 7),
        repositoryRoot: "file:///new-repository",
      },
    };
    const fakeService = {
      info: async () => {
        infoCalls += 1;
        if (infoCalls > 1) throw new Error("Session attach must use result.info without an extra svn info call.");
        return initialInfo;
      },
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: `digest-${previewId}`,
        category: "operation",
        kind: previewId as "switch" | "relocate",
        title: "Approve operation",
        description: "Test",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: (_sessionId: string, previewId: string) =>
        previewId === "relocate" ? "file:///new-repository" : undefined,
      executeOperation: async (_sessionId: string, previewId: string) => ({
        kind: previewId,
        paths: [root],
        output: "",
        info: results[previewId],
      }),
    } as unknown as SvnService;
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      new SessionCredentialStore(),
      new OperationJobManager(),
    );
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);

      for (const kind of ["switch", "relocate"] as const) {
        const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
          method: "POST",
          headers: writeHeaders(token, parsed.origin),
          body: JSON.stringify({ previewId: kind }),
        });
        expect(execute.status).toBe(202);
        const created = await execute.json() as { id: string };
        expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({ state: "succeeded" });

        const session = await fetch(`${parsed.origin}/api/session`, { headers: { Authorization: `Bearer ${token}` } });
        expect(await session.json()).toMatchObject({ info: results[kind] });
      }
      expect(infoCalls).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("fails closed when SVN succeeds but the active session cannot bind the relocated identity", async () => {
    const root = await createRoot();
    const initialInfo = info(root);
    const relocatedInfo: WorkingCopyInfo = {
      ...initialInfo,
      repositoryRoot: "file:///new-repository",
      repositoryUrl: "file:///new-repository/trunk",
      revision: 2,
    };
    let checkoutBaseCalls = 0;
    const fakeService = {
      info: async () => initialInfo,
      checkoutBaseForWorkingCopy: async () => {
        checkoutBaseCalls += 1;
        if (checkoutBaseCalls > 1) throw new Error("Injected session bind failure.");
        return path.dirname(root);
      },
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string): WriteApprovalRequest => ({
        sessionId,
        previewId: "relocate",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "relocate-bind-failure",
        category: "operation",
        kind: "relocate",
        title: "Approve relocate",
        description: "Test",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => relocatedInfo.repositoryRoot,
      executeOperation: async () => ({
        kind: "relocate",
        paths: [root],
        output: "",
        info: relocatedInfo,
      }),
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      credentials,
      new OperationJobManager(),
    );

    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      credentials.set(opened.session.id, "source-user", "source-password");
      credentials.set(
        opened.session.id,
        "target-user",
        "target-password",
        relocatedInfo.repositoryRoot,
      );

      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: "relocate" }),
      });
      expect(execute.status).toBe(202);
      const created = await execute.json() as { id: string };
      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({
        state: "failed",
        error: expect.stringContaining("must be reopened"),
      });
      expect(credentials.get(opened.session.id)).toBeUndefined();
      expect(credentials.get(opened.session.id, relocatedInfo.repositoryRoot)).toBeUndefined();

      const sessionResponse = await fetch(`${parsed.origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const sessionPayload = await sessionResponse.json() as Record<string, unknown>;
      expect(sessionPayload).toMatchObject({
        mode: "checkout",
        readOnly: true,
      });
      expect(sessionPayload).not.toHaveProperty("info");
    } finally {
      await server.close();
    }
  });

  it.each(["update", "switch", "relocate"] as const)(
    "invalidates the active session when a completed %s cannot verify its new identity",
    async (kind) => {
      const root = await createRoot();
      const initialInfo = info(root);
      const targetRoot = "file:///new-repository";
      const outputMarker = `SHOULD_NOT_ESCAPE_${kind.toUpperCase()}_JOB_RESULT`;
      const redundantOutput = `${outputMarker}: command detail\n`.repeat(1_000);
      const fakeService = {
        info: async () => initialInfo,
        checkoutBaseForWorkingCopy: async () => path.dirname(root),
        isWorkingCopyWriteProtected: () => false,
        clearSession: () => undefined,
        writeApprovalRequest: (sessionId: string): WriteApprovalRequest => ({
          sessionId,
          previewId: kind,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          operationDigest: `${kind}-postflight-failure`,
          category: "operation",
          kind,
          title: `Approve ${kind}`,
          description: "Test",
          paths: [root],
          details: [],
          warnings: [],
        }),
        discardWritePreview: () => undefined,
        operationCredentialRepositoryRoot: () => kind === "relocate" ? targetRoot : undefined,
        executeOperation: async () => {
          throw new OperationPostflightError({
            kind,
            paths: [root],
            output: redundantOutput,
          }, new Error("Injected identity postflight failure."));
        },
      } as unknown as SvnService;
      const credentials = new SessionCredentialStore();
      const jobs = new OperationJobManager();
      const gate: WriteApprovalGate = { approve: async () => undefined };
      const server = new WorkbenchHttpServer(
        fakeService,
        root,
        undefined,
        new UiPreferenceStore(path.join(root, "state", "preferences.json")),
        gate,
        credentials,
        jobs,
      );

      try {
        const opened = await server.open(root);
        const parsed = new URL(opened.url);
        const token = tokenFrom(opened.url);
        credentials.set(opened.session.id, "source-user", "source-secret");
        credentials.set(opened.session.id, "target-user", "target-secret", targetRoot);
        const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
          method: "POST",
          headers: writeHeaders(token, parsed.origin),
          body: JSON.stringify({ previewId: kind }),
        });
        const created = await execute.json() as { id: string };
        const completed = await waitForJob(parsed.origin, token, created.id);

        expect(completed).toMatchObject({
          state: "succeeded",
          result: {
            kind,
            workbenchWarning: expect.stringContaining("active session was disabled"),
            sessionInvalidated: true,
          },
          recentEvents: expect.arrayContaining([
            expect.objectContaining({
              kind: "stderr",
              activityState: "warning",
            }),
          ]),
        });
        expect(completed.result).not.toHaveProperty("output");
        expect(JSON.stringify(completed)).not.toContain(outputMarker);
        const listed = await fetch(`${parsed.origin}/api/jobs/active`, {
          headers: { Authorization: `Bearer ${token}` },
        }).then((response) => response.json()) as Array<Record<string, unknown>>;
        expect(listed.find((job) => job.id === created.id)?.result).not.toHaveProperty("output");
        expect(JSON.stringify(listed)).not.toContain(outputMarker);
        expect(credentials.get(opened.session.id)).toBeUndefined();
        expect(credentials.get(opened.session.id, targetRoot)).toBeUndefined();
        const session = await fetch(`${parsed.origin}/api/session`, {
          headers: { Authorization: `Bearer ${token}` },
        }).then((response) => response.json()) as Record<string, unknown>;
        expect(session).toMatchObject({ mode: "checkout", readOnly: true });
        expect(session).not.toHaveProperty("info");
      } finally {
        await server.close();
      }
    },
  );

  it("keeps a launcher usable when checkout completed but its new identity could not be attached", async () => {
    const root = await createRoot();
    const destination = path.join(root, "checked-out-copy");
    const fakeService = {
      validateCheckoutBase: async () => root,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string): WriteApprovalRequest => ({
        sessionId,
        previewId: "checkout-postflight-failure",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "checkout-postflight-failure",
        category: "operation",
        kind: "checkout",
        title: "Approve checkout",
        description: "Test",
        paths: [destination],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => undefined,
      executeOperation: async () => {
        throw new OperationPostflightError({
          kind: "checkout",
          paths: [destination],
          output: "checkout command output",
        }, new Error("Injected checkout identity postflight failure."));
      },
    } as unknown as SvnService;
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      new SessionCredentialStore(),
      new OperationJobManager(),
    );

    try {
      const opened = await server.openLauncher(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: "checkout-postflight-failure" }),
      });
      const created = await execute.json() as { id: string };
      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({
        state: "succeeded",
        result: {
          kind: "checkout",
          workbenchWarning: expect.stringContaining("Open that local folder explicitly"),
          attachmentUncertain: true,
        },
      });
      expect(await fetch(`${parsed.origin}/api/session`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((response) => response.json())).toMatchObject({
        mode: "checkout",
        readOnly: false,
      });
    } finally {
      await server.close();
    }
  });

  it("keeps completed-but-unverified checkout authoritative when cancellation reaches postflight", async () => {
    const root = await createRoot();
    const destination = path.join(root, "cancelled-postflight-copy");
    const fakeService = {
      validateCheckoutBase: async () => root,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string): WriteApprovalRequest => ({
        sessionId,
        previewId: "checkout-cancelled-postflight",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "checkout-cancelled-postflight",
        category: "operation",
        kind: "checkout",
        title: "Approve checkout",
        description: "Test",
        paths: [destination],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      operationCredentialRepositoryRoot: () => undefined,
      executeOperation: async (
        _sessionId: string,
        _previewId: string,
        execution: { signal?: AbortSignal },
      ) => {
        await new Promise<void>((resolve) => {
          execution.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new OperationPostflightError({
          kind: "checkout",
          paths: [destination],
          output: "checkout command output",
        }, new Error("Identity verification was interrupted after checkout completed."));
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      { approve: async () => undefined },
      new SessionCredentialStore(),
      new OperationJobManager(),
    );

    try {
      const opened = await server.openLauncher(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const execute = await fetch(`${parsed.origin}/api/operation/execute`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ previewId: "checkout-cancelled-postflight" }),
      });
      const created = await execute.json() as { id: string };
      await vi.waitFor(async () => {
        const current = await fetch(`${parsed.origin}/api/jobs/${created.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).then((response) => response.json()) as { state: string };
        expect(current.state).toBe("running");
      });
      const cancel = await fetch(`${parsed.origin}/api/jobs/${created.id}/cancel`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: "{}",
      });
      expect(cancel.status).toBe(200);

      expect(await waitForJob(parsed.origin, token, created.id)).toMatchObject({
        state: "succeeded",
        resultMayBePartial: false,
        result: {
          kind: "checkout",
          attachmentUncertain: true,
          workbenchWarning: expect.stringContaining("Open that local folder explicitly"),
        },
      });
    } finally {
      await server.close();
    }
  });
});

describe("credential-aware read routes", () => {
  it("passes a cancellable credential lease to log, revision, and revision diff", async () => {
    const root = await createRoot();
    const workingCopy = info(root);
    const calls: Array<{ route: string; signal: boolean; username?: string; password?: string }> = [];
    const revisionCalls: Array<{ route: "revision" | "revision-diff"; revision: number }> = [];
    const capture = (route: string, execution: unknown) => {
      const value = execution as {
        signal?: AbortSignal;
        credentials?: { username: string; password: Buffer };
      };
      calls.push({
        route,
        signal: value.signal instanceof AbortSignal,
        ...(value.credentials ? {
          username: value.credentials.username,
          password: Buffer.from(value.credentials.password).toString("utf8"),
        } : {}),
      });
    };
    let logFailure: "none" | "auth" | "scope" = "none";
    let logCalls = 0;
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      log: async (_scope: string, _limit: number, _start: number | undefined, execution: unknown) => {
        logCalls += 1;
        if (logFailure === "auth") throw new Error("svn: E170001: Authentication failed.");
        if (logFailure === "scope") {
          throw new Error("Session credentials are scoped to one repository; clear credentials or ignore Externals.");
        }
        capture("log", execution);
        return { entries: [] };
      },
      revision: async (_scope: string, revision: number, execution: unknown) => {
        revisionCalls.push({ route: "revision", revision });
        capture("revision", execution);
        return { revision, author: "tester", date: "", message: "", changedPaths: [], tree: [] };
      },
      revisionDiff: async (_scope: string, revision: number, execution: unknown) => {
        revisionCalls.push({ route: "revision-diff", revision });
        capture("revision-diff", execution);
        return { path: "r7", kind: "text", text: "", truncated: false };
      },
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const credentialAcquire = vi.spyOn(credentials, "acquire");
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      credentials,
    );
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const fakePassword = "fake-read-route-password";
      const credentialResponse = await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: writeHeaders(token, parsed.origin),
        body: JSON.stringify({ username: "test-user", password: fakePassword }),
      });
      expect(credentialResponse.status).toBe(200);

      const readHeaders = { Authorization: `Bearer ${token}` };
      expect((await fetch(`${parsed.origin}/api/log?limit=25`, { headers: readHeaders })).status).toBe(200);
      expect((await fetch(`${parsed.origin}/api/revision/7`, { headers: readHeaders })).status).toBe(200);
      expect((await fetch(`${parsed.origin}/api/revision-diff?revision=7`, { headers: readHeaders })).status).toBe(200);
      expect(logCalls).toBe(1);
      expect(calls).toEqual([
        { route: "log", signal: true, username: "test-user", password: fakePassword },
        { route: "revision", signal: true, username: "test-user", password: fakePassword },
        { route: "revision-diff", signal: true, username: "test-user", password: fakePassword },
      ]);
      expect(revisionCalls).toEqual([
        { route: "revision", revision: 7 },
        { route: "revision-diff", revision: 7 },
      ]);

      const maximumSafeRevision = String(Number.MAX_SAFE_INTEGER);
      expect((await fetch(`${parsed.origin}/api/revision/${maximumSafeRevision}`, { headers: readHeaders })).status)
        .toBe(200);
      expect((await fetch(
        `${parsed.origin}/api/revision-diff?revision=${maximumSafeRevision}`,
        { headers: readHeaders },
      )).status).toBe(200);
      expect(revisionCalls.slice(-2)).toEqual([
        { route: "revision", revision: Number.MAX_SAFE_INTEGER },
        { route: "revision-diff", revision: Number.MAX_SAFE_INTEGER },
      ]);

      const callsBeforeInvalidRevisions = calls.length;
      const credentialAcquiresBeforeInvalidRevisions = credentialAcquire.mock.calls.length;
      for (const route of [
        "/api/revision-diff",
        "/api/revision-diff?revision=",
        "/api/revision-diff?revision=0",
        "/api/revision-diff?revision=1e3",
        "/api/revision-diff?revision=1.0",
        "/api/revision-diff?revision=%207%20",
        "/api/revision-diff?revision=9007199254740993",
        "/api/revision/0",
        "/api/revision/9007199254740993",
      ]) {
        const invalid = await fetch(`${parsed.origin}${route}`, { headers: readHeaders });
        expect(invalid.status, route).toBe(400);
        expect(await invalid.json()).toMatchObject({ error: expect.stringMatching(/positive safe integer/i) });
      }
      expect(calls).toHaveLength(callsBeforeInvalidRevisions);
      expect(credentialAcquire).toHaveBeenCalledTimes(credentialAcquiresBeforeInvalidRevisions);

      const credentialAcquiresBeforeInvalidLogQueries = credentialAcquire.mock.calls.length;
      for (const query of [
        "limit=not-a-number",
        "limit=0",
        "startRevision=not-a-number",
        "startRevision=0",
        "startRevision=9007199254740993",
      ]) {
        const invalid = await fetch(`${parsed.origin}/api/log?${query}`, { headers: readHeaders });
        expect(invalid.status, query).toBe(400);
        expect(await invalid.json()).toMatchObject({ error: expect.stringMatching(/must be/i) });
      }
      expect(logCalls).toBe(1);
      expect(credentialAcquire).toHaveBeenCalledTimes(credentialAcquiresBeforeInvalidLogQueries);

      logFailure = "auth";
      const authFailure = await fetch(`${parsed.origin}/api/log`, { headers: readHeaders });
      expect(authFailure.status).toBe(401);
      expect(await authFailure.json()).toMatchObject({ code: "SVN_AUTH_REQUIRED" });

      logFailure = "scope";
      const scopeFailure = await fetch(`${parsed.origin}/api/log`, { headers: readHeaders });
      expect(scopeFailure.status).not.toBe(401);
      expect(await scopeFailure.json()).not.toHaveProperty("code", "SVN_AUTH_REQUIRED");
    } finally {
      await server.close();
    }
  });
});
