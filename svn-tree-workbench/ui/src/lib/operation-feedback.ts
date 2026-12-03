import type { OperationJobState, OperationJobSnapshot } from "../types.js";
import { revertOutcome, revertOutcomeNoticeKey } from "./revert-outcome.js";
import type { MessageKey } from "../i18n/types.js";

export interface OperationJobStatusPresentation {
  icon: string;
  operationKey: MessageKey;
  stateKey: MessageKey;
  tone: "running" | "succeeded" | "failed" | "cancelled";
}

export const CANCEL_ACTION_ICON = "cancel";
export const CANCELLED_STATUS_ICON = CANCEL_ACTION_ICON;

/** Presentation precedence only; never treats a refresh as proof of a remote commit. */
/**
 * `initialConflicts` is how many conflicts the operation itself reported; the
 * heading says "still" only once some of those have been resolved.
 */
export function presentJobFeedback(job: OperationJobSnapshot, verification: "running" | "scanning" | "complete" | "partial", conflicts: number, initialConflicts?: number): { key?: MessageKey; inspect: boolean; icon?: string; params?: Record<string, number> } {
  if (job.remoteOutcomeNeedsVerification) return { key: "operationProgress.remoteOutcomeUnknown", inspect: true, icon: "warning" };
  const revert = revertOutcome(job);
  if (revert && revert.state !== "complete") return { key: revertOutcomeNoticeKey(revert), inspect: true, icon: "warning", params: { count: revert.completedTargets.length, unresolved: revert.unsettledTargets.length } };
  if (job.resultMayBePartial || job.result?.outcome?.verificationState === "partial") return { key: "operationProgress.partialWorkingCopy", inspect: true, icon: "warning" };
  if (verification === "partial") return { key: "operationProgress.scanStatusIncomplete", inspect: true, icon: "warning" };
  if (conflicts > 0 && verification === "complete") {
    const someResolved = initialConflicts !== undefined && conflicts < initialConflicts;
    return { key: someResolved ? "feedback.conflictsRemain" : "feedback.conflictsPending", inspect: false, icon: "warning" };
  }
  if (job.state === "failed" || job.state === "cancelled") return { inspect: false };
  if (verification === "scanning") return { key: "operationProgress.verifying", inspect: false, icon: "clock" };
  return { inspect: false };
}

const JOB_STATE_PRESENTATION: Readonly<Record<OperationJobState, Omit<OperationJobStatusPresentation, "operationKey">>> = {
  queued: { icon: "loading", stateKey: "job.state.queued", tone: "running" },
  running: { icon: "loading", stateKey: "job.state.running", tone: "running" },
  cancelling: { icon: "loading", stateKey: "job.state.cancelling", tone: "running" },
  succeeded: { icon: "pass-filled", stateKey: "job.state.succeeded", tone: "succeeded" },
  failed: { icon: "error", stateKey: "job.state.failed", tone: "failed" },
  cancelled: { icon: CANCELLED_STATUS_ICON, stateKey: "job.state.cancelled", tone: "cancelled" },
};

const ACTIVE_JOB_KIND_ICONS: Readonly<Record<string, string>> = {
  checkout: "checkout",
  update: "cloud-download",
  commit: "commit-upload",
  add: "diff-added",
  lock: "lock",
  unlock: "unlock",
  cleanup: "cleanup",
  resolve: "pass-filled",
  revert: "discard",
  ignore: "exclude",
  delete: "trash",
  move: "move",
  rename: "edit",
  switch: "arrow-swap",
  relocate: "link-external",
  branch: "branch-tag",
  tag: "tag",
  merge: "merge-revisions",
  "property-set": "properties",
  "property-delete": "trash",
  "patch-apply": "diff",
  "automation-script": "terminal-powershell",
};

const JOB_KIND_MESSAGE_KEYS: Readonly<Record<string, MessageKey>> = {
  checkout: "job.kind.checkout",
  update: "job.kind.update",
  commit: "job.kind.commit",
  add: "job.kind.add",
  lock: "job.kind.lock",
  unlock: "job.kind.unlock",
  cleanup: "job.kind.cleanup",
  resolve: "job.kind.resolve",
  revert: "job.kind.revert",
  ignore: "job.kind.ignore",
  delete: "job.kind.delete",
  move: "job.kind.move",
  rename: "job.kind.rename",
  switch: "job.kind.switch",
  relocate: "job.kind.relocate",
  branch: "job.kind.branch",
  tag: "job.kind.tag",
  merge: "job.kind.merge",
  "property-set": "job.kind.propertySet",
  "property-delete": "job.kind.propertyDelete",
  "patch-apply": "job.kind.patchApply",
  "automation-script": "job.kind.automationScript",
};

export function operationLabelKey(kind: string): MessageKey {
  return JOB_KIND_MESSAGE_KEYS[kind] ?? "job.kind.unknown";
}

export function operationJobHeaderIcon(kind: string, state: OperationJobState): string {
  if (JOB_STATE_PRESENTATION[state]!.tone !== "running") {
    return JOB_STATE_PRESENTATION[state]!.icon;
  }
  return ACTIVE_JOB_KIND_ICONS[kind] ?? JOB_STATE_PRESENTATION[state]!.icon;
}

export function operationJobStatusPresentation(
  kind: string,
  state: OperationJobState,
): OperationJobStatusPresentation {
  const presentation = JOB_STATE_PRESENTATION[state]!;
  return {
    icon: presentation.icon,
    operationKey: operationLabelKey(kind),
    stateKey: presentation.stateKey,
    tone: presentation.tone,
  };
}
