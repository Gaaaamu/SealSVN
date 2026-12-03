import type { ConflictInventory, ConflictTarget } from "../types.js";
import { compareCaseInsensitiveText } from "./text-sort.js";

function conflictKey(target: ConflictTarget): string {
  return `${target.owner.kind}\0${target.owner.path}\0${target.path}`;
}

function currentTarget(target: ConflictTarget): ConflictTarget {
  const { stale: _stale, ...current } = target;
  return current;
}

/**
 * A partial scan can prove that newly returned entries are current, but it
 * cannot prove that an omitted conflict was resolved. Keep the last-known
 * entries until a complete scan replaces the inventory.
 */
export function mergeConflictInventory(
  previous: ConflictInventory | undefined,
  next: ConflictInventory,
): ConflictInventory {
  const current = next.conflicts.map(currentTarget);
  if (next.state === "complete" || !previous) {
    return { ...next, conflicts: current };
  }

  const merged = new Map(current.map((target) => [conflictKey(target), target]));
  for (const target of previous.conflicts) {
    const key = conflictKey(target);
    if (!merged.has(key)) merged.set(key, { ...target, stale: true });
  }
  return {
    ...next,
    conflicts: [...merged.values()].sort((left, right) => compareCaseInsensitiveText(left.path, right.path)),
  };
}
