import { act, fireEvent, screen, waitFor, within } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { useState } from "preact/hooks";
import { useDialogKeyboard } from "../src/lib/use-dialog-keyboard";
import { useRepositoryLocks } from "../src/hooks/useRepositoryLocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNoticeCoordinator } from "../src/hooks/useNoticeCoordinator";
import { useWorkingCopyRefreshCoordinator } from "../src/hooks/useWorkingCopyRefreshCoordinator";
import { IncomingChangesView } from "../src/components/IncomingChangesView";
import { WorkbenchOverlays } from "../src/components/WorkbenchOverlays";
import { presentJobFeedback } from "../src/lib/operation-feedback";
import { incomingFeedback } from "../src/lib/incoming-feedback";
import type { ApiClient } from "../src/api";
import type { OperationJobSnapshot, RefreshOverview, RepositoryStatusSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

const info = { scopePath: "C:\\fixture", workingCopyRoot: "C:\\fixture", repositoryRoot: "file:///C:/repo", repositoryUrl: "file:///C:/repo/trunk", repositoryUuid: "fixture", revision: 1 };
const snapshot: RepositoryStatusSnapshot = { info, generatedAt: "2026-09-16T00:00:00Z", includeExternals: false, hasRemoteChanges: false, groups: [] };
const complete: RefreshOverview = {
  local: { state: "complete", snapshot: { info, generatedAt: snapshot.generatedAt, hash: "1", items: [], tree: [] } },
  conflicts: { generatedAt: snapshot.generatedAt, state: "complete", conflicts: [], issues: [] },
  repository: { state: "complete", snapshot, issues: [] },
};
const noop = () => undefined;
function IncomingProbe({ api }: { api: ApiClient }) {
  const state = useWorkingCopyRefreshCoordinator({ api, scopePath: info.scopePath, includeExternals: false, onStatusSnapshot: noop, onNotice: noop });
  return <IncomingChangesView api={api} snapshot={state.repositorySnapshot} checkState={state.repositoryCheckState} checking={state.refreshing} stale={state.repositoryStale} readOnly includeExternals={false} onIncludeExternalsChange={noop} onCheck={() => void state.refreshStatus()} onCancelCheck={noop} onUpdate={noop} />;
}

describe("task feedback truth and lifetime", () => {
  afterEach(() => vi.useRealTimers());
  it.each(["remote-failure", "request-failure", "partial"])("does not present cached zero rows as success after %s", async (failure) => {
    const refreshOverview = vi.fn().mockResolvedValueOnce(complete);
    if (failure === "request-failure") refreshOverview.mockRejectedValueOnce(new Error("offline"));
    else refreshOverview.mockResolvedValueOnce({ ...complete, repository: { state: failure === "partial" ? "partial" : "failed", ...(failure === "partial" ? { snapshot } : {}), issues: [{ component: "repository", ownerKind: "working-copy", ownerPath: ".", stage: "status", message: "offline" }] } });
    const api = { refreshOverview, fileIcons: vi.fn().mockResolvedValue({ icons: {} }) } as unknown as ApiClient;
    renderWorkbench(() => <IncomingProbe api={api} />, { api, session: {} });
    fireEvent.click(screen.getByRole("button", { name: "检查仓库" }));
    await screen.findByTestId("incoming-up-to-date-empty");
    fireEvent.click(screen.getByRole("button", { name: "检查仓库" }));
    await screen.findByTestId("incoming-unconfirmed-empty");
    expect(screen.queryByTestId("incoming-up-to-date-empty")).toBeNull();
    expect(screen.getByTestId("incoming-check-summary").textContent).toMatch(/未能确认|未完成/u);
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    // The explanation lives in the task and has no toast timer.
    expect(document.querySelector(".toast")).toBeNull();
  });

  it("does not confirm stale, cancelled, or differently scoped checks", () => {
    expect(incomingFeedback(snapshot, { state: "complete" }, false, false, false).confirmed).toBe(true);
    expect(incomingFeedback(snapshot, { state: "complete" }, false, true, false).confirmed).toBe(false);
    expect(incomingFeedback(snapshot, { state: "complete" }, false, false, true).confirmed).toBe(false);
    expect(incomingFeedback(snapshot, { state: "cancelled" }, false, false, false).confirmed).toBe(false);
  });

  it("retains known lock owners when Local Changes remounts after a partial repository check", async () => {
    const locked = { ...snapshot, groups: [{ kind: "working-copy" as const, path: ".", scopePath: info.scopePath, target: info,
      items: [{ path: "asset.txt", absolutePath: "C:/fixture/asset.txt", name: "asset.txt", itemStatus: "modified", propertyStatus: "none", isVersioned: true, isDirectory: false, treeConflicted: false, repositoryItemStatus: "none", repositoryPropertyStatus: "none", outOfDate: false, repositoryLock: { owner: "qa_lock_owner", comment: "", created: "" } }] }] };
    const api = { refreshOverview: vi.fn().mockResolvedValueOnce({ ...complete, repository: { state: "complete", snapshot: locked, issues: [] } })
      .mockResolvedValueOnce({ ...complete, repository: { state: "partial", snapshot, issues: [] } }) } as unknown as ApiClient;
    let refresh!: ReturnType<typeof useWorkingCopyRefreshCoordinator>;
    let show!: (visible: boolean) => void;
    function Rows() {
      const locks = useRepositoryLocks(info, { snapshot: refresh.repositorySnapshot, previousComplete: refresh.lastCompleteRepositorySnapshot, stale: refresh.repositoryStale, checkState: refresh.repositoryCheckState });
      return <output>{locks?.get("asset.txt")?.lock?.owner}{locks?.get("asset.txt")?.stale ? " unverified" : ""}</output>;
    }
    function Probe() {
      refresh = useWorkingCopyRefreshCoordinator({ api, scopePath: info.scopePath, includeExternals: false, onStatusSnapshot: noop, onNotice: noop });
      const [visible, setVisible] = useState(true); show = setVisible;
      return visible ? <Rows /> : null;
    }
    renderWorkbench(() => <Probe />, { api, session: {} });
    await act(async () => { await refresh.refreshStatus(); });
    expect(screen.getByText("qa_lock_owner")).toBeTruthy();
    act(() => show(false));
    await act(async () => { await refresh.refreshStatus(); });
    act(() => show(true));
    expect(screen.getByText("qa_lock_owner unverified")).toBeTruthy();
  });

  it("keeps independent errors reachable and prevents a success from replacing the only error", async () => {
    let notices!: ReturnType<typeof useNoticeCoordinator>;
    function Probe() { notices = useNoticeCoordinator(); return <div role="status">{notices.notice?.message}</div>; }
    renderWorkbench(() => <Probe />, { api: {}, session: {} });
    vi.useFakeTimers();
    act(() => { notices.showNotice("first error", "error"); notices.showNotice("second error", "error"); notices.showNotice("saved", "success"); });
    act(() => vi.advanceTimersByTime(6_000));
    expect(screen.getByRole("status").textContent).toBe("first error");
    act(() => notices.dismissNotice());
    expect(screen.getByRole("status").textContent).toBe("second error");
    act(() => notices.dismissNotice());
    act(() => notices.showNotice("neutral update", "info"));
    expect(screen.getByRole("status").textContent).toBe("neutral update");
    act(() => vi.advanceTimersByTime(5_000));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("ranks uncertain remote results above partial writes, conflicts and failure", () => {
    const job = { state: "failed", remoteOutcomeNeedsVerification: true, resultMayBePartial: true } as OperationJobSnapshot;
    expect(presentJobFeedback(job, "partial", 3)).toMatchObject({ key: "operationProgress.remoteOutcomeUnknown", inspect: true });
    expect(presentJobFeedback({ ...job, remoteOutcomeNeedsVerification: false }, "complete", 3).key).toBe("operationProgress.partialWorkingCopy");
    expect(presentJobFeedback({ ...job, remoteOutcomeNeedsVerification: false, resultMayBePartial: false }, "complete", 3).key).toBe("feedback.conflictsPending");
  });

  it("says conflicts still remain only after some reported ones were resolved", () => {
    const job = { state: "succeeded", remoteOutcomeNeedsVerification: false, resultMayBePartial: false } as OperationJobSnapshot;
    expect(presentJobFeedback(job, "complete", 2, 2).key).toBe("feedback.conflictsPending");
    expect(presentJobFeedback(job, "complete", 3, 2).key).toBe("feedback.conflictsPending");
    expect(presentJobFeedback(job, "complete", 1, 2).key).toBe("feedback.conflictsRemain");
  });

  it("deduplicates scoped issues, shows the pending count and resolves only matching errors", () => {
    let notices!: ReturnType<typeof useNoticeCoordinator>;
    function Probe() {
      notices = useNoticeCoordinator();
      return <WorkbenchOverlays credentials={{ open: false, onCancel: noop, onSubmit: async () => undefined }} discard={{ request: undefined, onKeepEditing: noop, onDiscard: noop }} notice={notices.notice} onDismissNotice={notices.dismissNotice} />;
    }
    renderWorkbench(() => <Probe />, { api: {}, session: {} });
    const first = { reason: "conflict-scan", scope: "first-wc" };
    const second = { reason: "conflict-scan", scope: "second-wc" };
    const unknown = { reason: "remote-outcome", scope: "commit-job-1" };
    act(() => {
      notices.showNotice("Scan unavailable", "error", first);
      notices.showNotice("Scan unavailable", "error", second);
      notices.showNotice("Scan still unavailable", "error", second);
      notices.showNotice("Commit outcome unknown", "error", unknown);
      notices.showNotice("Saved", "success");
    });
    expect(screen.getByRole("button", { name: "查看另外 2 条错误" })).toBeTruthy();
    act(() => notices.resolveNotice({ reason: "status-refresh", scope: "first-wc" }));
    expect(screen.getByText("Scan unavailable")).toBeTruthy();
    act(() => notices.resolveNotice(second));
    expect(screen.getByRole("button", { name: "查看另外 1 条错误" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看另外 1 条错误" }));
    expect(screen.getByText("Commit outcome unknown")).toBeTruthy();
    expect(screen.getByText("Scan unavailable")).toBeTruthy();
    act(() => { notices.resolveNotice(first); notices.showNotice("Refresh complete", "success"); });
    expect(screen.getByText("Commit outcome unknown")).toBeTruthy();
    vi.useFakeTimers();
    act(() => {
      notices.resolveNotice(unknown);
      notices.showNotice("Scanning", "info", first);
      notices.showNotice("Scan failed again", "error", first);
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.getByText("Scan failed again")).toBeTruthy();
  });

  it("keeps feedback above nested dialogs, keyboard reachable, and dismisses only the selected error", async () => {
    const user = userEvent.setup();
    let notices!: ReturnType<typeof useNoticeCoordinator>;
    function Dialog({ name, children }: { name: string; children?: preact.ComponentChildren }) {
      const ref = useDialogKeyboard(noop);
      return <section ref={ref} role="dialog" aria-modal="true" aria-label={name} tabIndex={-1}><button>{name} action</button>{children}</section>;
    }
    function Probe() {
      notices = useNoticeCoordinator();
      const [nested, setNested] = useState(false);
      return <><Dialog name="task"><button onClick={() => setNested(true)}>credentials</button></Dialog>
        {nested ? <Dialog name="credentials"><button onClick={() => setNested(false)}>back</button></Dialog> : null}
        <WorkbenchOverlays credentials={{ open: false, onCancel: noop, onSubmit: async () => undefined }} discard={{ request: undefined, onKeepEditing: noop, onDiscard: noop }} notice={notices.notice} onDismissNotice={notices.dismissNotice} /></>;
    }
    renderWorkbench(() => <Probe />, { api: {}, session: {} });
    const task = screen.getByRole("dialog", { name: "task" });
    await waitFor(() => expect(document.activeElement?.textContent).toBe("task action"));
    act(() => { notices.showNotice("first", "error"); notices.showNotice("second", "error"); });
    expect(within(task).getByRole("alert").textContent).toContain("first");
    expect(document.activeElement?.textContent).toBe("task action");
    await user.click(screen.getByRole("button", { name: "credentials" }));
    const nested = screen.getByRole("dialog", { name: "credentials" });
    await within(nested).findByRole("alert");
    expect(within(task).queryByRole("alert")).toBeNull();
    await user.click(within(nested).getByRole("button", { name: "查看另外 1 条错误" }));
    await user.tab();
    expect(document.activeElement?.textContent).toBe("credentials action");
    await user.tab({ shift: true });
    expect(document.activeElement?.textContent).toBe("收起错误");
    await user.click(within(nested).getAllByRole("button", { name: "关闭通知" })[1]!);
    expect(within(nested).queryByText("second")).toBeNull();
    expect(within(nested).getByText("first")).toBeTruthy();
    await user.click(within(nested).getByRole("button", { name: "back" }));
    await within(task).findByRole("alert");
  });

  it("clears a failed scan only after a complete matching scan, leaving an unknown commit intact", async () => {
    let notices!: ReturnType<typeof useNoticeCoordinator>;
    let refresh!: ReturnType<typeof useWorkingCopyRefreshCoordinator>;
    const conflicts = vi.fn().mockRejectedValueOnce(new Error("Scan offline"))
      .mockResolvedValueOnce({ ...complete.conflicts, state: "partial" })
      .mockResolvedValueOnce(complete.conflicts);
    const api = { conflicts, refreshOverview: vi.fn().mockResolvedValue(complete) } as unknown as ApiClient;
    function Probe() {
      notices = useNoticeCoordinator();
      refresh = useWorkingCopyRefreshCoordinator({ api, scopePath: info.scopePath, includeExternals: false, onStatusSnapshot: noop, onNotice: notices.showNotice, onResolveNotice: notices.resolveNotice });
      return <div role="status">{notices.notice?.message}</div>;
    }
    renderWorkbench(() => <Probe />, { api, session: {} });
    await act(async () => { await refresh.refreshConflictInventory(); });
    expect(screen.getByRole("status").textContent).toBe("Scan offline");
    act(() => notices.showNotice("Commit outcome unknown", "error", { reason: "remote-outcome", scope: "job-1" }));
    await act(async () => { await refresh.refreshConflictInventory(); });
    expect(refresh.conflictScanFailed).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Scan offline");
    await act(async () => { await refresh.refreshConflictInventory(); });
    expect(refresh.conflictScanFailed).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("Commit outcome unknown");
    await act(async () => { await refresh.refreshStatus(); });
    expect(screen.getByRole("status").textContent).toBe("Commit outcome unknown");
  });
});
