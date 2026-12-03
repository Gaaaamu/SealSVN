import path from "node:path";
import { compareText } from "./text-sort.js";
import type { StatusItem } from "./types.js";
import type { OperationBlockerCode } from "../../shared/operation-plan.js";

export type CommitBlockerCode = OperationBlockerCode;

export interface CommitBlocker {
  code: CommitBlockerCode;
  path: string;
  ancestor: string;
}

export interface CommitPlan {
  targets: string[];
  blockers: CommitBlocker[];
}

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function ancestorPaths(itemPath: string): string[] {
  const ancestors: string[] = [];
  for (let parent = path.posix.dirname(itemPath); parent !== "." && parent !== "/"; parent = path.posix.dirname(parent)) {
    ancestors.push(parent);
  }
  return ancestors;
}

/**
 * Expands a requested commit selection into the exact svn commit targets and
 * rejects selections that SVN cannot honor precisely:
 * - A scheduled-added ancestor directory must be committed with its descendant.
 * - A deleted or replaced ancestor that is not selected would make svn commit
 *   exit successfully without committing anything (silent no-op), so the
 *   deletion root must be selected explicitly; its deletion commits recursively.
 * - A copied directory (add-with-history) always commits its whole tree, so a
 *   partial selection inside it is rejected unless the copy root itself is
 *   selected explicitly.
 * Move pairs are intentionally not auto-completed here: svn rejects a
 * one-sided move loudly (E200009); pairing both ends belongs to the
 * planner.
 */
export function planCommitTargets(items: readonly StatusItem[], requestedPaths: readonly string[]): CommitPlan {
  const byPath = new Map(items.map((item) => [normalizePath(item.path), item]));
  const requested = new Set(requestedPaths.map(normalizePath));
  const expanded = new Set(requested);
  const blockers: CommitBlocker[] = [];

  for (const requestedPath of requested) {
    for (const ancestor of ancestorPaths(requestedPath)) {
      const item = byPath.get(ancestor);
      if (!item) continue;
      // Deleted nodes are already gone from disk, so their isDirectory flag is
      // unreliable; a deleted or replaced path with versioned descendants is a
      // directory by construction.
      if ((item.itemStatus === "deleted" || item.itemStatus === "replaced") && !requested.has(ancestor)) {
        blockers.push({ code: "deleted-ancestor-not-selected", path: requestedPath, ancestor });
        break;
      }
      if (item.isVersioned && item.isDirectory && item.itemStatus === "added" && !expanded.has(ancestor)) {
        expanded.add(ancestor);
        if (item.copied === true) {
          blockers.push({ code: "copied-directory-partial-selection", path: requestedPath, ancestor });
        }
      }
    }
  }

  return {
    targets: [...expanded].sort(compareText),
    blockers,
  };
}

export function describeCommitBlockers(blockers: readonly CommitBlocker[]): string {
  const lines = blockers.map((blocker) =>
    blocker.code === "deleted-ancestor-not-selected"
      ? `"${blocker.path}" is inside the deleted directory "${blocker.ancestor}", which is not part of this commit; select "${blocker.ancestor}" itself (its deletion commits recursively).`
      : `"${blocker.path}" is inside the copied directory "${blocker.ancestor}"; SVN commits copies recursively, so select "${blocker.ancestor}" itself instead of a partial selection.`,
  );
  return `Commit selection is incomplete:\n${lines.map((line) => `- ${line}`).join("\n")}`;
}

/**
 * Structured form of the first blocker for OPERATION_PLAN_BLOCKED args; the
 * full blocker list stays in the describeCommitBlockers fallback text.
 */
export function commitBlockerErrorArgs(blocker: CommitBlocker): Record<string, string> {
  return { blocker: blocker.code, path: blocker.path, relatedPath: blocker.ancestor };
}
