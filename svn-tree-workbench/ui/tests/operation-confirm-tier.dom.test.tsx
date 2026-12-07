import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OperationConfirmDialog, isFormOperationPreview } from "../src/components/OperationDialogs";
import type { OperationPreview } from "../src/types";
import type { OperationPlan } from "../../shared/operation-plan.js";
import { renderWorkbench } from "./render-workbench";
import { createOperationPresentation } from "../../shared/operation-presentation.js";

// Revert is no longer confirmed by this modal (RevertDialog owns it),
// so these cases pin the tier contract on the kinds that still use it.
function plan(overrides: Partial<OperationPlan> = {}): OperationPlan {
  return {
    planId: "plan-1",
    kind: "delete",
    intentRevision: 1,
    requestedTargets: [{ path: "file.txt", kind: "file" }],
    requiredTargets: [],
    effects: [{ target: "file.txt", kind: "schedule-delete", scope: "working-copy", appliesTo: "node" }],
    risks: ["discards-uncommitted-content", "no-verified-recovery"],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: "consequence",
    ...overrides,
  };
}

function preview(overrides: Partial<OperationPreview> = {}): OperationPreview {
  return {
    previewId: "preview-1",
    kind: "delete",
    expiresAt: "2026-01-01T00:00:00.000Z",
    title: "Confirm SVN Delete",
    description: "Schedules these exact paths for deletion.",
    paths: ["file.txt"],
    details: [],
    warnings: [],
    ...overrides,
  };
}

function renderConfirm(previewValue: OperationPreview) {
  if (!isFormOperationPreview(previewValue)) throw new Error("Revert is confirmed in RevertDialog, not this modal.");
  renderWorkbench(() => <OperationConfirmDialog
    preview={previewValue}
    busy={false}
    onCancel={vi.fn()}
    onConfirm={vi.fn()}
  />, { api: {}, session: {} });
}

describe("OperationConfirmDialog confirmation tiers", () => {
  it("executes a consequence-tier plan only through its explicit action, without repeating an acknowledgement", async () => {
    document.documentElement.lang = "en-US";
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const destructive = preview({ plan: plan() });
    if (!isFormOperationPreview(destructive)) throw new Error("Expected a confirmable preview.");
    renderWorkbench(() => <OperationConfirmDialog
      preview={destructive}
      busy={false}
      onCancel={vi.fn()}
      onConfirm={onConfirm}
    />, { api: {}, session: {} });

    const runButton = screen.getByRole("button", { name: "Delete from SVN" });
    expect(runButton.hasAttribute("disabled")).toBe(false);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    await user.click(runButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".operation-confirm--danger")).toBeTruthy();
  });

  it("keeps the kind-based fallback for a legacy destructive preview without a plan", () => {
    document.documentElement.lang = "en-US";
    renderConfirm(preview());

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.querySelector(".operation-confirm--danger")).toBeTruthy();
  });

  it("treats a consequence-tier plan as destructive even for a kind the fallback considers safe", () => {
    document.documentElement.lang = "en-US";
    renderConfirm(preview({
      kind: "update",
      title: "Confirm SVN Update",
      description: "Updates the working copy.",
      plan: plan({ kind: "update" }),
    }));

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.querySelector(".operation-confirm--danger")).toBeTruthy();
  });

  it("does not require the acknowledgement when the plan reports the in-task tier", () => {
    document.documentElement.lang = "en-US";
    renderConfirm(preview({
      plan: plan({ confirmationTier: "in-task", risks: [] }),
    }));

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.querySelector(".operation-confirm--danger")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete from SVN" }).hasAttribute("disabled")).toBe(false);
  });

  it("presents a directory merge as one short action and one next step, without raw parameters or repeated counts", () => {
    document.documentElement.lang = "zh-CN";
    const details = [{ id: "accept" as const, label: "Accept", value: "merge-directories" }, { id: "selection" as const, label: "Selection", value: "1 exact conflicted path(s)" }];
    const warnings = ["Local files are kept. Any that differ from the incoming version will show as modified."];
    renderConfirm(preview({
      kind: "resolve", paths: ["Docs/Audio"], details, warnings,
      plan: plan({ kind: "resolve", risks: [], confirmationTier: "in-task" }),
      presentation: createOperationPresentation("resolve", "Confirm Conflict Resolution", "", details, warnings),
    }));

    expect(screen.getByRole("heading", { name: "接收传入版本并保留本地文件" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "接收传入版本并保留本地文件" })).toBeTruthy();
    expect(screen.getAllByText("Docs/Audio")).toHaveLength(1);
    expect(screen.getAllByText("本地文件原样保留，内容与传入版本不同的会显示为已修改。")).toHaveLength(1);
    expect(screen.queryByText("merge-directories")).toBeNull();
    expect(screen.queryByText("1 个精确路径")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(document.querySelector(".operation-warnings, .operation-confirm--danger, .modal__list-header")).toBeNull();
  });

  it("does not mark a legacy directory merge as destructive", () => {
    document.documentElement.lang = "en-US";
    renderConfirm(preview({ kind: "resolve", details: [{ id: "accept", label: "Accept", value: "merge-directories" }] }));
    expect(document.querySelector(".operation-confirm--danger")).toBeNull();
    expect(screen.getByRole("button", { name: "Take incoming, keep local files" }).hasAttribute("disabled")).toBe(false);
  });

  it("keeps destructive and partial-scan consequences once and names the selected resolution", () => {
    document.documentElement.lang = "zh-CN";
    const details = [{ id: "accept" as const, label: "Accept", value: "theirs-full" }];
    const warnings = [
      "This choice overwrites one side of each conflict. Review every path before continuing.",
      "Other working-copy scopes could not be scanned; only the exact verified paths above will be resolved.",
    ];
    renderConfirm(preview({
      kind: "resolve", details, warnings, plan: plan({ kind: "resolve" }),
      presentation: createOperationPresentation("resolve", "Confirm Conflict Resolution", "", details, warnings),
    }));
    expect(screen.getByRole("button", { name: "使用对方完整版本" })).toBeTruthy();
    expect(screen.getAllByText("将覆盖冲突内容。")).toHaveLength(1);
    expect(screen.getAllByText(/其他工作副本范围无法扫描/)).toHaveLength(1);
    expect(document.querySelector(".operation-confirm--danger")).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
});
