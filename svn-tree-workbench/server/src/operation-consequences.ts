import {
  deriveConfirmationTier,
  type EffectCoverage,
  type IntentRevision,
  type OperationPlan,
  type OperationRiskFactor,
  type PlannedEffect,
} from "../../shared/operation-plan.js";
import type { OperationPlanKind } from "../../shared/operation-presentation.js";

/**
 * the declared consequences of every write the workbench offers.
 *
 * `OperationDialogs` used to decide "is this destructive?" from the operation
 * name, which is exactly the blanket judgement the declared consequences replaced for commit and
 * revert. This table is that decision, per operation, expressed in the same
 * vocabulary the server already uses for its measured plans: effects carry a
 * kind and a scope, and the confirmation tier is derived from the risks rather
 * than authored next to them.
 *
 * Three questions get a separate answer per operation, because they are
 * genuinely different promises:
 *   - does it write the repository now, or only change the working copy?
 *   - does it discard local content, and can that content be recovered?
 *   - does it change structure (a subtree, a move, a copy) rather than a node?
 */

export interface OperationConsequence {
  /** Effects the operation always has, whatever the selection is. */
  effects: readonly PlannedEffect[];
  /** Risks that are true for this operation whenever it runs. */
  risks: readonly OperationRiskFactor[];
}

/**
 * A static table, deliberately: these are properties of the SVN operation
 * itself, not of a particular selection. Commands whose effects depend on the
 * selection (commit, revert, conflict resolution, patch) keep their own
 * selection-aware planner instead of being flattened into this table.
 */
const OPERATION_CONSEQUENCES: Readonly<Partial<Record<OperationPlanKind, OperationConsequence>>> = {
  // Remote writes that create or change repository state immediately.
  "property-set": {
    effects: [{ target: ".", kind: "property-write", scope: "repository", appliesTo: "node" }],
    risks: ["writes-repository"],
  },
  "property-delete": {
    effects: [{ target: ".", kind: "property-write", scope: "repository", appliesTo: "node" }],
    risks: ["writes-repository"],
  },
  branch: {
    effects: [{ target: ".", kind: "structure", scope: "repository", appliesTo: "subtree" }],
    risks: ["writes-repository", "affects-subtree"],
  },
  tag: {
    effects: [{ target: ".", kind: "structure", scope: "repository", appliesTo: "subtree" }],
    risks: ["writes-repository", "affects-subtree"],
  },
  merge: {
    effects: [{ target: ".", kind: "content-write", scope: "working-copy", appliesTo: "subtree" }],
    risks: ["affects-subtree", "discards-uncommitted-content"],
  },
  lock: {
    effects: [{ target: ".", kind: "structure", scope: "repository", appliesTo: "node" }],
    risks: ["writes-repository", "crosses-owner"],
  },
  unlock: {
    effects: [{ target: ".", kind: "structure", scope: "repository", appliesTo: "node" }],
    risks: ["writes-repository", "crosses-owner"],
  },  // Local writes: they change the working copy and are committed later.
  add: {
    effects: [{ target: ".", kind: "schedule-add", scope: "working-copy", appliesTo: "node" }],
    // Scheduling an addition discards nothing: the local file stays exactly as
    // it is and only its versioned state changes.
    risks: [],
  },
  delete: {
    effects: [{ target: ".", kind: "schedule-delete", scope: "working-copy", appliesTo: "subtree" }],
    risks: ["discards-uncommitted-content", "affects-subtree", "no-verified-recovery"],
  },
  move: {
    effects: [{ target: ".", kind: "structure", scope: "working-copy", appliesTo: "node" }],
    risks: ["affects-subtree", "no-verified-recovery"],
  },
  rename: {
    effects: [{ target: ".", kind: "structure", scope: "working-copy", appliesTo: "node" }],
    risks: ["no-verified-recovery"],
  },
  resolve: {
    effects: [{ target: ".", kind: "content-write", scope: "working-copy", appliesTo: "node" }],
    risks: ["discards-uncommitted-content", "no-verified-recovery"],
  },
  ignore: {
    effects: [{ target: ".", kind: "property-write", scope: "working-copy", appliesTo: "node" }],
    risks: [],
  },
  switch: {
    effects: [{ target: ".", kind: "content-write", scope: "working-copy", appliesTo: "subtree" }],
    risks: ["affects-subtree", "discards-uncommitted-content"],
  },
  relocate: {
    effects: [{ target: ".", kind: "structure", scope: "working-copy", appliesTo: "node" }],
    risks: [],
  },
  cleanup: {
    effects: [],
    risks: [],
  },
  update: {
    effects: [{ target: ".", kind: "content-write", scope: "working-copy", appliesTo: "subtree" }],
    // The declared product rule is that a clearly scoped Update expresses its
    // intent in one click, with the postflight carrying the review. Update does
    // reach files across the scope, but that is the point of the operation
    // rather than a surprise, so it is not a consequence-tier risk.
    risks: [],
  },
  checkout: {
    effects: [{ target: ".", kind: "content-write", scope: "repository", appliesTo: "subtree" }],
    // A checkout writes only into an empty destination it verified, so it
    // discards nothing; the consequences tier would add friction without
    // protecting anything.
    risks: [],
  },
  "patch-apply": {
    effects: [{ target: ".", kind: "content-write", scope: "working-copy", appliesTo: "node" }],
    risks: ["discards-uncommitted-content", "no-verified-recovery"],
  },
};

export function operationConsequence(kind: OperationPlanKind): OperationConsequence | undefined {
  return OPERATION_CONSEQUENCES[kind];
}

/**
 * Compiles the declared plan for one preview.
 *
 * The targets stay the ones the caller already resolved: this adds the
 * consequence vocabulary, it does not re-derive the selection. `undefined`
 * means the operation has no declared consequence table yet, which is the
 * signal that a caller still needs its own planner — it is never a silent
 * "no effects" claim.
 */
export function compileDeclaredOperationPlan(args: {
  planId: string;
  kind: OperationPlanKind;
  intentRevision: IntentRevision;
  /** The exact scope-relative paths the preview resolved. */
  paths: readonly string[];
  /** Overrides for the cases where the selection changes the consequence. */
  risks?: readonly OperationRiskFactor[];
  effectCoverage?: EffectCoverage;
}): OperationPlan | undefined {
  const declared = OPERATION_CONSEQUENCES[args.kind];
  if (!declared) return undefined;
  const risks = args.risks ?? declared.risks;
  return {
    planId: args.planId,
    kind: args.kind,
    intentRevision: args.intentRevision,
    // The declaration adds the consequence vocabulary; it never re-derives the
    // selection the caller already resolved.
    requestedTargets: args.paths.map((itemPath) => ({ path: itemPath, kind: "file" as const })),
    requiredTargets: [],
    effects: declared.effects,
    risks,
    blockers: [],
    // A declarative plan cannot promise a verified recovery, so it never
    // claims one; the operations that do capture content build their own plan.
    recovery: "none",
    effectCoverage: args.effectCoverage ?? "complete",
    confirmationTier: deriveConfirmationTier(risks),
  };
}
