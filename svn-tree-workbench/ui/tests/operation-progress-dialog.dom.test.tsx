import { fireEvent, screen, waitFor, within } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { useState } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import { OperationProgressDialog, type OperationProgressDialogProps } from "../src/components/OperationProgressDialog";
import type { OperationOutputRow } from "../src/lib/operation-output";
import { overlayPostflightConflicts, parseOperationOutputEvents } from "../src/lib/operation-output";
import type { ConflictDocument, ConflictTarget, OperationJobSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

const job: OperationJobSnapshot = {
  id: "update-ui-dom",
  kind: "update",
  state: "succeeded",
  createdAt: "2026-07-28T00:00:00.000Z",
  finishedAt: "2026-07-28T00:00:01.000Z",
  cancellable: false,
  progress: { phase: "complete", message: "Updated", processedItems: 1 },
  recentEvents: [],
  resultMayBePartial: false,
  remoteOutcomeNeedsVerification: false,
};

const conflict: ConflictTarget = {
  path: "src/conflicted.txt",
  itemStatus: "conflicted",
  propertyStatus: "none",
  treeConflicted: false,
  owner: {
    kind: "working-copy",
    path: "C:\\fixture",
    scopePath: "C:\\fixture",
    workingCopyRoot: "C:\\fixture",
  },
};

const row: OperationOutputRow = {
  id: "postflight-conflict-src-conflicted.txt",
  sequence: null,
  at: null,
  stream: "postflight",
  kind: "path",
  action: "Conflicted",
  path: conflict.path,
  raw: conflict.path,
  actionCode: "C",
  columns: { content: "C", properties: null, lockBroken: false, treeConflict: false, copiedWithHistory: false },
  revision: null,
  conflictCount: null,
  conflict: true,
  postflightConflict: true,
  synthetic: true,
  binary: false,
  tone: "conflict",
};

function outputRow(index: number): OperationOutputRow {
  return {
    ...row,
    id: `output-${index}`,
    sequence: index + 1,
    stream: "stdout",
    action: "Updated",
    path: `src/file-${index}.txt`,
    raw: `U src/file-${index}.txt`,
    actionCode: "U",
    columns: { content: "U", properties: null, lockBroken: false, treeConflict: false, copiedWithHistory: false },
    conflict: false,
    postflightConflict: false,
    synthetic: false,
    tone: "default",
  };
}

function progressDialog(
  rows: readonly OperationOutputRow[],
  currentJob: OperationJobSnapshot = job,
  overrides: Partial<OperationProgressDialogProps> = {},
) {
  return <OperationProgressDialog
    job={currentJob}
    inlinePostflightPending={false}
    rows={rows}
    conflicts={[]}
    resultState={["succeeded", "failed", "cancelled"].includes(currentJob.state) ? "complete" : "running"}
    readOnly={false}
    onUpdate={vi.fn()}
    onHide={vi.fn()}
    onCancel={vi.fn().mockResolvedValue(currentJob)}
    onFocusConflictPath={vi.fn()}
    onLoadConflict={vi.fn()}
    onPreviewResolve={vi.fn()}
    onExecuteResolve={vi.fn()}
    onReleaseResolvePreview={vi.fn()}
    onOpenConflictEditor={vi.fn()}
    {...overrides}
  />;
}

function configureScrollableViewport(element: HTMLElement, scrollHeight: () => number): void {
  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: () => 56 },
    scrollHeight: { configurable: true, get: scrollHeight },
    scrollTop: { configurable: true, writable: true, value: 0 },
  });
}

it("reveals an ordinary updated path without entering conflict inspection", async () => {
  const onRevealPath = vi.fn(), onLoadConflict = vi.fn(), onFocusConflictPath = vi.fn();
  renderWorkbench(() => progressDialog([outputRow(0)], job, { readOnly: true, onRevealPath, onLoadConflict, onFocusConflictPath }), { api: {}, session: {} });
  fireEvent.contextMenu(screen.getByText("file-0.txt"), { clientX: 100, clientY: 100 });
  // A scroll queued while bringing the invoking row into view must not dismiss its menu.
  fireEvent.scroll(screen.getByRole("grid"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "在文件资源管理器中定位" }));
  expect(onRevealPath).toHaveBeenCalledWith("src/file-0.txt");
  expect(onLoadConflict).not.toHaveBeenCalled();
  expect(onFocusConflictPath).not.toHaveBeenCalled();
});

