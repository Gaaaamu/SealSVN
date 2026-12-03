import type { OperationPlan } from "../../../shared/operation-plan.js";
import type { MessageKey } from "../i18n/types";

/**
 * the pre-execution statement about what SealSVN will protect.
 *
 * It is derived from the plan's own recovery assessment rather than from the
 * operation name, so a revert that cannot be recovered says so before the
 * command runs instead of promising a copy it will not take.
 */
export interface RecoveryNote {
  tone: "warning" | "info";
  key: MessageKey;
  params: Record<string, string | number>;
}

/** The record-level label for a capability, used after the operation ran. */
const RESTORE_LABEL: Readonly<Record<string, MessageKey>> = {
  none: "recovery.restore.none",
  "export-only": "recovery.restore.exportOnly",
  content: "recovery.restore.content",
  "verified-reverse": "recovery.restore.verifiedReverse",
};

export function recoveryRestoreLabelKey(capability: string): MessageKey {
  return RESTORE_LABEL[capability] ?? "recovery.restore.none";
}

export function recoveryNote(plan: OperationPlan | undefined): RecoveryNote | undefined {
  const assessment = plan?.recoveryAssessment;
  if (!plan || !assessment) return undefined;
  const total = assessment.capturedTargets.length + assessment.notCaptured.length;
  if (assessment.capturedTargets.length === 0) {
    return { tone: "warning", key: "recovery.note.none", params: {} };
  }
  return assessment.notCaptured.length === 0
    ? {
        tone: "info",
        key: "recovery.note.content",
        params: { count: assessment.capturedTargets.length },
      }
    : {
        tone: "warning",
        key: "recovery.note.contentSome",
        params: { count: assessment.capturedTargets.length, total },
      };
}
