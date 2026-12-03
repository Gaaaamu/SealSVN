/**
 * bounded local recovery capability.
 *
 * The workbench may only promise what it can prove. These tiers are the shared
 * vocabulary for that promise: a plan states which tier its targets reach, the
 * confirmation surface labels itself from that tier, and the execution result
 * reports the tier it really reached.
 *
 * V1 deliberately stops at `content`: an independent byte copy of the local
 * file (plus its original property values) can be captured, verified, listed,
 * exported, and restored under a new confirmation. Scheduling structure
 * (`schedule-add`, `schedule-copy`, `schedule-replace`, tree conflicts) and
 * `.svn` administration are outside it, so those targets keep the `none` tier
 * and the interface says "cannot be restored" instead of implying an undo.
 */

/** What a recorded recovery can actually do for the targets it covers. */
export type RecoveryCapability =
  /** No verified way back; the interface must say the change is discarded. */
  | "none"
  /** Bytes were captured and can be exported, but automatic restore is not offered. */
  | "export-only"
  /** Original bytes and original property values of ordinary versioned files. */
  | "content"
  /** A measured reverse operation, verified end to end. Not reached in V1. */
  | "verified-reverse";

/** What the workbench will do with one capturable target. */
export type RecoveryCaptureMode =
  /** Local bytes only; the target's versioned properties are unchanged. */
  | "content-only"
  /** Local bytes and the original values of every locally changed property. */
  | "content-and-properties"
  /** Original property values only; the file content is unmodified. */
  | "properties-only";

/** Why a target cannot be captured, in terms the interface can explain. */
export type RecoveryUnsupportedReason =
  /** The local file is already gone (deleted or missing), so there is nothing to copy. */
  | "absent-source"
  /** A scheduling change (`add`/`copy`/`replace`); reverting it is not a content restore. */
  | "schedule-change"
  /** Directory structure, tree conflict, or other non-content effect. */
  | "structural-change"
  /** The path could not be read safely (locked, unreadable, reparse point, too large). */
  | "unreadable-source";

export interface RecoveryNotCapturedTarget {
  path: string;
  reason: RecoveryUnsupportedReason;
}

export interface RecoveryAssessment {
  /** The strongest promise that holds for every target the plan will change. */
  capability: RecoveryCapability;
  /** Scope-relative paths whose original state will be copied before the write. */
  capturedTargets: readonly string[];
  /** What will be copied for each captured path. */
  captureModes: Readonly<Record<string, RecoveryCaptureMode>>;
  /** Targets the plan changes but cannot protect, each with its reason. */
  notCaptured: readonly RecoveryNotCapturedTarget[];
  /** True only when at least one target is captured and a restore can be offered. */
  restorable: boolean;
}

/** The aspects `PlannedEffect.revert` can carry, repeated here so this module
 * stays independent of the plan shape that consumes it. */
export type RevertRecoveryAspect =
  | "content"
  | "properties"
  | "schedule-add"
  | "schedule-copy"
  | "schedule-delete"
  | "schedule-replace"
  | "conflict-state"
  | "tree-conflict";

export interface RevertRecoveryEffect {
  kind: "content-write" | "property-write" | "schedule-add" | "schedule-delete" | "structure" | "remote-revision";
  revert?: {
    aspects: readonly RevertRecoveryAspect[];
    localFile: "restored-from-base" | "kept-unversioned" | "removed" | "none";
    obstructedBy?: string;
  };
}

export interface RevertRecoveryTarget {
  path: string;
  kind: "file" | "directory";
  effects: readonly RevertRecoveryEffect[];
}

const EMPTY_ASSESSMENT: RecoveryAssessment = Object.freeze({
  capability: "none",
  capturedTargets: [],
  captureModes: {},
  notCaptured: [],
  restorable: false,
});

/**
 * Classifies one revert target without touching the filesystem. The caller
 * already knows the measured revert outcome (`PlannedEffect.revert`), so the
 * decision here is purely "can an independent byte copy of this target still
 * be meaningful", which keeps preview latency independent of file size.
 */
