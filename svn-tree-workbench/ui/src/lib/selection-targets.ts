import type { StatusItem } from "../types.js";

/**
 * The exact paths each selection-scoped SVN action would target for one change
 * area selection. The staging toolbar menu, the row context menu and the
 * application menu all resolve their targets through this one derivation, so
 * the same visible∩selected snapshot is read identically everywhere.
 */
export interface SelectionActionTargets {
  /** Versioned paths: Delete, Move, Rename, Switch, Unlock. */
  versioned: string[];
  /** Versioned, non-directory, not added/deleted/missing/conflicted: Lock. */
  lockable: string[];
  /** Content, property or tree conflicts: Resolve. */
  conflicted: string[];
  /** Unversioned paths: Ignore. */
  unversioned: string[];
}

export const EMPTY_SELECTION_ACTION_TARGETS: SelectionActionTargets = Object.freeze({
  versioned: [],
  lockable: [],
  conflicted: [],
  unversioned: [],
});

const LOCKABLE_BLOCKED_STATUSES = ["added", "deleted", "missing", "conflicted"];

export function selectionActionTargets(items: readonly StatusItem[]): SelectionActionTargets {
  return {
    versioned: items.filter((item) => item.isVersioned).map((item) => item.path),
    lockable: items
      .filter((item) => item.isVersioned
        && !item.isDirectory
        && !LOCKABLE_BLOCKED_STATUSES.includes(item.itemStatus))
      .map((item) => item.path),
    conflicted: items
      .filter((item) => item.itemStatus === "conflicted"
        || item.propertyStatus === "conflicted"
        || item.treeConflicted)
      .map((item) => item.path),
    unversioned: items.filter((item) => !item.isVersioned).map((item) => item.path),
  };
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sameSelectionActionTargets(
  left: SelectionActionTargets,
  right: SelectionActionTargets,
): boolean {
  return samePaths(left.versioned, right.versioned)
    && samePaths(left.lockable, right.lockable)
    && samePaths(left.conflicted, right.conflicted)
    && samePaths(left.unversioned, right.unversioned);
}
