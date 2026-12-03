import { describe, expect, it } from "vitest";
import type { OperationPlan } from "../../shared/operation-plan.js";
import { diffPlanTargets, planTargetPaths } from "../../ui/src/lib/plan-diff.js";

function plan(requested: string[], required: string[] = []): OperationPlan {
  return {
    planId: "plan",
    kind: "commit",
    intentRevision: 1,
    requestedTargets: requested.map((path) => ({ path, kind: "file" as const })),
    requiredTargets: required.map((path) => ({
      path,
      kind: "directory" as const,
      reason: "added-ancestor" as const,
      requiredBy: requested[0] ?? path,
    })),
    effects: [],
    risks: ["writes-repository"],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: "in-task",
  };
}

describe("plan target diff", () => {
  it("unions requested and required targets into one path set", () => {
    expect([...planTargetPaths(plan(["a.txt"], ["Src"]))].sort()).toEqual(["Src", "a.txt"]);
    expect(planTargetPaths(undefined).size).toBe(0);
  });

  it("reports added and removed targets between the reviewed and renewed plans", () => {
    const diff = diffPlanTargets(plan(["a.txt"]), plan(["a.txt"], ["Src"]));
    expect(diff.addedTargets).toEqual(["Src"]);
    expect(diff.removedTargets).toEqual([]);

    const shrunk = diffPlanTargets(plan(["a.txt", "b.txt"]), plan(["a.txt"]));
    expect(shrunk.addedTargets).toEqual([]);
    expect(shrunk.removedTargets).toEqual(["b.txt"]);
  });

  it("reports no diff without a previously reviewed plan", () => {
    expect(diffPlanTargets(undefined, plan(["a.txt"]))).toEqual({
      addedTargets: [],
      removedTargets: [],
    });
    expect(diffPlanTargets(plan(["a.txt"]), undefined)).toEqual({
      addedTargets: [],
      removedTargets: [],
    });
  });

  it("reports no diff for identical plans", () => {
    expect(diffPlanTargets(plan(["a.txt"], ["Src"]), plan(["a.txt"], ["Src"]))).toEqual({
      addedTargets: [],
      removedTargets: [],
    });
  });
});
