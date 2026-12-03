import type { OperationPlanKind, OperationPresentationKind } from "./operation-presentation.js";
import type { RecoveryAssessment, RecoveryCapability } from "./recovery.js";

// Reuse the presentation kind enum so plan kinds cannot drift from the
// operations the workbench can present.
export type { OperationPlanKind };

// Server-side, per-session monotonic plan version of one intent; recompiling
// the same intent increments it. This is NOT the UI-side draft revision
// (commitDraftRevision): the draft tracks user edits, the intent revision
// tracks server compilations — keep them separate.
export type IntentRevision = number;

// scope-relative POSIX path.
export interface PlannedTarget {
  path: string;
  kind: "file" | "directory";
}

// A target the user explicitly selected.
export interface RequestedTarget extends PlannedTarget {}

export type RequiredTargetReason = "added-ancestor" | "deletion-root" | "copy-root";

// A target the planner added to keep the operation safe, with the requested
// path that pulled it in.
export interface RequiredTarget extends PlannedTarget {
  reason: RequiredTargetReason;
  requiredBy: string;
}

export type OperationEffectKind =
  | "content-write"
  | "property-write"
  | "schedule-add"
  | "schedule-delete"
  | "structure"
  | "remote-revision";
export type OperationEffectScope = "working-copy" | "repository";

// per-effect revert semantics, classified from the measured SVN
// 1.14.5 behavior pinned in tests/integration/revert-semantics.test.ts.
export type RevertAspect =
  | "content"
  | "properties"
  | "schedule-add"
  | "schedule-copy"
  | "schedule-delete"
  | "schedule-replace"
  | "conflict-state"
  | "tree-conflict";
export type RevertLocalFileOutcome =
  | "restored-from-base"
  | "kept-unversioned"
  | "removed"
  | "none";

export interface PlannedEffectRevert {
  aspects: readonly RevertAspect[];
  localFile: RevertLocalFileOutcome;
  /** An unversioned file sits at a deleted path; SVN would silently overwrite it. */
  obstructedBy?: string;
  /** The other end of a move that is not part of this plan. */
  moveCounterpart?: string;
  /** Scheduled descendants of a plainly added directory, enumerated from status. */
  impliedSubtreeCount?: number;
}

export interface PlannedEffect {
  target: string;
  kind: OperationEffectKind;
  scope: OperationEffectScope;
  appliesTo: "node" | "subtree";
  /** Present only on revert plans. */
  revert?: PlannedEffectRevert;
}

export type OperationBlockerCode =
  | "deleted-ancestor-not-selected"
  | "copied-directory-partial-selection"
  | "revert-obstructed";

export interface OperationBlocker {
  code: OperationBlockerCode;
  path: string;
  relatedPath: string;
}

export type OperationRiskFactor =
  | "discards-uncommitted-content"
  | "writes-repository"
  | "affects-subtree"
  | "crosses-owner"
  | "no-verified-recovery";
export type { RecoveryCapability };
export type EffectCoverage = "complete" | "bounded-scope" | "incomplete";
export type ConfirmationTier = "in-task" | "consequence";

export type NotRequestedReason = "not-versioned";

// A selected path the plan deliberately excludes, shown to the user instead
// of silently dropping it.
export interface NotRequestedTarget {
  path: string;
  reason: NotRequestedReason;
}

// A plan carries no execution credentials, state fingerprints, or command
// arguments; those stay in the server-side Stored* preview records.
export interface OperationPlan {
  planId: string; // = previewId; there is no second ID space
  kind: OperationPlanKind;
  intentRevision: IntentRevision;
  requestedTargets: readonly RequestedTarget[];
  requiredTargets: readonly RequiredTarget[];
  effects: readonly PlannedEffect[];
  risks: readonly OperationRiskFactor[]; // computed server-side only
  blockers: readonly OperationBlocker[];
  /** Selected paths excluded from the plan, with the reason; omitted when empty. */
  notRequested?: readonly NotRequestedTarget[];
  recovery: RecoveryCapability;
  /**
   * Which targets an independent local copy can still protect, and why the
   * rest cannot be protected. Present on plans whose targets can be
   * captured; absent means no byte copy is offered for this plan.
   */
  recoveryAssessment?: RecoveryAssessment;
  effectCoverage: EffectCoverage;
  confirmationTier: ConfirmationTier; // derived from risks; the server is authoritative
}

export interface OperationOutcome {
  planId: string;
  commandState: "succeeded" | "failed" | "cancelled" | "unknown";
  verificationState: "pending" | "complete" | "partial";
  completedTargets: readonly string[];
  unresolvedTargets: readonly string[];
}

export function deriveConfirmationTier(risks: readonly OperationRiskFactor[]): ConfirmationTier {
  return risks.some((risk) =>
    risk === "discards-uncommitted-content" || risk === "crosses-owner" || risk === "affects-subtree")
    ? "consequence"
    : "in-task";
}
