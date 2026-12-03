import type { StatusItem, StatusSnapshot } from "../types.js";
import { selectTreePaths } from "./tree.js";

function parentPath(itemPath: string): string {
  const index = itemPath.lastIndexOf("/");
  return index < 0 ? "" : itemPath.slice(0, index);
}

function baseName(itemPath: string): string {
  return itemPath.slice(itemPath.lastIndexOf("/") + 1);
}

/**
 * Unversioned files that are SVN's own conflict artifacts (`.mine`, `.rN`,
 * `.merge-left.rN`, `.working`, `.prej`, …) of a node that is still text- or
 * property-conflicted. Only files SVN reported for that node qualify, never a
 * suffix match, and each must sit beside a same-named conflicted file (or, for
 * a directory's property reject file, directly inside that directory). A
 * resolved conflict stops reporting artifacts, so leftovers reappear.
 */
export function conflictArtifactPaths(items: readonly StatusItem[]): Set<string> {
  return new Set(conflictArtifacts(items).keys());
}

/** Each hidden artifact mapped to the conflicted node SVN reported it for. */
function conflictArtifacts(items: readonly StatusItem[]): Map<string, string> {
  const byPath = new Map(items.map((item) => [item.path, item]));
  const artifacts = new Map<string, string>();
  for (const victim of items) {
    if (!victim.conflictArtifacts?.length) continue;
    if (!victim.isVersioned || (victim.itemStatus !== "conflicted" && victim.propertyStatus !== "conflicted")) continue;
    const directory = victim.isDirectory ? victim.path : parentPath(victim.path);
    for (const artifactPath of victim.conflictArtifacts) {
      const artifact = byPath.get(artifactPath);
      if (!artifact || artifact.isVersioned || artifact.itemStatus !== "unversioned" || artifact.isDirectory) continue;
      if (parentPath(artifactPath) !== (directory === "." ? "" : directory)) continue;
      if (!victim.isDirectory && !baseName(artifactPath).startsWith(`${baseName(victim.path)}.`)) continue;
      artifacts.set(artifactPath, victim.path);
    }
  }
  return artifacts;
}

/**
 * Local Changes hides conflict artifacts by default, so they are not mistaken
 * for new files to add. Every list, tree and count derives from the returned
 * snapshot; the status hash is the server's and stays unchanged.
 */
export function withoutConflictArtifacts(snapshot: StatusSnapshot): StatusSnapshot {
  const hidden = conflictArtifacts(snapshot.items);
  if (hidden.size === 0) return snapshot;
  const items = snapshot.items.filter((item) => !hidden.has(item.path));
  const visible: StatusSnapshot = { ...snapshot, items, tree: selectTreePaths(snapshot.tree, new Set(items.map((item) => item.path))) };
  hiddenBySnapshot.set(visible, [...hidden].map(([path, conflictedPath]) => ({ path, conflictedPath })));
  return visible;
}

export interface HiddenConflictArtifact {
  path: string;
  conflictedPath: string;
}

// The hidden files travel with the exact snapshot they were removed from, so
// the note and the lists can never be computed from different data. Kept out
// of StatusSnapshot itself, which mirrors the server response type.
const hiddenBySnapshot = new WeakMap<StatusSnapshot, readonly HiddenConflictArtifact[]>();

/** The artifacts withoutConflictArtifacts removed from this snapshot; empty for any other. */
export function hiddenConflictArtifacts(snapshot: StatusSnapshot): readonly HiddenConflictArtifact[] {
  return hiddenBySnapshot.get(snapshot) ?? [];
}
