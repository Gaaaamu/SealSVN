import type { OperationPlan } from "../../../shared/operation-plan.js";

export interface PlanTargetDiff {
  addedTargets: string[];
  removedTargets: string[];
}

export function planTargetPaths(plan: OperationPlan | undefined): Set<string> {
  return new Set([
    ...(plan?.requestedTargets ?? []).map((target) => target.path),
    ...(plan?.requiredTargets ?? []).map((target) => target.path),
  ]);
}

// Stale-preview re-check diff: which target paths the renewed plan
// added or removed relative to the previously reviewed plan. Shared by the
// modal gate and the composer inline confirmation. Without both
// plans there is nothing meaningful to diff.
export function diffPlanTargets(
  previousPlan: OperationPlan | undefined,
  currentPlan: OperationPlan | undefined,
): PlanTargetDiff {
  if (!previousPlan || !currentPlan) return { addedTargets: [], removedTargets: [] };
  const previous = planTargetPaths(previousPlan);
  const current = planTargetPaths(currentPlan);
  return {
    addedTargets: [...current].filter((targetPath) => !previous.has(targetPath)),
    removedTargets: [...previous].filter((targetPath) => !current.has(targetPath)),
  };
}
