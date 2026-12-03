import { describe, expect, it } from "vitest";
import { deriveConfirmationTier, type OperationRiskFactor } from "../../shared/operation-plan.js";
import type { OperationPlanKind } from "../../shared/operation-presentation.js";
import { compileDeclaredOperationPlan, operationConsequence } from "../../server/src/operation-consequences.js";

function plan(kind: OperationPlanKind, paths: string[] = ["a.txt"]) {
  return compileDeclaredOperationPlan({ planId: `plan-${kind}`, kind, intentRevision: 7, paths });
}

describe("declared operation consequences", () => {
  it("tells a repository write apart from a local working-copy change", () => {
    // A branch commits a new repository path immediately; a delete only
    // schedules the removal until the next commit. The plan says which.
    expect(plan("branch")?.effects).toEqual([
      { target: ".", kind: "structure", scope: "repository", appliesTo: "subtree" },
    ]);
    expect(plan("tag")?.risks).toContain("writes-repository");
    expect(plan("delete")?.effects).toEqual([
      { target: ".", kind: "schedule-delete", scope: "working-copy", appliesTo: "subtree" },
    ]);
    expect(plan("delete")?.risks).not.toContain("writes-repository");
    expect(plan("ignore")?.effects).toEqual([
      { target: ".", kind: "property-write", scope: "working-copy", appliesTo: "node" },
    ]);
  });

  it("gives the destructive local operations the consequential tier", () => {
    // discarding local work is a consequence-tier confirmation.
    // The tier stays derived from the declared risks, exactly as the consequence model defines
    // it, rather than being authored next to them.
    for (const kind of ["delete", "move", "switch", "resolve", "merge", "patch-apply"] as const) {
      expect(plan(kind)?.confirmationTier, kind).toBe("consequence");
    }
    // Only the operations that actually discard content carry that risk: a move
    // relocates the same bytes, and an add schedules them unchanged.
    for (const kind of ["delete", "switch", "resolve", "merge", "patch-apply"] as const) {
      expect(plan(kind)?.risks, kind).toContain("discards-uncommitted-content");
    }
    expect(plan("move")?.risks).not.toContain("discards-uncommitted-content");
    expect(plan("add")?.risks).not.toContain("discards-uncommitted-content");
    expect(plan("delete")?.risks).toContain("no-verified-recovery");
  });

  it("keeps the operations that change nothing irreversible in-task", () => {
    for (const kind of ["cleanup", "relocate", "ignore", "add"] as const) {
      expect(plan(kind)?.confirmationTier, kind).toBe("in-task");
    }
    // A cleanup changes no content at all, and says so instead of being
    // presented with a blanket consequence warning.
    expect(plan("cleanup")?.effects).toEqual([]);
    expect(plan("cleanup")?.risks).toEqual([]);
    // Scheduling an addition keeps the local file exactly as it is.
    expect(plan("add")?.risks).toEqual([]);
  });

  it("never promises a recovery it did not take", () => {
    for (const kind of ["delete", "move", "switch", "resolve", "merge", "patch-apply"] as const) {
      // A declaration cannot capture content, so the honest capability is
      // "none" and the risk factor stays set.
      expect(plan(kind)?.recovery, kind).toBe("none");
    }
  });

  it("derives the tier from the risks, so the two can never disagree", () => {
    for (const kind of ["delete", "cleanup", "branch", "lock", "update"] as const) {
      const declared = plan(kind)!;
      expect(declared.confirmationTier).toBe(deriveConfirmationTier(declared.risks));
    }
    // An explicit risk override still flows through the same derivation.
    const overridden = compileDeclaredOperationPlan({
      planId: "plan-override",
      kind: "cleanup",
      intentRevision: 1,
      paths: [],
      risks: ["discards-uncommitted-content"] satisfies readonly OperationRiskFactor[],
    });
    expect(overridden?.confirmationTier).toBe(deriveConfirmationTier(["discards-uncommitted-content"]));
    expect(overridden?.confirmationTier).toBe("consequence");
  });

  it("carries the caller's exact selection instead of re-deriving it", () => {
    const declared = plan("delete", ["src/one.txt", "src/two.txt"]);
    expect(declared?.requestedTargets).toEqual([
      { path: "src/one.txt", kind: "file" },
      { path: "src/two.txt", kind: "file" },
    ]);
    expect(declared?.requiredTargets).toEqual([]);
    expect(declared?.blockers).toEqual([]);
    expect(declared?.planId).toBe("plan-delete");
    expect(declared?.intentRevision).toBe(7);
  });

  it("has no declared table entry for the operations that measure their own plan", () => {
    // Commit, revert, conflict resolution and recovery build their plan from the
    // measured state; returning undefined here is what keeps them from being
    // silently flattened into a declaration.
    expect(operationConsequence("commit")).toBeUndefined();
    expect(operationConsequence("revert")).toBeUndefined();
    expect(operationConsequence("conflict-edit")).toBeUndefined();
    expect(operationConsequence("recovery-restore")).toBeUndefined();
    expect(plan("commit")).toBeUndefined();
  });
  it("covers every operation the workbench can present", async () => {
    // Every plan kind is either declared here or deliberately measured by a
    // planner; a new operation must land in one of the two, not in neither.
    const measured: OperationPlanKind[] = ["commit", "revert", "conflict-edit", "recovery-restore"];
    const allKinds: OperationPlanKind[] = [
      "checkout", "commit", "add", "delete", "move", "rename", "update", "cleanup",
      "revert", "recovery-restore", "conflict-edit", "resolve", "lock", "unlock",
      "switch", "relocate", "branch", "tag", "merge", "property-set", "property-delete",
      "ignore", "patch-apply",
    ];
    const { readFile } = await import("node:fs/promises");
    const presentation = await readFile("shared/operation-presentation.ts", "utf8");
    for (const kind of allKinds) {
      expect(presentation, `presentation must declare ${kind}`).toContain(`| "${kind}"`);
      const declared = operationConsequence(kind) !== undefined;
      const isMeasured = measured.includes(kind);
      expect(declared || isMeasured, `${kind} has neither a declaration nor a measured planner`).toBe(true);
      expect(declared && isMeasured, `${kind} cannot be both declared and measured`).toBe(false);
    }
  });
});
