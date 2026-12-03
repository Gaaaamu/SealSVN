import { describe, expect, it } from "vitest";
import type { OperationPlan, PlannedEffect, RevertLocalFileOutcome } from "../../shared/operation-plan.js";
import {
  groupForEffect,
  groupRevertPlan,
  revertExclusions,
  revertImpliedSubtreeKey,
  revertPrimaryActionKey,
  revertTitleKey,
} from "../src/lib/revert-presentation";

function effect(
  target: string,
  aspects: PlannedEffect["revert"] extends undefined ? never : NonNullable<PlannedEffect["revert"]>["aspects"],
  localFile: RevertLocalFileOutcome,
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

function plan(effects: PlannedEffect[], overrides: Partial<OperationPlan> = {}): OperationPlan {
  return {
    planId: "plan-1",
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
  };
}

describe("revert presentation grouping", () => {
  it("classifies each measured revert aspect into exactly one user-facing group", () => {
    expect(groupForEffect(effect("t", ["content"], "restored-from-base"))).toBe("discardContent");
    expect(groupForEffect(effect("t", ["content", "properties"], "restored-from-base"))).toBe("discardContent");
    expect(groupForEffect(effect("t", ["properties"], "none"))).toBe("discardProperties");
    expect(groupForEffect(effect("t", ["properties"], "restored-from-base"))).toBe("restoreProperties");
    expect(groupForEffect(effect("t", ["schedule-add"], "kept-unversioned"))).toBe("undoAdd");
    expect(groupForEffect(effect("t", ["schedule-copy"], "removed"))).toBe("undoCopy");
    expect(groupForEffect(effect("t", ["schedule-delete"], "restored-from-base"))).toBe("restoreDeleted");
    expect(groupForEffect(effect("t", ["schedule-replace"], "restored-from-base"))).toBe("restoreReplaced");
    expect(groupForEffect(effect("t", ["content", "conflict-state"], "restored-from-base"))).toBe("clearConflict");
    expect(groupForEffect(effect("t", ["schedule-delete", "tree-conflict"], "restored-from-base"))).toBe("treeConflict");
  });

  it("orders groups by how surprising the outcome is and never duplicates a target", () => {
    const groups = groupRevertPlan(plan([
      effect("edited.txt", ["content"], "restored-from-base"),
      effect("newdir", ["schedule-add"], "kept-unversioned", { impliedSubtreeCount: 3 }),
      effect("copydir", ["schedule-copy"], "removed"),
    ]), ["edited.txt", "newdir", "copydir"]);

    expect(groups.map((group) => group.id)).toEqual(["undoCopy", "undoAdd", "discardContent"]);
    expect(groups.flatMap((group) => group.entries.map((entry) => entry.path)))
      .toEqual(["copydir", "newdir", "edited.txt"]);
  });

  it("presents only the outcomes the plan actually carries", () => {
    const groups = groupRevertPlan(plan([effect("edited.txt", ["content"], "restored-from-base")]), [
      "edited.txt",
      "not-in-plan.txt",
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries.map((entry) => entry.path)).toEqual(["edited.txt"]);
  });

  it("names the exclusions instead of silently narrowing a mixed selection", () => {
    const exclusions = revertExclusions(
      plan([effect("keep.txt", ["content"], "restored-from-base")], {
        blockers: [{ code: "revert-obstructed", path: "blocked.txt", relatedPath: "blocked.txt" }],
        notRequested: [{ path: "scratch.txt", reason: "not-versioned" }],
      }),
      ["keep.txt", "blocked.txt", "scratch.txt", "mystery.txt"],
    );

    expect(exclusions).toEqual({
      obstructed: ["blocked.txt"],
      notVersioned: ["scratch.txt"],
      unclassified: ["mystery.txt"],
    });
  });

  it("states the dominant consequence in the primary action label", () => {
    const [copy] = groupRevertPlan(plan([effect("copydir", ["schedule-copy"], "removed")]), ["copydir"]);
    const [add] = groupRevertPlan(plan([effect("newdir", ["schedule-add"], "kept-unversioned")]), ["newdir"]);
    const [edit] = groupRevertPlan(plan([effect("edited.txt", ["content"], "restored-from-base")]), ["edited.txt"]);

    expect(revertPrimaryActionKey([copy!], 3)).toBe("revert.submit.discardAndRemoveCopy");
    expect(revertPrimaryActionKey([add!], 3)).toBe("revert.submit.discardAndUnschedule");
    expect(revertPrimaryActionKey([edit!], 3)).toBe("revert.submit.discard");
    expect(revertPrimaryActionKey([], 0)).toBe("revert.submit.discard");
  });

  it("picks the dedicated singular copy for exactly one item", () => {
    const [edit] = groupRevertPlan(plan([effect("edited.txt", ["content"], "restored-from-base")]), ["edited.txt"]);
    const [add] = groupRevertPlan(plan([effect("newdir", ["schedule-add"], "kept-unversioned")]), ["newdir"]);

    expect(revertPrimaryActionKey([edit!], 1)).toBe("revert.submit.discardOne");
    expect(revertPrimaryActionKey([add!], 1)).toBe("revert.submit.discardAndUnscheduleOne");
    expect(revertTitleKey(1)).toBe("revert.titleOne");
    expect(revertTitleKey(2)).toBe("revert.titleOther");
    expect(revertImpliedSubtreeKey(1)).toBe("revert.impliedSubtreeOne");
    expect(revertImpliedSubtreeKey(4)).toBe("revert.impliedSubtree");
  });
});
