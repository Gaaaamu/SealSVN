import { fireEvent, screen, waitFor } from "@testing-library/preact";
import { useState } from "preact/hooks";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OperationPlan, PlannedEffect } from "../../shared/operation-plan.js";
import { RevertDialog } from "../src/components/RevertDialog";
import type { FileDiff, OperationPreview } from "../src/types";
import { createDeferred, renderWorkbench, type Deferred } from "./render-workbench";

// The catalog copy is asserted verbatim, so this file pins the English locale
// and restores the suite default afterwards.
beforeEach(() => {
  document.documentElement.lang = "en-US";
});
afterAll(() => {
  document.documentElement.lang = "zh-CN";
});

function effect(
  target: string,
  aspects: NonNullable<PlannedEffect["revert"]>["aspects"],
  localFile: NonNullable<PlannedEffect["revert"]>["localFile"],
  extra: Partial<NonNullable<PlannedEffect["revert"]>> = {},
): PlannedEffect {
  return {
    target,
    kind: "content-write",
    scope: "working-copy",
    appliesTo: "node",
    revert: { aspects, localFile, ...extra },
  };
}

function preview(effects: PlannedEffect[], paths: string[], overrides: Partial<OperationPlan> = {}): OperationPreview {
  return {
    previewId: "preview-1",
    kind: "revert",
    expiresAt: "2026-01-01T00:00:00.000Z",
    title: "Confirm SVN Revert",
    description: "Restore the pristine working-copy state.",
    paths,
    details: [],
    warnings: [],
    plan: {
      planId: "preview-1",
      kind: "revert",
      intentRevision: 1,
      requestedTargets: [],
      requiredTargets: [],
      effects,
      risks: ["discards-uncommitted-content", "no-verified-recovery"],
      blockers: [],
      recovery: "none",
      effectCoverage: "complete",
      confirmationTier: "consequence",
      ...overrides,
    },
  };
}

function renderDialog(options: {
  paths?: string[];
  api?: Record<string, unknown>;
  failure?: { message: string; detail?: string };
  onConfirm?: () => void;
}) {
  const onPreviewChange = vi.fn();
  const onPreviewFailed = vi.fn();
  const onConfirm = options.onConfirm ?? vi.fn();
  const onCancel = vi.fn();
  const result = renderWorkbench(() => (
    <RevertDialog
      paths={options.paths ?? ["edited.txt"]}
      api={options.api as never}
      {...(options.failure ? { failure: options.failure } : {})}
      busy={false}
      onPreviewChange={onPreviewChange}
      onPreviewFailed={onPreviewFailed}
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  ), { api: options.api ?? {}, session: {} });
  return { result, onPreviewChange, onPreviewFailed, onConfirm, onCancel };
}

function diffRow(path: string): HTMLElement {
  const row = [...screen.getByTestId("revert-plan-list").querySelectorAll<HTMLElement>(".revert-row")]
    .find((element) => element.querySelector(".revert-row__name")?.textContent === path);
  expect(row, `revert row for ${path}`).toBeTruthy();
  return row!;
}

function diffButtonFor(path: string): HTMLButtonElement {
  const button = diffRow(path).querySelector<HTMLButtonElement>("button.revert-row__diff");
  expect(button, `diff button for ${path}`).toBeTruthy();
  return button!;
}

function textDiff(path: string, marker: string): FileDiff {
  return {
    path,
    binary: false,
    raw: marker,
    lines: [{ type: "add", newLine: 1, text: marker }],
  };
}

function ReCheckHarness({ api }: { api: Record<string, unknown> }) {
  const [failure, setFailure] = useState<{ message: string } | undefined>();
  return (
    <>
      <button data-testid="mark-stale" onClick={() => setFailure({ message: "stale" })}>stale</button>
      <RevertDialog
        paths={["a.txt", "b.txt"]}
        api={api as never}
        {...(failure ? { failure } : {})}
        busy={false}
        onPreviewChange={() => setFailure(undefined)}
        onPreviewFailed={vi.fn()}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />
    </>
  );
}

