import type { OperationPlan, PlannedEffect } from "../../../shared/operation-plan.js";

export type RevertGroupId =
  | "treeConflict"
  | "restoreReplaced"
  | "undoCopy"
  | "restoreDeleted"
  | "undoAdd"
  | "clearConflict"
  | "discardProperties"
  | "restoreProperties"
  | "discardContent";

// Reading order of the dialog: the surprising structural outcomes first, the
// ordinary "your edits go away" group last. Every effect lands in exactly one
// group so the list stays unambiguous, and the order is also the search order
// used by groupForEffect.
const GROUP_ORDER: readonly RevertGroupId[] = [
  "treeConflict",
  "restoreReplaced",
  "undoCopy",
  "restoreDeleted",
  "undoAdd",
  "clearConflict",
  "discardProperties",
  "restoreProperties",
  "discardContent",
];

export function groupForEffect(effect: PlannedEffect): RevertGroupId {
  const revert = effect.revert;
  const aspects = revert?.aspects ?? [];
  if (aspects.includes("tree-conflict")) return "treeConflict";
  if (aspects.includes("schedule-replace")) return "restoreReplaced";
  if (aspects.includes("schedule-copy")) return "undoCopy";
  if (aspects.includes("schedule-delete")) return "restoreDeleted";
  if (aspects.includes("schedule-add")) return "undoAdd";
  if (aspects.includes("conflict-state")) return "clearConflict";
  if (aspects.includes("content")) return "discardContent";
  if (aspects.includes("properties")) {
    // A restored file that also carries a property change is presented as the
    // property outcome; the file outcome is stated per row by localFile.
    return revert?.localFile === "restored-from-base" ? "restoreProperties" : "discardProperties";
  }
  // Unclassified revert effects stay visible instead of disappearing.
  return "discardContent";
}

export interface RevertGroupEntry {
  path: string;
  effect: PlannedEffect;
}

export interface RevertGroup {
  id: RevertGroupId;
  entries: RevertGroupEntry[];
}

/**
 * Groups a revert plan by user-facing consequence. The plan's effects are the
 * single source of truth: a target with no effect is not presented as an
 * outcome the revert would produce.
 */
export function groupRevertPlan(plan: OperationPlan | undefined, paths: readonly string[]): RevertGroup[] {
  const effectsByPath = new Map<string, PlannedEffect>();
  for (const effect of plan?.effects ?? []) {
    if (effect.revert && !effectsByPath.has(effect.target)) effectsByPath.set(effect.target, effect);
  }
  const grouped = new Map<RevertGroupId, RevertGroupEntry[]>();
  for (const path of paths) {
    const effect = effectsByPath.get(path);
    if (!effect) continue;
    const id = groupForEffect(effect);
    const entries = grouped.get(id) ?? [];
    entries.push({ path, effect });
    grouped.set(id, entries);
  }
  return GROUP_ORDER.flatMap((id) => {
    const entries = grouped.get(id);
    return entries && entries.length > 0 ? [{ id, entries }] : [];
  });
}

export interface RevertExclusions {
  obstructed: string[];
  notVersioned: string[];
  unclassified: string[];
}

/**
 * Lists what the confirmed revert will NOT do, so a mixed selection is never
 * silently narrowed. Obstructed targets and non-versioned selections come from
 * the plan; a target the plan carries no effect for is called out separately
 * instead of being folded into a group that would overstate the outcome.
 */
export function revertExclusions(plan: OperationPlan | undefined, paths: readonly string[]): RevertExclusions {
  const obstructed = (plan?.blockers ?? [])
    .filter((blocker) => blocker.code === "revert-obstructed")
    .map((blocker) => blocker.path);
  const notVersioned = (plan?.notRequested ?? [])
    .filter((target) => target.reason === "not-versioned")
    .map((target) => target.path);
  const covered = new Set([
    ...(plan?.effects ?? []).filter((effect) => effect.revert).map((effect) => effect.target),
    ...obstructed,
    ...notVersioned,
  ]);
  const unclassified = paths.filter((path) => !covered.has(path));
  return { obstructed, notVersioned, unclassified };
}

// The confirmation button states the dominant consequence instead of saying
// "run": undoing scheduled work is a different promise from discarding edits.
const PRIMARY_ACTION_BY_GROUP: Readonly<Record<RevertGroupId, string>> = {
  treeConflict: "revert.submit.restore",
  restoreReplaced: "revert.submit.restore",
  restoreDeleted: "revert.submit.restore",
  undoCopy: "revert.submit.discardAndRemoveCopy",
  undoAdd: "revert.submit.discardAndUnschedule",
  clearConflict: "revert.submit.discardAndClearConflict",
  discardProperties: "revert.submit.discardProperties",
  restoreProperties: "revert.submit.restoreProperties",
  discardContent: "revert.submit.discard",
};

/** The i18n key, not a translated string: the caller owns localization. */
export function revertPrimaryActionKey(groups: readonly RevertGroup[], count: number): string {
  const first = groups[0];
  const key = first ? PRIMARY_ACTION_BY_GROUP[first.id] : "revert.submit.discard";
  // The catalog keeps a dedicated singular form because "Discard 1 local
  // change" reads as broken copy in both shipped locales.
  return count === 1 ? `${key}One` : key;
}

/** Same contract for the per-directory descendant count. */
export function revertImpliedSubtreeKey(count: number): string {
  return count === 1 ? "revert.impliedSubtreeOne" : "revert.impliedSubtree";
}

/** Same contract for the task heading. */
export function revertTitleKey(count: number): string {
  return count === 1 ? "revert.titleOne" : "revert.titleOther";
}
