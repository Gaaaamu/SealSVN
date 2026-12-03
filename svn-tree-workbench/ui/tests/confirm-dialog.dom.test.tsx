import { screen } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "../src/components/ConfirmDialog";
import type { CommitPreview } from "../src/types";
import type { OperationPlan } from "../../shared/operation-plan.js";
import { renderWorkbench } from "./render-workbench";

function commitPlan(overrides: Partial<OperationPlan> = {}): OperationPlan {
  return {
    planId: "plan-1",
    kind: "commit",
    intentRevision: 1,
    requestedTargets: [{ path: "src/file.txt", kind: "file" }],
    requiredTargets: [],
    effects: [
      { target: "src/file.txt", kind: "content-write", scope: "repository", appliesTo: "node" },
      { target: ".", kind: "remote-revision", scope: "repository", appliesTo: "subtree" },
    ],
    risks: ["writes-repository"],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: "in-task",
    ...overrides,
  };
}

function commitPreview(overrides: Partial<CommitPreview> = {}): CommitPreview {
  return {
    previewId: "preview",
    expiresAt: "2026-01-01T00:00:00.000Z",
    message: "Review",
    paths: ["src/file.txt"],
    snapshotHash: "hash",
    ...overrides,
  };
}

describe("ConfirmDialog runtime focus trap", () => {
  it("keeps focus on the dialog root when every control is disabled", async () => {
    const user = userEvent.setup();
    renderWorkbench(() => <ConfirmDialog
      busy
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      confirmation={{ kind: "commit", preview: { previewId: "preview", expiresAt: "2026-01-01T00:00:00.000Z", message: "Review", paths: ["file.txt"], snapshotHash: "hash" } }}
    />, { api: {}, session: {} });
    const dialog = screen.getByRole("dialog");

    expect(document.activeElement).toBe(dialog);
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(dialog);
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(dialog);
  });
});

describe("ConfirmDialog commit plan tiers", () => {
  it("adds no plan-driven sections for an in-task commit", () => {
    document.documentElement.lang = "en-US";
    renderWorkbench(() => <ConfirmDialog
      busy={false}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      confirmation={{ kind: "commit", preview: commitPreview({ plan: commitPlan() }) }}
    />, { api: {}, session: {} });

    expect(screen.queryByText("Required ancestors committed together")).toBeNull();
    expect(screen.queryByText(/directory subtree/i)).toBeNull();
  });

  it("lists required ancestors and the subtree warning for a consequence-tier commit", () => {
    document.documentElement.lang = "en-US";
    renderWorkbench(() => <ConfirmDialog
      busy={false}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      confirmation={{
        kind: "commit",
        preview: commitPreview({
          paths: ["del", "src/file.txt"],
          plan: commitPlan({
            requestedTargets: [{ path: "src/file.txt", kind: "file" }],
            requiredTargets: [
              { path: "del", kind: "directory", reason: "added-ancestor", requiredBy: "src/file.txt" },
            ],
            effects: [{ target: "del", kind: "schedule-delete", scope: "repository", appliesTo: "subtree" }],
            risks: ["writes-repository", "affects-subtree"],
            confirmationTier: "consequence",
          }),
        }),
      }}
    />, { api: {}, session: {} });

    expect(screen.getByText("Parent directories committed with this commit")).toBeTruthy();
    expect(screen.getByText(/directory subtree/i)).toBeTruthy();
    // The required ancestor appears in both its own section and the exact-path list.
    expect(screen.getAllByText("del").length).toBe(2);
  });
});

describe("ConfirmDialog stale preview recovery", () => {
  it("shows the failure with a re-check action instead of closing", async () => {
    document.documentElement.lang = "en-US";
    const user = userEvent.setup();
    const onRetry = vi.fn();
    renderWorkbench(() => <ConfirmDialog
      busy={false}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      onRetry={onRetry}
      failure="Commit preview expired; review the current status again."
      confirmation={{ kind: "commit", preview: commitPreview() }}
    />, { api: {}, session: {} });

    expect(screen.getByRole("alert").textContent).toContain("Commit preview expired");
    await user.click(screen.getByRole("button", { name: "Re-check" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("lists added and removed target rows when the re-reviewed plan differs", () => {
    document.documentElement.lang = "en-US";
    const previousPlan = commitPlan({
      requestedTargets: [{ path: "src/file.txt", kind: "file" }],
      requiredTargets: [{ path: "old-dir", kind: "directory", reason: "added-ancestor", requiredBy: "src/file.txt" }],
    });
    const nextPlan = commitPlan({
      requestedTargets: [{ path: "src/file.txt", kind: "file" }],
      requiredTargets: [{ path: "new-dir", kind: "directory", reason: "added-ancestor", requiredBy: "src/file.txt" }],
    });
    renderWorkbench(() => <ConfirmDialog
      busy={false}
      onCancel={vi.fn()}
      onConfirm={vi.fn()}
      confirmation={{
        kind: "commit",
        preview: commitPreview({ paths: ["new-dir", "src/file.txt"], plan: nextPlan }),
        previousPlan,
      }}
    />, { api: {}, session: {} });

    expect(screen.getByText("Targets changed since the previous review")).toBeTruthy();
    expect(screen.getByText("+ new-dir")).toBeTruthy();
    expect(screen.getByText("− old-dir")).toBeTruthy();
    expect(screen.queryByText("+ src/file.txt")).toBeNull();
  });
});