describe("RevertDialog", () => {
  it("previews the frozen selection on open and groups the measured outcomes", async () => {
    const plan = preview([
      effect("edited.txt", ["content"], "restored-from-base"),
      effect("added.txt", ["schedule-add"], "kept-unversioned"),
      effect("copydir", ["schedule-copy"], "removed"),
    ], ["edited.txt", "added.txt", "copydir"], { effectCoverage: "bounded-scope" });
    const previewOperation = vi.fn(async () => plan);
    const { onPreviewChange } = renderDialog({
      paths: ["edited.txt", "added.txt", "copydir"],
      api: { previewOperation, diff: vi.fn() },
    });

    await waitFor(() => expect(onPreviewChange).toHaveBeenCalledWith(plan));
    expect(previewOperation).toHaveBeenCalledTimes(1);
    expect(previewOperation.mock.calls[0]![0]).toEqual({ kind: "revert", paths: ["edited.txt", "added.txt", "copydir"] });
    expect(previewOperation.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);

    // Grouped by consequence, never as one flat "exact paths" dump.
    expect(screen.getByTestId("revert-group-undoCopy")).toBeTruthy();
    expect(screen.getByTestId("revert-group-undoAdd")).toBeTruthy();
    expect(screen.getByTestId("revert-group-discardContent")).toBeTruthy();
    expect(screen.getByText("copydir")).toBeTruthy();
    expect(screen.getByText("added.txt")).toBeTruthy();
    expect(screen.getByText("edited.txt")).toBeTruthy();
    // The copy end says the local copy is deleted; the addition says it stays.
    expect(screen.getByText("The local copy at this path is deleted.")).toBeTruthy();
    expect(screen.getByText("The local file stays on disk, untracked by SVN.")).toBeTruthy();
    // The primary action names the dominant consequence.
    expect(screen.getByRole("button", { name: /Discard and remove the local copy/u })).toBeTruthy();
  });

  it("omits routine explanations and backup notices while preserving the confirm action", async () => {
    const plan = preview([effect("edited.txt", ["content"], "restored-from-base")], ["edited.txt"], {
      recovery: "content",
      recoveryAssessment: { capability: "content", capturedTargets: ["edited.txt"], captureModes: { "edited.txt": "content-only" }, notCaptured: [], restorable: true },
    });
    const { onConfirm } = renderDialog({ api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() } });
    await screen.findByTestId("revert-plan-list");
    expect(screen.queryByTestId("revert-recovery")).toBeNull();
    expect(document.querySelector(".local-approval-notice, .revert-group__hint, .revert-row__note, .revert-dialog__scope")).toBeNull();
    expect(screen.queryByRole("button", { name: "Technical details" })).toBeNull();
    expect(screen.getByText("edited.txt")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Discard 1 local change" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("retains the actual recovery limitation when part of a selection cannot be copied", async () => {
    const plan = preview([effect("edited.txt", ["content"], "restored-from-base")], ["edited.txt"], {
      recovery: "content",
      recoveryAssessment: { capability: "content", capturedTargets: ["edited.txt"], captureModes: { "edited.txt": "content-only" }, notCaptured: [{ path: "added.txt", reason: "schedule-change" }], restorable: true },
    });
    renderDialog({ api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() } });
    expect((await screen.findByTestId("revert-recovery")).textContent).toContain("Only 1 of 2 items");
  });

  it("offers no path input, no acknowledgement checkbox and a single confirmation", async () => {
    const plan = preview([effect("edited.txt", ["content"], "restored-from-base")], ["edited.txt"]);
    renderDialog({ api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() } });

    await waitFor(() => expect(screen.getByTestId("revert-dialog")).toBeTruthy());
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    // Exactly one destructive confirmation action plus the escape hatch, and a
    // single target uses the dedicated singular copy in both places.
    expect(screen.getByRole("heading", { name: "Revert 1 change?" })).toBeTruthy();
    const buttons = screen.getAllByRole("button").map((button) => button.textContent ?? "");
    expect(buttons.filter((label) => label === "Discard 1 local change")).toHaveLength(1);
    expect(buttons.filter((label) => label === "Cancel")).toHaveLength(1);
  });

  it("lists what the plan leaves alone instead of silently narrowing the selection", async () => {
    const plan = preview([effect("keep.txt", ["content"], "restored-from-base")], ["keep.txt"], {
      notRequested: [{ path: "scratch.txt", reason: "not-versioned" }],
      blockers: [{ code: "revert-obstructed", path: "blocked.txt", relatedPath: "blocked.txt" }],
    });
    renderDialog({
      paths: ["keep.txt", "blocked.txt", "scratch.txt"],
      api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() },
    });

    await waitFor(() => expect(screen.getByTestId("revert-dialog")).toBeTruthy());
    expect(screen.getByText("scratch.txt")).toBeTruthy();
    expect(screen.getByText("blocked.txt")).toBeTruthy();
    expect(screen.getByText("3 selected · 1 can be reverted")).toBeTruthy();
    // No target the plan does not cover is presented as an outcome.
    const renderedPaths = [...screen.getByTestId("revert-plan-list")
      .querySelectorAll(".revert-row__name")]
      .map((element) => element.textContent);
    expect(renderedPaths).toEqual(["keep.txt"]);
  });

  it("keeps the failure in place and re-checks on demand", async () => {
    const previewOperation = vi.fn(async () => preview([effect("edited.txt", ["content"], "restored-from-base")], ["edited.txt"]));
    const { result, onConfirm } = renderDialog({
      api: { previewOperation, diff: vi.fn() },
      failure: { message: "Selected file status or content changed after preview; the operation was cancelled.", detail: "raw server text" },
    });

    expect(screen.getByRole("alert").textContent).toContain("changed after preview");
    expect(screen.getByText("raw server text")).toBeTruthy();
    // A stale preview performs no work and does not replace the task with a toast.
    expect(previewOperation).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    (screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement).click();
    await waitFor(() => expect(previewOperation).toHaveBeenCalledTimes(1));
    result.unmount();
  });

  it("groups a genuinely mixed selection by effect instead of one flat list", async () => {
    // modified + property + added + deleted + structure + unversioned must
    // land in their own groups, with the unversioned path excluded explicitly.
    const plan = preview([
      effect("edited.txt", ["content"], "restored-from-base"),
      effect("propdir", ["properties"], "none"),
      effect("added.txt", ["schedule-add"], "kept-unversioned"),
      effect("gone.txt", ["schedule-delete"], "restored-from-base"),
      effect("copydir", ["schedule-copy"], "removed"),
      effect("swapped.txt", ["schedule-replace"], "restored-from-base"),
    ], ["edited.txt", "propdir", "added.txt", "gone.txt", "copydir", "swapped.txt"], {
      effectCoverage: "bounded-scope",
      risks: ["discards-uncommitted-content", "no-verified-recovery", "affects-subtree"],
      notRequested: [{ path: "scratch.txt", reason: "not-versioned" }],
    });
    renderDialog({
      paths: ["edited.txt", "propdir", "added.txt", "gone.txt", "copydir", "swapped.txt", "scratch.txt"],
      api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() },
    });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    const grouped = [...screen.getByTestId("revert-plan-list").querySelectorAll<HTMLElement>("[data-revert-group]")]
      .map((row) => `${row.dataset.revertGroup}:${row.querySelector(".revert-row__name")?.textContent}`);
    expect(grouped).toEqual([
      "restoreReplaced:swapped.txt",
      "undoCopy:copydir",
      "restoreDeleted:gone.txt",
      "undoAdd:added.txt",
      "discardProperties:propdir",
      "discardContent:edited.txt",
    ]);
    // The unversioned path is named as excluded, never silently dropped.
    expect(screen.getByText("scratch.txt")).toBeTruthy();
    expect(screen.getByText("7 selected · 6 can be reverted")).toBeTruthy();
    // The leading group (undoing a replacement restores the base node) still
    // names the primary action rather than a generic "Run".
    expect(screen.getByRole("button", { name: /Restore from the working-copy base \(6\)/u })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Technical details" })).toBeNull();
  });

  it("withdraws an in-flight preview when the task closes", async () => {
    // A large selection can take a while to fingerprint locally; the request
    // must be abortable so closing the task stops the work.
    let observedSignal: AbortSignal | undefined;
    const previewOperation = vi.fn((_request: unknown, signal?: AbortSignal) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const { result } = renderDialog({ paths: ["edited.txt"], api: { previewOperation, diff: vi.fn() } });

    await waitFor(() => expect(previewOperation).toHaveBeenCalledTimes(1));
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    result.unmount();
    expect(observedSignal?.aborted).toBe(true);
  });

  it("shows a single checking state while the preview runs", async () => {
    const previewOperation = vi.fn(() => new Promise<never>(() => undefined));
    renderDialog({ paths: ["a.txt", "b.txt"], api: { previewOperation, diff: vi.fn() } });

    await waitFor(() => expect(document.querySelector(".revert-dialog__busy")).toBeTruthy());
    const busy = document.querySelector(".revert-dialog__busy")!;
    expect(busy.textContent).toBe("Checking selected changes…");
  });

  it("renders a large selection bounded and keeps the confirmation action reachable", async () => {
    const paths = Array.from({ length: 3000 }, (_, index) => `dir/file-${String(index).padStart(4, "0")}.txt`);
    const plan = preview(paths.map((path) => effect(path, ["content"], "restored-from-base")), paths);
    renderDialog({ paths, api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() } });

    await screen.findByText("dir/file-0000.txt");
    const list = screen.getByTestId("revert-plan-list");
    // Only viewport-adjacent rows mount; the plan's full extent is the spacer.
    const mountedRows = list.querySelectorAll(".revert-row");
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThanOrEqual(300);
    // Ordinary rows have no repeated restoration paragraph.
    const spacer = list.querySelector<HTMLElement>(".revert-dialog__spacer");
    expect(Number.parseInt(spacer?.style.height ?? "0", 10)).toBe(paths.length * 36);
    // Scrolling into the list still resolves the row that moved into view.
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 360 });
    list.scrollTop = 2899 * 36;
    fireEvent.scroll(list);
    await waitFor(() => expect(list.textContent).toContain("dir/file-2899.txt"));
    // The footer is not inside the scrolling plane, so the primary action never
    // scrolls out of reach.
    const confirm = screen.getByRole("button", { name: /Discard 3000 local change\(s\)/u });
    expect(confirm.hasAttribute("disabled")).toBe(false);
    expect(confirm.closest("footer")).toBeTruthy();
    expect(list.contains(confirm)).toBe(false);
  }, 60_000);

  it("heights mixed groups and note-bearing rows by their real content", async () => {
    const plan = preview([
      effect("edited.txt", ["content"], "restored-from-base"),
      effect("added.txt", ["schedule-add"], "kept-unversioned"),
      effect("moved.txt", ["content"], "restored-from-base", { moveCounterpart: "elsewhere.txt" }),
    ], ["edited.txt", "added.txt", "moved.txt"]);
    renderDialog({
      paths: ["edited.txt", "added.txt", "moved.txt"],
      api: { previewOperation: vi.fn(async () => plan), diff: vi.fn() },
    });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    const spacer = screen.getByTestId("revert-plan-list").querySelector<HTMLElement>(".revert-dialog__spacer");
    // Only retained-file and related-path notes add height.
    expect(Number.parseInt(spacer?.style.height ?? "0", 10)).toBe(2 * 32 + (36 + 18) + 36 + (36 + 18));
  });

  it("keeps the diff panel bound to the latest target when responses arrive out of order", async () => {
    const plan = preview([
      effect("a.txt", ["content"], "restored-from-base"),
      effect("b.txt", ["content"], "restored-from-base"),
    ], ["a.txt", "b.txt"]);
    const pending = new Map<string, { deferred: Deferred<FileDiff>; signal?: AbortSignal }>();
    const diff = vi.fn((path: string, signal?: AbortSignal) => {
      const entry = { deferred: createDeferred<FileDiff>(), signal };
      pending.set(path, entry);
      return entry.deferred.promise;
    });
    renderDialog({ paths: ["a.txt", "b.txt"], api: { previewOperation: vi.fn(async () => plan), diff } });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    fireEvent.click(diffButtonFor("a.txt"));
    await waitFor(() => expect(document.querySelector(".revert-dialog__diff")).toBeTruthy());
    fireEvent.click(diffButtonFor("b.txt"));
    expect(diff).toHaveBeenCalledTimes(2);
    // The superseded request is withdrawn immediately.
    expect(pending.get("a.txt")?.signal?.aborted).toBe(true);
    expect(pending.get("b.txt")?.signal?.aborted).toBe(false);

    // The latest target resolves first.
    pending.get("b.txt")!.deferred.resolve(textDiff("b.txt", "b-content"));
    await waitFor(() => expect(document.querySelector(".panel-header__path")?.textContent).toBe("b.txt"));
    expect(diffButtonFor("b.txt").getAttribute("aria-expanded")).toBe("true");

    // The slower superseded response must never replace the visible panel.
    pending.get("a.txt")!.deferred.resolve(textDiff("a.txt", "a-content"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".panel-header__path")?.textContent).toBe("b.txt");
    expect(document.body.textContent).toContain("b-content");
    expect(document.body.textContent).not.toContain("a-content");
    expect(diffButtonFor("a.txt").getAttribute("aria-expanded")).toBe("false");
  });

  it("withdraws an in-flight diff when the row collapses or the panel closes", async () => {
    const plan = preview([effect("a.txt", ["content"], "restored-from-base")], ["a.txt"]);
    const calls: { deferred: Deferred<FileDiff>; signal?: AbortSignal }[] = [];
    const diff = vi.fn((_path: string, signal?: AbortSignal) => {
      const entry = { deferred: createDeferred<FileDiff>(), signal };
      calls.push(entry);
      return entry.deferred.promise;
    });
    renderDialog({ api: { previewOperation: vi.fn(async () => plan), diff } });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    fireEvent.click(diffButtonFor("a.txt"));
    expect(diff).toHaveBeenCalledTimes(1);
    expect(calls[0]?.signal?.aborted).toBe(false);
    await waitFor(() => expect(document.querySelector(".revert-dialog__diff")).toBeTruthy());

    // Toggling the same row collapses the panel and withdraws the request.
    fireEvent.click(diffButtonFor("a.txt"));
    expect(calls[0]?.signal?.aborted).toBe(true);
    await waitFor(() => expect(document.querySelector(".revert-dialog__diff")).toBeNull());
    calls[0]!.deferred.resolve(textDiff("a.txt", "late-content"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".revert-dialog__diff")).toBeNull();
    expect(document.body.textContent).not.toContain("late-content");

    // Re-open and close from the panel chrome while the request is in flight.
    fireEvent.click(diffButtonFor("a.txt"));
    expect(diff).toHaveBeenCalledTimes(2);
    expect(calls[1]?.signal?.aborted).toBe(false);
    const closeButton = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>(".revert-dialog__diff .panel-header__actions .icon-button");
      expect(button).toBeTruthy();
      return button!;
    });
    fireEvent.click(closeButton);
    expect(calls[1]?.signal?.aborted).toBe(true);
    await waitFor(() => expect(document.querySelector(".revert-dialog__diff")).toBeNull());
    calls[1]!.deferred.resolve(textDiff("a.txt", "late-content"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector(".revert-dialog__diff")).toBeNull();
  });

  it("withdraws an in-flight diff when the task closes", async () => {
    const plan = preview([effect("a.txt", ["content"], "restored-from-base")], ["a.txt"]);
    let observed: AbortSignal | undefined;
    const diff = vi.fn((_path: string, signal?: AbortSignal) => {
      observed = signal;
      return new Promise<FileDiff>(() => undefined);
    });
    const { result } = renderDialog({ api: { previewOperation: vi.fn(async () => plan), diff } });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    fireEvent.click(diffButtonFor("a.txt"));
    expect(diff).toHaveBeenCalledTimes(1);
    expect(observed?.aborted).toBe(false);
    result.unmount();
    expect(observed?.aborted).toBe(true);
  });

  it("closes the diff panel when a re-check stops covering its path", async () => {
    const planBoth = preview([
      effect("a.txt", ["content"], "restored-from-base"),
      effect("b.txt", ["content"], "restored-from-base"),
    ], ["a.txt", "b.txt"]);
    const planA = preview([effect("a.txt", ["content"], "restored-from-base")], ["a.txt"]);
    const previewOperation = vi.fn()
      .mockResolvedValueOnce(planBoth)
      .mockResolvedValue(planA);
    const diff = vi.fn(async (path: string) => textDiff(path, `${path}-content`));
    renderWorkbench(() => <ReCheckHarness api={{ previewOperation, diff }} />, { api: {}, session: {} });

    await waitFor(() => expect(screen.getByTestId("revert-plan-list")).toBeTruthy());
    fireEvent.click(diffButtonFor("b.txt"));
    await waitFor(() => expect(document.querySelector(".panel-header__path")?.textContent).toBe("b.txt"));

    fireEvent.click(screen.getByTestId("mark-stale"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    // The refreshed plan no longer covers b.txt, so its diff panel must go.
    await waitFor(() => expect(document.querySelector(".revert-dialog__diff")).toBeNull());
  });
});
