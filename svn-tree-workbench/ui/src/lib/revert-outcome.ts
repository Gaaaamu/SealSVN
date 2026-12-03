import type { MessageKey } from "../i18n/types.js";
import type { OperationJobSnapshot } from "../types.js";
import type { OperationOutcome, RecoveryCapability } from "../../../shared/operation-plan.js";

export interface RevertOutcome {
  /** What the workbench can vouch for and what it cannot. */
  state: "complete" | "partial" | "cancelled" | "failed";
  /** Targets verified to have reached their intended state. */
  completedTargets: readonly string[];
  /** Everything the workbench could not verify, including targets never run. */
  unsettledTargets: readonly string[];
  /** The recovery capability recorded for the executed plan. */
  recovery: RecoveryCapability;
}

/**
 * Reads a revert job's own outcome instead of inferring one from the job state.
 * A revert is the one operation that can genuinely finish part of its target
 * list, so "the job succeeded" and "these paths are restored" are different
 * statements and only the outcome may carry the second one.
 */
export function revertOutcome(job: OperationJobSnapshot): RevertOutcome | undefined {
  const result = job.result;
  if (!result || result.kind !== "revert") return undefined;
  const paths = result.paths ?? [];
  const outcome: OperationOutcome | undefined = result.outcome;
  const recovery: RecoveryCapability = result.recovery ?? "none";
  if (!outcome) {
    // A terminal job with no recorded outcome cannot be vouched for.
    return { state: "partial", completedTargets: [], unsettledTargets: paths, recovery };
  }
  if (outcome.commandState === "cancelled") {
    return {
      state: "cancelled",
      completedTargets: outcome.completedTargets,
      unsettledTargets: unsettledTargets(paths, outcome),
      recovery,
    };
  }
  if (job.state !== "succeeded" || outcome.commandState === "failed") {
    return {
      state: "failed",
      completedTargets: outcome.completedTargets,
      unsettledTargets: unsettledTargets(paths, outcome),
      recovery,
    };
  }
  return {
    state: outcome.verificationState === "complete" ? "complete" : "partial",
    completedTargets: outcome.completedTargets,
    unsettledTargets: unsettledTargets(paths, outcome),
    recovery,
  };
}

function unsettledTargets(
  paths: readonly string[],
  outcome: OperationOutcome,
): readonly string[] {
  if (outcome.unresolvedTargets.length > 0) return outcome.unresolvedTargets;
  const resolved = new Set(outcome.completedTargets);
  return paths.filter((path) => !resolved.has(path));
}

export function revertOutcomeNoticeKey(outcome: RevertOutcome): MessageKey {
  switch (outcome.state) {
    case "complete":
      return "job.revert.completed";
    case "partial":
      return "job.revert.partial";
    case "cancelled":
      return "job.revert.cancelled";
    default:
      return "job.revert.failed";
  }
}

/** A cancelled revert explains itself; the other states keep the job's text. */
export function revertOutcomeTone(outcome: RevertOutcome): "success" | "error" {
  return outcome.state === "complete" ? "success" : "error";
}
