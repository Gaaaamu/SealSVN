import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCredentialStore } from "../../server/src/credentials.js";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { SvnExecutionOptions, SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo, WriteApprovalRequest } from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import type { WriteApprovalGate } from "../../server/src/write-approval.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function headers(token: string, origin?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(origin ? { "Content-Type": "application/json", Origin: origin } : {}),
  };
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-jobs-"));
  temporaryPaths.push(root);
  return root;
}

function workingCopyInfo(root: string): WorkingCopyInfo {
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "test-uuid",
    revision: 1,
  };
}

describe("HTTP credentials and operation jobs", () => {
  it("keeps short-lived credentials session-scoped, never echoes the password, and zeroes it on close", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const clearedSessions: string[] = [];
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: (sessionId: string) => clearedSessions.push(sessionId),
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      undefined,
      credentials,
      jobs,
    );
    let closed = false;
    try {
      const first = await server.open(root);
      const second = await server.open(root);
      const firstUrl = new URL(first.url);
      const firstToken = tokenFrom(first.url);
      const secondToken = tokenFrom(second.url);
      const fakePassword = "fake-test-password";
      const setResponse = await fetch(`${firstUrl.origin}/api/credentials`, {
        method: "POST",
        headers: headers(firstToken, firstUrl.origin),
        body: JSON.stringify({ username: "test-user", password: fakePassword }),
      });
      const responseText = await setResponse.text();

      expect(setResponse.status).toBe(200);
      expect(responseText).not.toContain(fakePassword);
      expect(JSON.parse(responseText)).toMatchObject({ configured: true, username: "test-user" });

      const secondSummary = await fetch(`${firstUrl.origin}/api/credentials`, { headers: headers(secondToken) });
      expect(await secondSummary.json()).toEqual({ configured: false });

      const storedPassword = credentials.get(first.session.id)!.password;
      expect(storedPassword.some((byte) => byte !== 0)).toBe(true);
      const clearResponse = await fetch(`${firstUrl.origin}/api/credentials/clear`, {
        method: "POST",
        headers: headers(firstToken, firstUrl.origin),
        body: "{}",
      });
      expect(await clearResponse.json()).toEqual({ configured: false });
      expect(storedPassword.every((byte) => byte === 0)).toBe(true);

      await fetch(`${firstUrl.origin}/api/credentials`, {
        method: "POST",
        headers: headers(firstToken, firstUrl.origin),
        body: JSON.stringify({ username: "test-user", password: "second-fake-password" }),
      });
      const replacementPassword = credentials.get(first.session.id)!.password;
      await server.close();
      closed = true;

      expect(replacementPassword.every((byte) => byte === 0)).toBe(true);
      expect(clearedSessions).toEqual(expect.arrayContaining([first.session.id, second.session.id]));
      expect(jobs.list(first.session.id)).toEqual([]);
    } finally {
      if (!closed) await server.close();
    }
  });

  it("revokes stored credentials immediately and waits for an active request credential copy to clear", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let releaseStatus!: () => void;
    const statusBarrier = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    let observedExecution: SvnExecutionOptions | undefined;
    const requestStarted = vi.fn();
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      repositoryStatus: async (
        _scope: string,
        _options: unknown,
        execution?: SvnExecutionOptions,
      ) => {
        observedExecution = execution;
        requestStarted();
        await statusBarrier;
        return { marker: "repository-status" };
      },
    } as unknown as SvnService;
    const credentials = new SessionCredentialStore();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      undefined,
      credentials,
    );
    let closeCompleted = false;
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      credentials.set(opened.session.id, "request-user", "request-fake-password");
      const storedPassword = credentials.get(opened.session.id)!.password;

      const request = fetch(`${parsed.origin}/api/repository-status`, {
        headers: headers(token),
      });
      await vi.waitFor(() => expect(requestStarted).toHaveBeenCalledOnce());
      const acquiredPassword = observedExecution?.credentials?.password;
      expect(acquiredPassword?.toString("utf8")).toBe("request-fake-password");

      let closeSettled = false;
      const closing = server.close().then(() => {
        closeSettled = true;
      });

      expect(storedPassword.every((byte) => byte === 0)).toBe(true);
      expect(acquiredPassword?.some((byte) => byte !== 0)).toBe(true);
      expect(closeSettled).toBe(false);

      releaseStatus();
      const response = await request;
      expect(await response.json()).toEqual({ marker: "repository-status" });
      await closing;
      closeCompleted = true;

      expect(closeSettled).toBe(true);
      expect(acquiredPassword?.every((byte) => byte === 0)).toBe(true);
    } finally {
      releaseStatus();
      if (!closeCompleted) await server.close();
    }
  });

  it("aborts active write jobs and waits for their credential copies to clear before close returns", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let releaseCommit!: (value: { revision: number }) => void;
    const commitBarrier = new Promise<{ revision: number }>((resolve) => {
      releaseCommit = resolve;
    });
    let observedExecution: SvnExecutionOptions | undefined;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "shutdown-digest",
        category: "commit",
        kind: "commit",
        title: "Approve commit",
        description: "Test shutdown approval",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      executeCommit: (
        _sessionId: string,
        _previewId: string,
        execution?: SvnExecutionOptions,
      ) => {
        observedExecution = execution;
        return commitBarrier;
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
    let closeCompleted = false;
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      credentials.set(opened.session.id, "job-user", "shutdown-fake-password");
      const storedPassword = credentials.get(opened.session.id)!.password;
      const executeResponse = await fetch(`${parsed.origin}/api/commit/execute`, {
        method: "POST",
        headers: headers(token, parsed.origin),
        body: JSON.stringify({ previewId: "shutdown-preview" }),
      });
      expect(executeResponse.status).toBe(202);
      await vi.waitFor(() => expect(observedExecution).toBeDefined());
      const acquiredPassword = observedExecution?.credentials?.password;

      let closeSettled = false;
      const closing = server.close().then(() => {
        closeSettled = true;
      });

      expect(storedPassword.every((byte) => byte === 0)).toBe(true);
      expect(observedExecution?.signal?.aborted).toBe(true);
      expect(acquiredPassword?.some((byte) => byte !== 0)).toBe(true);
      expect(closeSettled).toBe(false);

      releaseCommit({ revision: 2 });
      await closing;
      closeCompleted = true;

      expect(closeSettled).toBe(true);
      expect(acquiredPassword?.every((byte) => byte === 0)).toBe(true);
      expect(jobs.list(opened.session.id)).toEqual([]);
    } finally {
      releaseCommit({ revision: 2 });
      if (!closeCompleted) await server.close();
    }
  });

  it("shares concurrent close calls and can reopen only after shutdown has settled", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      undefined,
      undefined,
      jobs,
    );
    let closed = false;
    try {
      await server.open(root);
      const firstClose = server.close();
      expect(server.close()).toBe(firstClose);
      await firstClose;

      const reopened = await server.open(root);
      const parsed = new URL(reopened.url);
      const response = await fetch(`${parsed.origin}/api/session`, {
        headers: headers(tokenFrom(reopened.url)),
      });
      expect(response.status).toBe(200);

      await server.close();
      closed = true;
    } finally {
      if (!closed) await server.close();
    }
  });

  it("returns approved writes as 202 jobs and isolates job lookup and cancellation by session", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let completeCommit!: (value: { revision: number }) => void;
    let observedExecution: SvnExecutionOptions | undefined;
    const commitResult = new Promise<{ revision: number }>((resolve) => { completeCommit = resolve; });
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      writeApprovalRequest: (sessionId: string, previewId: string): WriteApprovalRequest => ({
        sessionId,
        previewId,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        operationDigest: "test-digest",
        category: "commit",
        kind: "commit",
        title: "Approve commit",
        description: "Test approval",
        paths: [root],
        details: [],
        warnings: [],
      }),
      discardWritePreview: () => undefined,
      executeCommit: (_sessionId: string, _previewId: string, execution?: SvnExecutionOptions) => {
        observedExecution = execution;
        execution?.onStdoutLine?.("Sending file.txt");
        execution?.onStdoutLine?.("Transmitting file.txt");
        return commitResult;
      },
    } as unknown as SvnService;
    const gate: WriteApprovalGate = { approve: async () => undefined };
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      new UiPreferenceStore(path.join(root, "state", "preferences.json")),
      gate,
      new SessionCredentialStore(),
      jobs,
    );
    try {
      const owner = await server.open(root);
      const stranger = await server.open(root);
      const parsed = new URL(owner.url);
      const ownerToken = tokenFrom(owner.url);
      const strangerToken = tokenFrom(stranger.url);
      await fetch(`${parsed.origin}/api/credentials`, {
        method: "POST",
        headers: headers(ownerToken, parsed.origin),
        body: JSON.stringify({ username: "job-user", password: "job-fake-password" }),
      });
      const executeResponse = await fetch(`${parsed.origin}/api/commit/execute`, {
        method: "POST",
        headers: headers(ownerToken, parsed.origin),
        body: JSON.stringify({ previewId: "commit-preview" }),
      });
      const created = await executeResponse.json() as { id: string; kind: string };

      expect(executeResponse.status).toBe(202);
      expect(created).toMatchObject({ kind: "commit" });
      await vi.waitFor(() => expect(observedExecution).toBeDefined());
      expect(observedExecution?.credentials?.username).toBe("job-user");
      expect(observedExecution?.credentials?.password.toString("utf8")).toBe("job-fake-password");

      const strangerLookup = await fetch(`${parsed.origin}/api/jobs/${created.id}`, { headers: headers(strangerToken) });
      expect(strangerLookup.status).toBe(404);
      const firstTranscript = await fetch(
        `${parsed.origin}/api/jobs/${created.id}/events?afterSequence=0&limit=1`,
        { headers: headers(ownerToken) },
      );
      expect(firstTranscript.status).toBe(200);
      const firstPage = await firstTranscript.json() as {
        events: Array<{ sequence: number; kind: string; text: string }>;
        nextAfterSequence: number;
        hasMore: boolean;
        truncated: boolean;
      };
      expect(firstPage).toMatchObject({
        events: [{ kind: "stdout", text: "Sending file.txt" }],
        hasMore: true,
        truncated: false,
      });
      const secondTranscript = await fetch(
        `${parsed.origin}/api/jobs/${created.id}/events?afterSequence=${firstPage.nextAfterSequence}&limit=1`,
        { headers: headers(ownerToken) },
      );
      expect(await secondTranscript.json()).toMatchObject({
        events: [{ kind: "stdout", text: "Transmitting file.txt" }],
        hasMore: false,
      });
      const strangerTranscript = await fetch(
        `${parsed.origin}/api/jobs/${created.id}/events`,
        { headers: headers(strangerToken) },
      );
      expect(strangerTranscript.status).toBe(404);
      const unknownTranscript = await fetch(
        `${parsed.origin}/api/jobs/not-a-job/events`,
        { headers: headers(ownerToken) },
      );
      expect(unknownTranscript.status).toBe(404);
      for (const query of [
        "afterSequence=-1",
        "afterSequence=1.5",
        "afterSequence=9007199254740992",
        "afterSequence=1&afterSequence=2",
        "limit=0",
        "limit=Infinity",
        "limit=1&unexpected=true",
      ]) {
        const invalidTranscript = await fetch(
          `${parsed.origin}/api/jobs/${created.id}/events?${query}`,
          { headers: headers(ownerToken) },
        );
        expect(invalidTranscript.status, query).toBe(400);
      }
      const strangerCancel = await fetch(`${parsed.origin}/api/jobs/${created.id}/cancel`, {
        method: "POST",
        headers: headers(strangerToken, parsed.origin),
        body: "{}",
      });
      expect(strangerCancel.status).toBe(404);

      const ownerCancel = await fetch(`${parsed.origin}/api/jobs/${created.id}/cancel`, {
        method: "POST",
        headers: headers(ownerToken, parsed.origin),
        body: "{}",
      });
      expect(ownerCancel.status).toBe(200);
      expect(await ownerCancel.json()).toMatchObject({ state: "cancelling" });
      expect(observedExecution?.signal?.aborted).toBe(true);

      completeCommit({ revision: 2 });
      await vi.waitFor(() => expect(jobs.get(owner.session.id, created.id).state).toBe("cancelled"));
      expect(observedExecution?.credentials?.password.every((byte) => byte === 0)).toBe(true);
      const ownerList = await fetch(`${parsed.origin}/api/jobs/active`, { headers: headers(ownerToken) });
      expect(await ownerList.json()).toEqual([expect.objectContaining({ id: created.id, state: "cancelled" })]);
    } finally {
      completeCommit({ revision: 2 });
      await server.close();
    }
  });

  it("validates and forwards repository-status options with a cancellable signal", async () => {
    const root = await createRoot();
    const info = workingCopyInfo(root);
    let observedOptions: unknown;
    let observedSignal: AbortSignal | undefined;
    let failAuthentication = false;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      repositoryStatus: async (_scope: string, options: unknown, execution?: SvnExecutionOptions) => {
        if (failAuthentication) throw new Error("SVN authentication failed; provide session credentials and retry.");
        observedOptions = options;
        observedSignal = execution?.signal;
        return { marker: "repository-status" };
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = tokenFrom(opened.url);
      const response = await fetch(`${parsed.origin}/api/repository-status?includeExternals=true`, {
        headers: headers(token),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ marker: "repository-status" });
      expect(observedOptions).toEqual({ includeExternals: true });
      expect(observedSignal).toBeInstanceOf(AbortSignal);

      const invalid = await fetch(`${parsed.origin}/api/repository-status?includeExternals=yes`, {
        headers: headers(token),
      });
      expect(invalid.status).toBe(400);

      failAuthentication = true;
      const authenticationFailure = await fetch(`${parsed.origin}/api/repository-status`, { headers: headers(token) });
      expect(authenticationFailure.status).toBe(401);
      expect(await authenticationFailure.json()).toMatchObject({ code: "SVN_AUTH_REQUIRED" });

      const invalidSession = await fetch(`${parsed.origin}/api/session`, { headers: headers("not-a-session") });
      expect(invalidSession.status).toBe(401);
      expect(await invalidSession.json()).toMatchObject({ code: "SESSION_AUTH_INVALID" });
    } finally {
      await server.close();
    }
  });
});