function assessTarget(target: RevertRecoveryTarget): {
  captured: RecoveryCaptureMode | undefined;
  notCaptured: RecoveryUnsupportedReason | undefined;
} {
  const reverts = target.effects.flatMap((effect) => (effect.revert ? [effect.revert] : []));
  const aspects = new Set(reverts.flatMap((revert) => [...revert.aspects]));

  // A tree conflict changes structure, not just content, and SVN will not
  // restore the local file from BASE, so a byte copy cannot stand in for it.
  // It is checked before the scheduling outcomes because a tree-conflicted
  // directory is also scheduled for deletion, and the structural loss is the
  // more accurate explanation of why nothing can be protected.
  if (aspects.has("tree-conflict")) {
    return { captured: undefined, notCaptured: "structural-change" };
  }
  // Scheduling outcomes come next because they explain the loss honestly for
  // files and directories alike: SVN restores a deleted or missing node from
  // BASE, so the local bytes are already gone before the command runs.
  if (aspects.has("schedule-delete")) {
    return { captured: undefined, notCaptured: "absent-source" };
  }
  // A copy or replacement swaps the node; reverting it is a scheduling change.
  if (aspects.has("schedule-copy") || aspects.has("schedule-replace")) {
    return { captured: undefined, notCaptured: "schedule-change" };
  }
  // A plain addition keeps its local file as unversioned, so the bytes survive
  // the revert by themselves; nothing needs to be copied.
  if (aspects.has("schedule-add")) {
    return { captured: undefined, notCaptured: "schedule-change" };
  }
  // A directory is only ever changed in ways above: status cannot enumerate
  // the content a subtree revert consumes, so no single byte copy covers it.
  if (target.kind === "directory") {
    return { captured: undefined, notCaptured: "structural-change" };
  }
  if (aspects.has("content")) {
    return { captured: aspects.has("properties") ? "content-and-properties" : "content-only", notCaptured: undefined };
  }
  // A property-only change still needs the file read once for its identity
  // fingerprint, so the same copy protects both halves of the target.
  if (aspects.has("properties")) {
    return { captured: "content-and-properties", notCaptured: undefined };
  }
  return { captured: undefined, notCaptured: "structural-change" };
}

export function assessRevertRecovery(targets: readonly RevertRecoveryTarget[]): RecoveryAssessment {
  if (targets.length === 0) return EMPTY_ASSESSMENT;

  const capturedTargets: string[] = [];
  const captureModes: Record<string, RecoveryCaptureMode> = {};
  const notCaptured: RecoveryNotCapturedTarget[] = [];

  for (const target of targets) {
    const { captured, notCaptured: reason } = assessTarget(target);
    if (captured !== undefined) {
      capturedTargets.push(target.path);
      captureModes[target.path] = captured;
      continue;
    }
    if (reason !== undefined) notCaptured.push({ path: target.path, reason });
  }

  capturedTargets.sort();
  notCaptured.sort((left, right) => left.path.localeCompare(right.path, "en-US"));

  return {
    // V1 tops out at a verified content copy: it never claims a full undo.
    capability: capturedTargets.length > 0 ? "content" : "none",
    capturedTargets,
    captureModes,
    notCaptured,
    restorable: capturedTargets.length > 0,
  };
}

/** Normalizes any surface-level capability value into the shared tier set. */
export function recoveryCapabilityOf(value: RecoveryCapability): RecoveryCapability {
  return value;
}

/**
 * The catalog key that describes what a recorded recovery can do. Keeping this
 * mapping here stops any surface from inventing a stronger phrase than the
 * capability it actually holds.
 */
export function recoveryRestoreLabelKey(capability: RecoveryCapability): string {
  switch (capability) {
    case "export-only":
      return "recovery.restore.exportOnly";
    case "content":
      return "recovery.restore.content";
    case "verified-reverse":
      return "recovery.restore.verifiedReverse";
    default:
      return "recovery.restore.none";
  }
}

/** The catalog key that explains why a target reached no capability. */
export function recoveryUnsupportedReasonKey(reason: RecoveryUnsupportedReason): string {
  switch (reason) {
    case "absent-source":
      return "recovery.unsupported.absentSource";
    case "schedule-change":
      return "recovery.unsupported.scheduleChange";
    case "structural-change":
      return "recovery.unsupported.structuralChange";
    default:
      return "recovery.unsupported.unreadableSource";
  }
}