function ProgressViewportProbe({ automation = false }: { automation?: boolean }) {
  const [rowCount, setRowCount] = useState(1);
  const currentJob: OperationJobSnapshot = automation ? {
    ...job,
    id: "automation-ui-dom",
    kind: "automation-script",
    state: "running",
    finishedAt: undefined,
    cancellable: true,
    progress: { phase: "running", message: "Running", processedItems: rowCount },
  } : job;
  return (
    <>
      <button type="button" onClick={() => setRowCount((count) => count + 1)}>Append output</button>
      {progressDialog(Array.from({ length: rowCount }, (_, index) => outputRow(index)), currentJob)}
    </>
  );
}

const conflictDocument: ConflictDocument = {
  path: conflict.path,
  token: "conflict-token",
  aspects: ["text"],
  classification: "text",
  editable: true,
  artifacts: [],
  markerHunks: [{
    start: 1,
    end: 5,
    mine: "mine",
    incoming: "incoming",
    labels: { mine: "mine", incoming: "incoming" },
  }],
  treeConflicts: [],
  propertyConflicts: [],
};

describe("OperationProgressDialog quick resolve runtime focus", () => {
  it("moves Tab out of Quick Resolve to the next dialog control", async () => {
    const user = userEvent.setup();
    renderWorkbench(() => <OperationProgressDialog
      job={job}
      inlinePostflightPending={false}
      rows={[row]}
      conflicts={[conflict]}
      resultState="complete"
      focusConflictPath={conflict.path}
      readOnly={false}
      onUpdate={vi.fn()}
      onHide={vi.fn()}
      onCancel={vi.fn().mockResolvedValue(job)}
      onFocusConflictPath={vi.fn()}
      onLoadConflict={vi.fn().mockResolvedValue(conflictDocument)}
      onPreviewResolve={vi.fn()}
      onExecuteResolve={vi.fn()}
      onReleaseResolvePreview={vi.fn()}
      onOpenConflictEditor={vi.fn()}
    />, { api: {}, session: {} });

    const grid = screen.getByTestId("operation-result-grid");
    grid.focus();
    await user.keyboard("{Shift>}{F10}{/Shift}");
    const menu = await screen.findByTestId("operation-quick-resolve-menu");
    const firstResolution = screen.getByTestId("quick-resolve-mine-conflict");
    await waitFor(() => expect(firstResolution.disabled).toBe(false));
    firstResolution.focus();
    expect(document.activeElement).toBe(firstResolution);

    await user.keyboard("{Tab}");

    expect(menu.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByTestId("operation-details"));
  });
});

