import type { OperationPlan, PlannedEffect } from "../../shared/operation-plan.js";
import {
  assessRevertRecovery,
  type RecoveryAssessment,
  type RecoveryCaptureMode,
} from "../../shared/recovery.js";
import type { StatusItem } from "./types.js";

/**
 * one place that decides which revert targets get an
 * independent copy.
 *
 * The planner uses it to state the plan's promise at preview time; the executor
 * uses it again on the freshly read status to decide what to copy before the
 * destructive command runs. Both call the same function, so the preview can
 * never promise a capability the execution path does not implement.
 */

export interface RevertCaptureTargetPlan {
  /** Scope-relative POSIX path. */
  path: string;
  kind: "file" | "directory";
  captureMode: RecoveryCaptureMode;
  /**
   * True when the working copy reports a property difference for this target,
   * so the executor has to read the local values before the revert discards
   * them. `svn status --xml` reports *that* properties differ, not which ones,
   * so every local property is read; the restore step only writes back the ones
   * that exist at BASE.
   */
  readProperties: boolean;
}

export interface RevertRecoveryPlan {
  assessment: RecoveryAssessment;
  captureTargets: RevertCaptureTargetPlan[];
}

export function planRevertRecovery(args: {
  items: readonly StatusItem[];
  effects: readonly PlannedEffect[];
  paths: readonly string[];
}): RevertRecoveryPlan {
  const byPath = new Map(args.items.map((item) => [item.path, item]));
  const wanted = new Set(args.paths);
  // A target can carry several effects (content plus properties); group them so
  // the classification sees every aspect of the same path at once.
  const grouped = new Map<string, PlannedEffect[]>();
  for (const effect of args.effects) {
    if (!effect.revert) continue;
    if (wanted.size > 0 && !wanted.has(effect.target)) continue;
    const group = grouped.get(effect.target);
    if (group) group.push(effect);
    else grouped.set(effect.target, [effect]);
  }

  const assessment = assessRevertRecovery([...grouped.values()].map((effects) => {
    const item = byPath.get(effects[0]!.target);
    return {
      path: effects[0]!.target,
      kind: (item?.isDirectory ? "directory" : "file") as "file" | "directory",
      effects,
    };
  }));

  const captureTargets = assessment.capturedTargets.map((path) => {
    const item = byPath.get(path);
    return {
      path,
      kind: (item?.isDirectory ? "directory" : "file") as "file" | "directory",
      captureMode: assessment.captureModes[path] ?? "content-only",
      readProperties: item !== undefined && item.propertyStatus !== "none" && item.propertyStatus !== "normal",
    };
  });

  return { assessment, captureTargets };
}

/** The plan's own recovery assessment, or an empty one when it has none. */
export function recoveryAssessmentOf(plan: OperationPlan | undefined): RecoveryAssessment | undefined {
  return plan?.recoveryAssessment;
}
