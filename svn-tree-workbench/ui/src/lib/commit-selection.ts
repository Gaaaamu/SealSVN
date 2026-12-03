import type { StatusItem, TreeNode } from "../types.js";
import { changedPaths } from "./tree.js";

function normalizedPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function parentPath(value: string): string {
  const separator = value.lastIndexOf("/");
  return separator > 0 ? value.slice(0, separator) : "";
}

// Display aid only: the commit composer shows the added ancestors a selection
// requires as dependencies. Required parents never enter `includedForCommit`
// themselves — the server-side commit planner
// (planCommitTargets/compileCommitPlan) is the authority on the exact commit
// scope and expands `--depth empty` parents at execution time.
export function withRequiredAddedParentPaths(
  items: readonly StatusItem[],
  selectedPaths: readonly string[],
): string[] {
  const addedDirectories = new Map(
    items
      .filter((item) => item.isVersioned && item.isDirectory && item.itemStatus === "added")
      .map((item) => [normalizedPath(item.path), item.path]),
  );
  const result = new Set<string>();
  for (const selectedPath of selectedPaths) {
    const requiredParents: string[] = [];
    for (let parent = parentPath(normalizedPath(selectedPath)); parent; parent = parentPath(parent)) {
      const actualPath = addedDirectories.get(parent);
      if (actualPath && !result.has(actualPath)) requiredParents.push(actualPath);
    }
    for (const requiredParent of requiredParents.reverse()) result.add(requiredParent);
    result.add(selectedPath);
  }
  return [...result];
}

function sameMembers(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value));
}

// Snapshot reconciliation for the persisted commit inclusion set: drop paths
// that are no longer changed, keep everything else untouched, and never add
// required parents back (they are dependencies, not checked rows).
export function reconcileIncludedForCommit(
  includedForCommit: ReadonlySet<string>,
  changedPathsNow: ReadonlySet<string>,
): ReadonlySet<string> {
  const retained = new Set([...includedForCommit].filter((itemPath) => changedPathsNow.has(itemPath)));
  return sameMembers(retained, includedForCommit) ? includedForCommit : retained;
}

export interface CommitInclusionCounts {
  included: number;
  hidden: number;
}

// "已纳入 N 项，其中 M 项被筛选隐藏" badge data: included paths outside the
// currently visible (filtered) change set stay included but must be counted.
export function commitInclusionCounts(
  includedForCommit: ReadonlySet<string>,
  visibleChangedPaths: ReadonlySet<string>,
): CommitInclusionCounts {
  let hidden = 0;
  for (const itemPath of includedForCommit) {
    if (!visibleChangedPaths.has(itemPath)) hidden += 1;
  }
  return { included: includedForCommit.size, hidden };
}

// Directory group semantics: the node comes from the filtered tree, so
// toggling only touches the descendants visible under the current filter;
// paths hidden by the filter keep their membership. Used for the per-area row
// selection sets in the staging layout.
export function toggleDirectoryPathSet(
  node: TreeNode,
  paths: ReadonlySet<string>,
  include: boolean,
): ReadonlySet<string> {
  const toggled = new Set(changedPaths(node));
  if (include) {
    const next = new Set(paths);
    for (const itemPath of toggled) next.add(itemPath);
    return sameMembers(next, paths) ? paths : next;
  }
  const next = new Set([...paths].filter((itemPath) => !toggled.has(itemPath)));
  return sameMembers(next, paths) ? paths : next;
}
