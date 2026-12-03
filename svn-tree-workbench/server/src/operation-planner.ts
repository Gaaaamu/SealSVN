import type { CommitPlan } from "./commit-scope.js";
import { planRevertRecovery } from "./revert-recovery.js";
import { compareText } from "./text-sort.js";
import type { StatusItem } from "./types.js";
import {
  deriveConfirmationTier,
  type IntentRevision,
  type NotRequestedTarget,
  type OperationBlocker,
  type OperationEffectKind,
  type OperationPlan,
  type OperationRiskFactor,
  type PlannedEffect,
  type PlannedEffectRevert,
  type RequestedTarget,
  type RequiredTarget,
  type RevertAspect,
  type RevertLocalFileOutcome,
} from "../../shared/operation-plan.js";

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/");
}

function isDescendantOf(path: string, ancestor: string): boolean {
  return path.startsWith(`${ancestor}/`);
}

function nearestRequestedDescendant(requiredParent: string, requestedPaths: readonly string[]): string {
  const descendants = requestedPaths
    .filter((requestedPath) => isDescendantOf(requestedPath, requiredParent))
    .sort((left, right) => left.length - right.length || compareText(left, right));
  return descendants[0] ?? requiredParent;
}

function targetKind(item: StatusItem | undefined): "file" | "directory" {
  return item?.isDirectory ? "directory" : "file";
}

function commitEffectsFor(item: StatusItem): PlannedEffect[] {
  const effects: PlannedEffect[] = [];
  if (item.itemStatus === "modified") {
    effects.push({ target: item.path, kind: "content-write", scope: "repository", appliesTo: "node" });
  }
  if (item.itemStatus === "added") {
    effects.push({ target: item.path, kind: "schedule-add", scope: "repository", appliesTo: "node" });
  }
  if (item.itemStatus === "deleted" || item.itemStatus === "replaced") {
    effects.push({
      target: item.path,
      kind: "schedule-delete",
      scope: "repository",
      appliesTo: item.isDirectory ? "subtree" : "node",
    });
  }
  if (!["none", "normal"].includes(item.propertyStatus)) {
    effects.push({ target: item.path, kind: "property-write", scope: "repository", appliesTo: "node" });
  }
  if (item.copied === true) {
    effects.push({
      target: item.path,
      kind: "structure",
      scope: "repository",
      appliesTo: item.isDirectory ? "subtree" : "node",
    });
  }
  return effects;
}

export function compileCommitPlan(args: {
  planId: string;
  intentRevision: IntentRevision;
  items: readonly StatusItem[];
  requestedPaths: readonly string[];
  commitScope: CommitPlan;
}): OperationPlan {
  const byPath = new Map(args.items.map((item) => [normalizePath(item.path), item]));
  const requested = new Set(args.requestedPaths.map(normalizePath));

  const requestedTargets: RequestedTarget[] = args.requestedPaths.map((requestedPath) => ({
    path: requestedPath,
    kind: targetKind(byPath.get(normalizePath(requestedPath))),
  }));
  const requiredTargets: RequiredTarget[] = args.commitScope.targets
    .filter((target) => !requested.has(normalizePath(target)))
    .map((target) => ({
      path: target,
      kind: targetKind(byPath.get(normalizePath(target))),
      reason: "added-ancestor",
      requiredBy: nearestRequestedDescendant(normalizePath(target), args.requestedPaths),
    }));

  const effects: PlannedEffect[] = args.commitScope.targets.flatMap((target) => {
    const item = byPath.get(normalizePath(target));
    return item ? commitEffectsFor(item) : [];
  });
  effects.push({ target: ".", kind: "remote-revision", scope: "repository", appliesTo: "subtree" });

  const blockers: OperationBlocker[] = args.commitScope.blockers.map((blocker) => ({
    code: blocker.code,
    path: blocker.path,
    relatedPath: blocker.ancestor,
  }));

  const risks: OperationRiskFactor[] = ["writes-repository"];
  const affectsSubtree = args.commitScope.targets.some((target) => {
    const item = byPath.get(normalizePath(target));
    return item?.isDirectory && (item.itemStatus === "deleted" || item.copied === true);
  });
  if (affectsSubtree) risks.push("affects-subtree");

  return {
    planId: args.planId,
    kind: "commit",
    intentRevision: args.intentRevision,
    requestedTargets,
    requiredTargets,
    effects,
    risks,
    blockers,
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: deriveConfirmationTier(risks),
  };
}

