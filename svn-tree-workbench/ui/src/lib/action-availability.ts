import type { StatusItem } from "../types";

export type ActionAvailabilityKind = "commit" | "revert" | "add";

export type ActionAvailabilityBlockReason = "versioned-required" | "unversioned-required" | "conflict-resolution-required";

export interface ActionAvailabilityBlock {
  reason: ActionAvailabilityBlockReason;
  paths: string[];
}

export interface ActionAvailability {
  /**
   * True when the action can run for at least one selected path. Commit and Add
   * keep the stricter all-or-nothing reading, because a commit cannot partially
   * accept a selection; revert is deliberately partial, so a mixed selection
   * stays available and the blocked paths are reported instead of disabling the
   * whole action.
   */
  available: boolean;
  blocked: ActionAvailabilityBlock[];
}

/** Text, property and tree conflicts all make SVN abort a commit (E155015). */
export function isConflictedStatusItem(item: StatusItem): boolean {
  return item.itemStatus === "conflicted" || item.propertyStatus === "conflicted" || item.treeConflicted;
}

function blocksFor(kind: ActionAvailabilityKind, item: StatusItem): boolean {
  return kind === "add"
    ? item.itemStatus !== "unversioned"
    : !item.isVersioned || item.itemStatus === "unversioned";
}

// Mirrors the server-side guards so the UI explains a block instead of silently
// dropping paths from the request:
// - commit / revert reject unversioned targets (svn-service commit and revert
//   planners: "Unversioned paths must be added to SVN before commit" and
//   "Only versioned changed paths can be reverted");
// - Add to SVN accepts unversioned paths only (unversioned-tree.ts);
// - commit refuses conflicted targets: SVN aborts with "remains in conflict"
//   (E155015) before anything reaches the repository.
export function resolveActionAvailability(
  kind: ActionAvailabilityKind,
  items: readonly StatusItem[],
): ActionAvailability {
  if (items.length === 0) return { available: false, blocked: [] };
  const blockedPaths = items.filter((item) => blocksFor(kind, item)).map((item) => item.path);
  const conflictedPaths = kind === "commit" ? items.filter(isConflictedStatusItem).map((item) => item.path) : [];
  if (blockedPaths.length === 0 && conflictedPaths.length === 0) return { available: true, blocked: [] };
  const blocked: ActionAvailabilityBlock[] = [];
  if (conflictedPaths.length) blocked.push({ reason: "conflict-resolution-required", paths: conflictedPaths });
  if (blockedPaths.length) {
    blocked.push({ reason: kind === "add" ? "unversioned-required" : "versioned-required", paths: blockedPaths });
  }
  const eligible = items.length - blockedPaths.length;
  return { available: kind === "revert" ? eligible > 0 : false, blocked };
}
