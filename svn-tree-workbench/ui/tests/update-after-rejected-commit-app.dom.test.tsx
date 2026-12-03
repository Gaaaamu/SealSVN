import { screen, waitFor, within } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { writeSessionToken } from "../src/api";
import { App } from "../src/App";
import { ACTIVE_JOB_STORAGE_KEY } from "../src/lib/active-job-presentation";
import type { OperationJobSnapshot, StatusSnapshot } from "../src/types";
import { createDeferred, renderWorkbench, type Deferred } from "./render-workbench";

const JOB_ID = "8a6f3c1e-2b4d-4f6a-9c8e-1d2b3c4d5e6f";

const snapshot: StatusSnapshot = {
  info: {
    scopePath: "D:\\fixture",
    workingCopyRoot: "D:\\fixture",
    repositoryRoot: "https://example.test/svn/repo",
    repositoryUrl: "https://example.test/svn/repo/trunk",
    repositoryUuid: "11111111-1111-4111-8111-111111111111",
    revision: 1,
  },
  generatedAt: "2026-11-13T00:00:00.000Z",
  hash: "status-hash-1",
  items: [],
  tree: [],
};

const rejectedCommit: OperationJobSnapshot = {
  id: JOB_ID,
  kind: "commit",
  state: "failed",
  createdAt: "2026-11-13T00:00:00.000Z",
  finishedAt: "2026-11-13T00:00:01.000Z",
  cancellable: false,
  progress: { phase: "failed", message: "Commit failed", processedItems: 0 },
  recentEvents: [],
  resourceKey: "D:\\fixture",
  errorCode: "SVN_OUT_OF_DATE",
  error: "svn: E155011: File 'D:\\fixture\\a.txt' is out of date",
  resultMayBePartial: false,
  remoteOutcomeNeedsVerification: false,
};

const updatePreview = {
  previewId: "update-preview",
  kind: "update",
  expiresAt: "2026-11-13T01:00:00.000Z",
  title: "Confirm SVN Update",
  description: "",
  paths: ["."],
  details: [],
  warnings: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function network(previews: Deferred<Response>[]) {
  const previewRequests: unknown[] = [];
  const executeRequests: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(typeof input === "string" ? input : input.toString(), window.location.origin).pathname;
    if (pathname === "/api/operation/preview") {
      previewRequests.push(JSON.parse(String(init?.body ?? "{}")));
      return previews[previewRequests.length - 1]!.promise;
    }
    if (pathname === "/api/operation/execute") {
      executeRequests.push(JSON.parse(String(init?.body ?? "{}")));
      return json({ error: "not expected" }, 500);
    }
    if (pathname === `/api/jobs/${JOB_ID}`) return json(rejectedCommit);
    if (pathname === `/api/jobs/${JOB_ID}/events`) return json({
      events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false, truncated: false,
      droppedEventCount: 0, droppedThroughSequence: 0, oldestAvailableSequence: null, latestAvailableSequence: null,
    });
    if (pathname === "/api/refresh-overview") return json({
      local: { state: "complete", snapshot },
      repository: { state: "complete", snapshot: { info: snapshot.info, generatedAt: snapshot.generatedAt, includeExternals: false, hasRemoteChanges: false, groups: [] }, issues: [] },
      conflicts: { state: "complete", generatedAt: snapshot.generatedAt, conflicts: [], issues: [] },
    });
    if (pathname === "/api/session") return json({
      sessionId: "update-shortcut-session",
      workingCopyId: "update-shortcut-working-copy",
      mode: "working-copy",
      basePath: "D:\\fixture",
      readOnly: false,
      info: snapshot.info,
      createdAt: "2026-11-13T00:00:00.000Z",
    });
    if (pathname === "/api/svn-environment") return json({ status: "ready", checkedAt: "2026-11-13T00:00:00.000Z", svnExecutable: "C:\\Tools\\svn.exe", svnVersion: "1.15.0", clients: [], packageManagers: [] });
    if (pathname === "/api/preferences") return json({});
    if (pathname === "/api/credentials") return json({ configured: false });
    if (pathname === "/api/jobs/active") return json([]);
    if (pathname === "/api/working-copies") return json({ entries: [] });
    if (pathname === "/api/automation") return json({ profiles: [] });
    if (pathname === "/api/status") return json(snapshot);
    if (pathname === "/api/commit-list") return json({ revision: 0, paths: [], message: "" });
    if (pathname === "/api/commit-list/message-buffers") return json([]);
    if (pathname === "/api/log") return json({ entries: [] });
    if (pathname === "/api/file-icons") return json({ icons: {} });
    if (pathname === "/api/conflicts") return json({ generatedAt: snapshot.generatedAt, state: "complete", conflicts: [], issues: [] });
    throw new Error(`Unexpected application request: ${pathname}`);
  });
  return { fetchMock, previewRequests, executeRequests };
}

async function openRejectedCommit(previews: Deferred<Response>[]) {
  const user = userEvent.setup();
  writeSessionToken("update-shortcut-token");
  window.sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, JOB_ID);
  const requests = network(previews);
  renderWorkbench(() => <App />, { api: {}, session: {}, network: requests.fetchMock });
  const update = await screen.findByTestId("operation-update-after-out-of-date");
  return { user, update, ...requests };
}

describe("Update after an out-of-date commit, in the application", () => {
  it("shows a cancellable pending state and ignores a preview that arrives after cancel", async () => {
    const first = createDeferred<Response>();
    const { user, update, previewRequests, executeRequests } = await openRejectedCommit([first]);

    await user.click(update);
    const pending = await screen.findByTestId("operation-preview-pending");
    expect(pending.textContent).toContain("正在准备预览…");
    expect(previewRequests).toEqual([{ kind: "update", paths: [], revision: "HEAD", depth: "working", includeExternals: true }]);

    await user.click(within(pending).getByRole("button", { name: "取消" }));
    expect(screen.queryByTestId("operation-preview-pending")).toBeNull();

    first.resolve(json(updatePreview));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector(".operation-confirm")).toBeNull();
    expect(executeRequests).toEqual([]);

    // The write intent was released: the menu can start a new Update form.
    await user.click(screen.getByRole("button", { name: "工作副本" }));
    await user.click(await screen.findByRole("menuitem", { name: "带选项更新…" }));
    expect(await screen.findByRole("button", { name: "下一步" })).toBeTruthy();
  });

  it("opens the confirmation once the preview arrives, and falls back to the form on failure", async () => {
    const failed = createDeferred<Response>();
    const retried = createDeferred<Response>();
    const { user, update, previewRequests, executeRequests } = await openRejectedCommit([failed, retried]);

    await user.click(update);
    await screen.findByTestId("operation-preview-pending");
    failed.resolve(json({ error: "Repository unreachable" }, 409));

    await waitFor(() => expect(screen.queryByTestId("operation-preview-pending")).toBeNull());
    const form = screen.getByRole("dialog", { name: "更新工作副本" });
    expect(form.classList.contains("operation-form")).toBe(true);
    expect((await within(form).findByRole("alert")).textContent).toContain("Repository unreachable");

    await user.click(within(form).getByRole("button", { name: "下一步" }));
    retried.resolve(json(updatePreview));
    await waitFor(() => expect(document.querySelector(".operation-confirm")).toBeTruthy());
    expect(previewRequests).toHaveLength(2);
    expect(executeRequests).toEqual([]);
  });
});