describe("OperationProgressDialog quick resolve with remaining markers", () => {
  it("warns before marking a file resolved while conflict markers remain", async () => {
    const onExecuteResolve = vi.fn();
    const onPreviewResolve = vi.fn().mockResolvedValue({
      previewId: "resolve-working",
      kind: "resolve",
      expiresAt: "2026-07-28T00:10:00.000Z",
      title: "Resolve",
      description: "",
      paths: [conflict.path],
      details: [],
      warnings: [],
    });
    renderWorkbench(() => progressDialog([row], job, {
      conflicts: [conflict],
      focusConflictPath: conflict.path,
      onLoadConflict: vi.fn().mockResolvedValue(conflictDocument),
      onPreviewResolve,
      onExecuteResolve,
    }), { api: {}, session: {} });

    fireEvent.contextMenu(screen.getByText("conflicted.txt"), { clientX: 100, clientY: 100 });
    const keepCurrent = await screen.findByTestId("quick-resolve-working");
    await waitFor(() => expect((keepCurrent as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId("quick-resolve-mine-conflict").textContent).toBe("冲突块用我的版本");
    fireEvent.click(keepCurrent);

    const warning = await screen.findByTestId("quick-resolve-markers-warning");
    expect(warning.textContent).toContain("1 处冲突标记");
    const apply = await screen.findByRole("button", { name: "仍标记为已解决" });
    expect(screen.queryByRole("button", { name: "应用" })).toBeNull();
    fireEvent.click(apply);
    expect(onExecuteResolve).toHaveBeenCalledWith("resolve-working", conflict.path);
  });

  it("offers the Conflict Editor as the safe way out of the marker warning", async () => {
    const onOpenConflictEditor = vi.fn();
    const onReleaseResolvePreview = vi.fn();
    const onExecuteResolve = vi.fn();
    renderWorkbench(() => progressDialog([row], job, {
      conflicts: [conflict],
      focusConflictPath: conflict.path,
      onLoadConflict: vi.fn().mockResolvedValue(conflictDocument),
      onPreviewResolve: vi.fn().mockResolvedValue({
        previewId: "resolve-working", kind: "resolve", expiresAt: "2026-07-28T00:10:00.000Z", title: "Resolve", description: "", paths: [conflict.path], details: [], warnings: [],
      }),
      onExecuteResolve,
      onReleaseResolvePreview,
      onOpenConflictEditor,
    }), { api: {}, session: {} });

    fireEvent.contextMenu(screen.getByText("conflicted.txt"), { clientX: 100, clientY: 100 });
    const keepCurrent = await screen.findByTestId("quick-resolve-working");
    await waitFor(() => expect((keepCurrent as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(keepCurrent);
    fireEvent.click(await screen.findByRole("button", { name: "在冲突编辑器中打开" }));

    expect(onOpenConflictEditor).toHaveBeenCalledWith(conflict.path);
    expect(onReleaseResolvePreview).toHaveBeenCalledWith("resolve-working");
    expect(onExecuteResolve).not.toHaveBeenCalled();
    expect(screen.queryByTestId("quick-resolve-markers-warning")).toBeNull();
  });

  it("pairs the quick choices as left for mine and right for theirs", async () => {
    renderWorkbench(() => progressDialog([row], job, {
      conflicts: [conflict],
      focusConflictPath: conflict.path,
      onLoadConflict: vi.fn().mockResolvedValue(conflictDocument),
    }), { api: {}, session: {} });
    fireEvent.contextMenu(screen.getByText("conflicted.txt"), { clientX: 100, clientY: 100 });
    const mine = await screen.findByTestId("quick-resolve-mine-conflict");
    expect(mine.querySelector(".codicon-arrow-left")).toBeTruthy();
    expect(screen.getByTestId("quick-resolve-theirs-conflict").querySelector(".codicon-arrow-right")).toBeTruthy();
  });
});

describe("OperationProgressDialog Update result wording", () => {
  const updateRows = parseOperationOutputEvents([
    "Updating '.':",
    "C    src/conflicted.txt",
    "C    src/other.txt",
    "Updated to revision 3.",
    "Summary of conflicts:",
    "  Text conflicts: 2",
  ].map((text, index) => ({ sequence: index + 1, at: "", kind: "stdout" as const, text })));
  const second: ConflictTarget = { ...conflict, path: "src/other.txt" };

  it("names the scope, folds the conflict summary and says 'still' only after a resolution", () => {
    const view = renderWorkbench(() => progressDialog(updateRows, job, { conflicts: [conflict, second] }), { api: {}, session: {} });
    const grid = screen.getByRole("grid");
    expect(within(grid).getByText("工作副本根目录")).toBeTruthy();
    expect(within(grid).queryByText(".")).toBeNull();
    expect(within(grid).getByText("冲突汇总：文本冲突 2")).toBeTruthy();
    expect(within(grid).queryByText("2")).toBeNull();
    expect(screen.getByRole("heading").textContent).toBe("有 2 个冲突待处理");

    view.rerender(<>{progressDialog(updateRows, job, { conflicts: [second] })}</>);
    expect(screen.getByRole("heading").textContent).toBe("仍有 1 个冲突待处理");
  });

  it("crosses out a conflict and its summary once it is resolved, and adds a resolved row", () => {
    const rows = overlayPostflightConflicts(parseOperationOutputEvents([
      { sequence: 1, at: "2026-07-28T00:00:01.000Z", kind: "stdout", text: "C    src/conflicted.txt" },
      { sequence: 2, at: "2026-07-28T00:00:02.000Z", kind: "stdout", text: "Summary of conflicts:" },
      { sequence: 3, at: "2026-07-28T00:00:03.000Z", kind: "stdout", text: "  Text conflicts: 1" },
    ]), [], [conflict.path], true);
    renderWorkbench(() => progressDialog(rows), { api: {}, session: {} });
    const grid = screen.getByRole("grid");

    const path = within(grid).getAllByText("conflicted.txt")[0]!.closest('[role="row"]') as HTMLElement;
    expect(path.className).toContain("operation-progress__row--resolved");
    const action = within(path).getAllByRole("gridcell")[0]!;
    expect(action.className).toContain("operation-progress__action--resolved");
    expect(action.textContent).toBe("冲突已解决");
    const resolvedRow = within(grid).getByText("已解决", { selector: ".operation-progress__action" }).closest('[role="row"]') as HTMLElement;
    expect(resolvedRow.className).toContain("operation-progress__row--success");

    const summary = within(grid).getByText("冲突汇总：文本冲突 1").closest('[role="row"]') as HTMLElement;
    expect(summary.className).toContain("operation-progress__row--resolved");
  });
});

describe("OperationProgressDialog out-of-date commit", () => {
  it("states the commit was rejected and offers Update instead of verification", () => {
    const onUpdateWorkingCopy = vi.fn();
    const rejected: OperationJobSnapshot = {
      ...job,
      id: "commit-out-of-date",
      kind: "commit",
      state: "failed",
      errorCode: "SVN_OUT_OF_DATE",
      error: "svn: E155011: File 'C:/fixture/src/main.c' is out of date",
    };
    renderWorkbench(() => progressDialog([], rejected, { onUpdateWorkingCopy }), { api: {}, session: {} });

    expect(screen.getByRole("heading").textContent).not.toContain("待核实");
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent).toContain("本次没有提交任何内容");
    fireEvent.click(screen.getByRole("button", { name: "更新工作副本" }));
    expect(onUpdateWorkingCopy).toHaveBeenCalledOnce();
  });
});

describe("OperationProgressDialog Update after a rejected commit", () => {
  const updated: OperationJobSnapshot = { ...job, id: "update-follow-up", kind: "update", state: "succeeded" };

  it("says the commit can be retried only for a complete, conflict-free follow-up Update", () => {
    renderWorkbench(() => progressDialog([], updated, { recommitReady: true }), { api: {}, session: {} });
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent).toContain("可以回到本地变更重新提交");
  });

  it.each([
    ["an ordinary Update", { recommitReady: false }],
    ["a scan still running", { recommitReady: true, resultState: "scanning" as const }],
    ["remaining conflicts", { recommitReady: true, conflicts: [{ path: "a.txt", itemStatus: "conflicted", propertyStatus: "none", treeConflicted: false }] as never }],
  ])("stays silent for %s", (_label, overrides) => {
    renderWorkbench(() => progressDialog([], updated, overrides), { api: {}, session: {} });
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent ?? "").not.toContain("重新提交");
  });
});

describe("OperationProgressDialog conflicted commit", () => {
  it("states nothing was committed, localizes the cause and opens the Conflict Editor", () => {
    const onOpenConflictEditor = vi.fn();
    const rejected: OperationJobSnapshot = {
      ...job,
      id: "commit-conflicted",
      kind: "commit",
      state: "failed",
      resourceKey: "C:/fixture",
      errorCode: "SVN_COMMIT_CONFLICTED",
      error: "svn: E155015: Commit failed (details follow):\nsvn: E155015: Aborting commit: 'C:/fixture/a.txt' remains in conflict",
    };
    renderWorkbench(() => progressDialog([], rejected, { onOpenConflictEditor }), { api: {}, session: {} });

    expect(screen.getByRole("heading").textContent).not.toContain("待核实");
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent).toContain("本次没有提交任何内容");
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent).toContain("先解决冲突");
    expect(document.querySelector(".operation-progress__error-reason")?.textContent).toBe("文件仍处于冲突状态，需要先解决冲突。");
    expect(screen.queryByRole("button", { name: "更新工作副本" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开冲突编辑器" }));
    expect(onOpenConflictEditor).toHaveBeenCalledOnce();
  });
});

describe("OperationProgressDialog unknown remote outcome", () => {
  it("flags a failed commit as needing manual verification and offers no blind retry", () => {
    const failedUnknown: OperationJobSnapshot = {
      ...job,
      id: "commit-unknown-outcome",
      kind: "commit",
      state: "failed",
      remoteOutcomeNeedsVerification: true,
      error: "svn commit exited without reporting a committed revision; the repository state is unknown and must be verified before retrying.",
    };
    renderWorkbench(() => progressDialog([], failedUnknown), { api: {}, session: {} });

    // The failed-unknown presentation never mentions cancellation and never
    // offers a one-click retry: the user must refresh and verify first.
    expect(screen.getByRole("heading").textContent).toBe("提交结果待核实");
    expect(screen.queryByText(/取消前仓库操作可能已完成/)).toBeNull();
    expect(screen.queryByRole("button", { name: /重试|retry/iu })).toBeNull();
    expect(document.querySelector(".operation-progress__error-reason")?.textContent).toContain("repository state is unknown");
    expect(document.querySelector(".operation-progress__header")?.textContent).not.toContain("提交失败");
  });

  it("keeps the cancellation wording for an interrupted commit", () => {
    const cancelled: OperationJobSnapshot = {
      ...job,
      id: "commit-cancelled",
      kind: "commit",
      state: "cancelled",
      remoteOutcomeNeedsVerification: true,
    };
    renderWorkbench(() => progressDialog([], cancelled), { api: {}, session: {} });

    expect(screen.getByRole("heading").textContent).toContain("结果待核实");
    expect(document.querySelector(".operation-progress__outcome-note")?.textContent).toContain("已取消");
    expect(screen.queryByRole("button", { name: /重试|retry/iu })).toBeNull();
  });
});

describe("compact diagnostic result list", () => {
  const diagnostics = parseOperationOutputEvents([
    "Sending        assets/first.uasset",
    "svn: E195022: Commit failed (details follow):",
    "svn: E155011: File 'C:/fixture/assets/first.uasset' is out of date",
    "Sending        assets/second.uasset",
    "svn: E155011: File 'C:/fixture/assets/second.uasset' is out of date",
  ].map((text, index) => ({ sequence: index + 1, at: "", kind: "stderr" as const, text })));

  it.each(["commit", "update"])("uses the same two-line groups and cyclic footer navigation for %s", async (kind) => {
    renderWorkbench(() => progressDialog(diagnostics, { ...job, kind, state: "failed", resourceKey: "C:/fixture" }), { api: {}, session: {} });
    const grid = screen.getByRole("grid");
    expect(within(grid).getAllByText("错误")).toHaveLength(2);
    expect(within(grid).getAllByText("文件已过期，需要先更新。")).toHaveLength(2);
    expect(grid.textContent).not.toContain("E195022");
    expect(grid.textContent).not.toContain("Commit failed (details follow)");
    expect(grid.textContent).not.toContain("C:/fixture");
    const next = screen.getByRole("button", { name: "下一处错误" });
    expect(next.closest("footer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /上一处/u })).toBeNull();
    await waitFor(() => expect(document.querySelector(".operation-progress__error-position")?.textContent).toBe("1 / 2"));
    fireEvent.click(next);
    expect(document.querySelector(".operation-progress__row--selected")?.textContent).toContain("second.uasset");
    expect(document.querySelector(".operation-progress__error-position")?.textContent).toBe("2 / 2");
    fireEvent.click(next);
    expect(document.querySelector(".operation-progress__row--selected")?.textContent).toContain("first.uasset");
    expect(document.querySelector(".operation-progress__error-position")?.textContent).toBe("1 / 2");
    const details = document.querySelector<HTMLDetailsElement>(".operation-progress__technical")!;
    expect(details.open).toBe(false);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await waitFor(() => expect(document.querySelector(".operation-progress__raw-output")?.textContent).toContain("svn: E195022: Commit failed (details follow):"));
  });

  it("hides the error control and position when the transcript has no errors", () => {
    renderWorkbench(() => progressDialog([outputRow(1)]), { api: {}, session: {} });
    expect(screen.queryByRole("button", { name: "下一处错误" })).toBeNull();
    expect(document.querySelector(".operation-progress__error-position")).toBeNull();
  });

  it.each(["transcriptTruncated", "transcriptLoadFailed"] as const)("keeps %s visible while raw output is collapsed", (flag) => {
    renderWorkbench(() => progressDialog([outputRow(1)], job, { [flag]: true }), { api: {}, session: {} });
    const notice = screen.getByText("输出记录不完整，详见原始输出。");
    expect(notice.closest("details")).toBeNull();
    expect(document.querySelector<HTMLDetailsElement>(".operation-progress__technical")?.open).toBe(false);
  });

  it("jumps to errors outside the mounted virtual rows and wraps back", async () => {
    const many = Array.from({ length: 2_000 }, (_, index) => outputRow(index));
    many.splice(10, 0, diagnostics[2]!);
    many.splice(1_800, 0, diagnostics[4]!);
    renderWorkbench(() => progressDialog(many, { ...job, state: "failed", resourceKey: "C:/fixture" }), { api: {}, session: {} });
    const grid = screen.getByRole("grid");
    configureScrollableViewport(grid, () => 60_000);
    expect(grid.querySelectorAll('[role="row"]').length).toBeLessThan(100);
    fireEvent.click(screen.getByRole("button", { name: "下一处错误" }));
    await waitFor(() => expect(grid.querySelector('[aria-selected="true"]')?.textContent).toContain("second.uasset"));
    expect(grid.scrollTop).toBeGreaterThan(40_000);
    fireEvent.click(screen.getByRole("button", { name: "下一处错误" }));
    await waitFor(() => expect(grid.querySelector('[aria-selected="true"]')?.textContent).toContain("first.uasset"));
    expect(grid.scrollTop).toBeLessThan(1_000);
  });
});

describe("OperationProgressDialog live output viewport", () => {
  it("returns the Update result grid to the newest row whenever output is appended", async () => {
    let height = 280;
    renderWorkbench(() => <ProgressViewportProbe />, { api: {}, session: {} });
    const grid = screen.getByTestId("operation-result-grid");
    configureScrollableViewport(grid, () => height);

    fireEvent.click(screen.getByRole("button", { name: "Append output" }));
    await waitFor(() => expect(grid.scrollTop).toBe(280));

    grid.scrollTop = 0;
    fireEvent.scroll(grid);
    height = 308;
    fireEvent.click(screen.getByRole("button", { name: "Append output" }));

    await waitFor(() => expect(grid.scrollTop).toBe(308));
  });

  it("returns the automation terminal to the newest line whenever output is appended", async () => {
    let height = 280;
    renderWorkbench(() => <ProgressViewportProbe automation />, { api: {}, session: {} });
    const terminal = screen.getByRole("log");
    configureScrollableViewport(terminal, () => height);

    fireEvent.click(screen.getByRole("button", { name: "Append output" }));
    await waitFor(() => expect(terminal.scrollTop).toBe(280));

    terminal.scrollTop = 0;
    fireEvent.scroll(terminal);
    height = 308;
    fireEvent.click(screen.getByRole("button", { name: "Append output" }));

    await waitFor(() => expect(terminal.scrollTop).toBe(308));
  });
});


describe("verified task outcomes", () => {
  it.each(["succeeded", "cancelled"] as const)("keeps exact revert evidence accessible after %s", async (state) => {
    renderWorkbench(() => progressDialog([], { ...job, kind: "revert", state, result: {
      kind: "revert", paths: ["done.txt", "pending.txt"], outcome: {
        planId: "review", commandState: state, verificationState: "partial",
        completedTargets: ["done.txt"], unresolvedTargets: ["pending.txt"],
      },
    } }), { api: {}, session: {} });
    expect(screen.getByRole("heading", { level: 2 }).textContent).toMatch(state === "cancelled" ? /取消/u : /无法核实/u);
    expect(document.querySelector(".operation-progress__header-icon--warning")).toBeTruthy();
    const summary = screen.getByText("已核实 1 项，待核实 1 项");
    fireEvent.click(summary);
    expect(screen.getByText("已核实：done.txt")).toBeTruthy();
    expect(screen.getByText("待核实：pending.txt")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });
});