// Revert effect classification follows the SVN 1.14.5 behavior measured in
// tests/integration/revert-semantics.test.ts: plain adds keep the local file
// unversioned, copies lose the local file, deleted/missing/replaced restore
// from BASE, and conflicts additionally clear the conflict state. Directory
// descendants are enumerable from status for plain adds but not for copied or
// deleted directories, so only those stay subtree-scoped (bounded coverage).
function revertEffectsFor(
  item: StatusItem,
  options: {
    subtree: boolean;
    obstructions?: ReadonlyMap<string, string>;
    expanded: ReadonlySet<string>;
    impliedSubtreeCount?: number;
  },
): PlannedEffect[] {
  const appliesTo = options.subtree ? "subtree" : "node";
  const propertyChanged = !["none", "normal"].includes(item.propertyStatus);
  const obstruction = options.obstructions?.get(normalizePath(item.path));
  const counterpart = item.movedFrom !== undefined && !options.expanded.has(normalizePath(item.movedFrom))
    ? item.movedFrom
    : item.movedTo !== undefined && !options.expanded.has(normalizePath(item.movedTo))
      ? item.movedTo
      : undefined;
  const effect = (
    kind: OperationEffectKind,
    aspects: PlannedEffectRevert["aspects"],
    localFile: RevertLocalFileOutcome,
    impliedSubtreeCount?: number,
  ): PlannedEffect => ({
    target: item.path,
    kind,
    scope: "working-copy",
    appliesTo,
    revert: {
      aspects,
      localFile,
      ...(obstruction === undefined ? {} : { obstructedBy: obstruction }),
      ...(counterpart === undefined ? {} : { moveCounterpart: counterpart }),
      ...(impliedSubtreeCount === undefined ? {} : { impliedSubtreeCount }),
    },
  });

  if (item.treeConflicted) {
    return [effect("structure", ["schedule-delete", "tree-conflict"], "restored-from-base")];
  }
  if (item.copied === true) {
    return [effect("structure", ["schedule-copy"], "removed")];
  }
  if (item.itemStatus === "deleted") {
    return [effect("structure", ["schedule-delete"], "restored-from-base")];
  }
  if (item.itemStatus === "replaced") {
    return [effect("structure", ["schedule-replace"], "restored-from-base")];
  }
  if (item.itemStatus === "missing") {
    return [effect("structure", ["content"], "restored-from-base")];
  }
  if (item.itemStatus === "added") {
    return [effect("schedule-add", ["schedule-add"], "kept-unversioned", options.impliedSubtreeCount)];
  }
  if (item.itemStatus === "conflicted") {
    return [
      effect(
        "content-write",
        item.propertyStatus === "conflicted" ? ["properties", "conflict-state"] : ["content", "conflict-state"],
        "restored-from-base",
      ),
    ];
  }
  // The service sets contentModified from the raw wc-status item; the
  // fallback keeps the planner honest for hand-built items (unit tests),
  // where a directory can only ever be property-modified.
  const contentModified = item.contentModified ?? (item.itemStatus === "modified" && !item.isDirectory);
  const aspects: RevertAspect[] = contentModified
    ? propertyChanged ? ["content", "properties"] : ["content"]
    : ["properties"];
  const localFile: RevertLocalFileOutcome = contentModified ? "restored-from-base" : "none";
  const effects: PlannedEffect[] = [];
  if (contentModified) effects.push(effect("content-write", aspects, localFile));
  if (propertyChanged) effects.push(effect("property-write", aspects, localFile));
  return effects;
}

export function compileRevertPlan(args: {
  planId: string;
  intentRevision: IntentRevision;
  items: readonly StatusItem[];
  requestedPaths: readonly string[];
  /** Exact execution targets after directory expansion; defaults to requestedPaths. */
  expandedPaths?: readonly string[];
  /** Expanded targets whose descendants are not enumerable (copied/deleted/replaced/tree-conflicted directories). */
  subtreePaths?: readonly string[];
  /** Deleted/missing targets with an unversioned file at their path, keyed by target path. */
  obstructions?: ReadonlyMap<string, string>;
  notRequested?: readonly NotRequestedTarget[];
}): OperationPlan {
  const byPath = new Map(args.items.map((item) => [normalizePath(item.path), item]));
  const expandedPaths = [...new Set((args.expandedPaths ?? args.requestedPaths).map(normalizePath))];
  const expanded = new Set(expandedPaths);
  const subtree = new Set((args.subtreePaths ?? []).map(normalizePath));

  const requestedTargets: RequestedTarget[] = args.requestedPaths.map((requestedPath) => ({
    path: requestedPath,
    kind: targetKind(byPath.get(normalizePath(requestedPath))),
  }));

  const effects = expandedPaths.flatMap((targetPath) => {
    const item = byPath.get(targetPath);
    if (!item) return [];
    const impliedSubtreeCount = item.isDirectory && !subtree.has(targetPath)
      ? args.items.filter((candidate) => isDescendantOf(normalizePath(candidate.path), targetPath)).length
      : 0;
    return revertEffectsFor(item, {
      subtree: subtree.has(targetPath),
      ...(args.obstructions === undefined ? {} : { obstructions: args.obstructions }),
      expanded,
      ...(impliedSubtreeCount > 0 ? { impliedSubtreeCount } : {}),
    });
  });

  const blockers: OperationBlocker[] = [...(args.obstructions ?? new Map()).entries()]
    .map(([obstructedPath, relatedPath]) => ({
      code: "revert-obstructed",
      path: obstructedPath,
      relatedPath,
    }));

  const risks: OperationRiskFactor[] = ["discards-uncommitted-content", "no-verified-recovery"];
  if (subtree.size > 0) risks.push("affects-subtree");

  // classify what an independent local copy can still protect. The
  // tier is derived from the measured revert outcome per target, so preview
  // copy can never promise a restore the plan cannot deliver. The executor
  // calls the same planner again on fresh status, so the promise and the
  // implementation cannot drift apart.
  const { assessment: recoveryAssessment } = planRevertRecovery({
    items: args.items,
    effects,
    paths: expandedPaths,
  });

  return {
    planId: args.planId,
    kind: "revert",
    intentRevision: args.intentRevision,
    requestedTargets,
    requiredTargets: [],
    effects,
    risks,
    blockers,
    ...(args.notRequested && args.notRequested.length > 0 ? { notRequested: args.notRequested } : {}),
    recovery: recoveryAssessment.capability,
    recoveryAssessment,
    effectCoverage: subtree.size > 0 ? "bounded-scope" : "complete",
    confirmationTier: deriveConfirmationTier(risks),
  };
}
