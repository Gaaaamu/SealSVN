import { act, fireEvent, renderHook, screen } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import { OperationFormDialog } from "../src/components/OperationDialogs";
import { WorkbenchTaskDialogs } from "../src/components/WorkbenchTaskDialogs";
import { updateAfterRejectedCommitRequest, useUpdateAfterRejectedCommit } from "../src/hooks/useUpdateAfterRejectedCommit";
import type { OperationJobSnapshot, OperationRequest } from "../src/types";
import { renderWorkbench } from "./render-workbench";

function job(id: string, kind = "update"): OperationJobSnapshot {
  return {
    id,
    kind,
    state: "queued",
    createdAt: "2026-11-13T00:00:00.000Z",
    cancellable: true,
    progress: { phase: "queued", message: "", processedItems: 0 },
    recentEvents: [],
    resultMayBePartial: false,
    remoteOutcomeNeedsVerification: false,
  };
}

describe("Update after a rejected commit", () => {
  it("previews the advanced form's own default Update", () => {
    const onReview = vi.fn<(request: OperationRequest) => void>();
    renderWorkbench(() => <OperationFormDialog
      draft={{ kind: "update", paths: [] }}
      basePath="C:\\fixture"
      busy={false}
      onCancel={vi.fn()}
      onReview={onReview}
    />, { api: {}, session: {} });

    fireEvent.click(screen.getByRole("button", { name: "下一步" }));
    expect(onReview).toHaveBeenCalledWith(updateAfterRejectedCommitRequest());
  });

  it("goes straight to the one-time preview and never executes by itself", () => {
    const beginOperation = vi.fn(() => true);
    const reviewOperation = vi.fn<(request: OperationRequest) => Promise<void>>().mockResolvedValue();
    const { result } = renderHook(() => useUpdateAfterRejectedCommit({ beginOperation, reviewOperation }));

    act(() => result.current.start());

    expect(beginOperation).toHaveBeenCalledWith("update", [], undefined, { reviewDirectly: true });
    expect(reviewOperation).toHaveBeenCalledWith(updateAfterRejectedCommitRequest());
    const reviewed = reviewOperation.mock.calls[0]![0];

    act(() => result.current.noteStarted(reviewed, job("update-1")));
    expect(result.current.isFollowUp(job("update-1"))).toBe(true);
    expect(result.current.isFollowUp(job("other"))).toBe(false);
  });

  it("does not preview without the write intent and ignores edited or unrelated requests", () => {
    const reviewOperation = vi.fn<(request: OperationRequest) => Promise<void>>().mockResolvedValue();
    const denied = renderHook(() => useUpdateAfterRejectedCommit({ beginOperation: () => false, reviewOperation }));
    act(() => denied.result.current.start());
    expect(reviewOperation).not.toHaveBeenCalled();

    const { result } = renderHook(() => useUpdateAfterRejectedCommit({ beginOperation: () => true, reviewOperation }));
    act(() => result.current.start());
    // The user edited the form after a failed preview: a different request object.
    act(() => result.current.noteStarted({ ...updateAfterRejectedCommitRequest(), revision: "41" }, job("edited")));
    expect(result.current.isFollowUp(job("edited"))).toBe(false);
    // The pending shortcut is over, so a later Update is not mistaken for it.
    act(() => result.current.noteStarted(reviewOperation.mock.calls[0]![0], job("later")));
    expect(result.current.isFollowUp(job("later"))).toBe(false);
  });

  it("keeps the form hidden while the direct preview is pending and shows it with a failure", () => {
    const props = {
      draft: { kind: "update" as const, paths: [], reviewDirectly: true },
      preview: undefined,
      basePath: "C:\\fixture",
      api: {} as never,
      onRevertPreviewChange: vi.fn(),
      onRevertPreviewFailed: vi.fn(),
      onRevertConfirm: vi.fn(),
      onReview: vi.fn(),
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
    };
    const view = renderWorkbench(() => <WorkbenchTaskDialogs {...props} busy />, { api: {}, session: {} });
    const backdrop = () => document.querySelector<HTMLElement>(".operation-form")!.parentElement!;
    expect(backdrop().style.display).toBe("none");
    // The wait is visible and can be cancelled.
    const pending = screen.getByTestId("operation-preview-pending");
    expect(pending.textContent).toContain("正在准备预览…");
    screen.getByRole("button", { name: "取消" }).click();
    expect(props.onCancel).toHaveBeenCalledOnce();

    view.rerender(<><WorkbenchTaskDialogs {...props} busy={false} failure={{ message: "preview failed" }} /></>);
    expect(backdrop().style.display).toBe("");
    expect(screen.queryByTestId("operation-preview-pending")).toBeNull();
    expect(screen.getByText("preview failed")).toBeTruthy();
  });
});
