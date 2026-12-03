import { describe, expect, it } from "vitest";
import { compileCommitPlan, compileRevertPlan } from "../../server/src/operation-planner.js";
import type { CommitPlan } from "../../server/src/commit-scope.js";
import type { StatusItem } from "../../server/src/types.js";

function item(path: string, overrides: Partial<StatusItem> = {}): StatusItem {
  return {
    path,
    absolutePath: `/working-copy/${path}`,
    name: path.split("/").pop() ?? path,
    itemStatus: "modified",
    propertyStatus: "none",
    isVersioned: true,
    isDirectory: false,
    treeConflicted: false,
    ...overrides,
  };
}

function scope(targets: string[], overrides: Partial<CommitPlan> = {}): CommitPlan {
  return { targets, blockers: [], ...overrides };
}

describe("compileCommitPlan", () => {
  it("plans a plain modified file commit", () => {
    const plan = compileCommitPlan({
      planId: "plan-1",
      intentRevision: 3,
      items: [item("src/file.txt")],
      requestedPaths: ["src/file.txt"],
      commitScope: scope(["src/file.txt"]),
    });
    expect(plan).toMatchObject({
      planId: "plan-1",
      kind: "commit",
      intentRevision: 3,
      requestedTargets: [{ path: "src/file.txt", kind: "file" }],
      requiredTargets: [],
      blockers: [],
      recovery: "none",
      effectCoverage: "complete",
      confirmationTier: "in-task",
    });
    expect(plan.risks).toEqual(["writes-repository"]);
    expect(plan.effects).toEqual([
      { target: "src/file.txt", kind: "content-write", scope: "repository", appliesTo: "node" },
      { target: ".", kind: "remote-revision", scope: "repository", appliesTo: "subtree" },
    ]);
  });

  it("derives requiredTargets from added ancestors with their nearest selected descendant", () => {
    const items = [
      item("A", { itemStatus: "added", isDirectory: true }),
      item("A/B", { itemStatus: "added", isDirectory: true }),
      item("A/B/f.txt", { itemStatus: "added" }),
      item("A/B/g.txt", { itemStatus: "added" }),
    ];
    const plan = compileCommitPlan({
      planId: "plan-2",
      intentRevision: 1,
      items,
      requestedPaths: ["A/B/f.txt", "A/B/g.txt"],
      commitScope: scope(["A", "A/B", "A/B/f.txt", "A/B/g.txt"]),
    });
    expect(plan.requestedTargets).toEqual([
      { path: "A/B/f.txt", kind: "file" },
      { path: "A/B/g.txt", kind: "file" },
    ]);
    expect(plan.requiredTargets).toEqual([
      { path: "A", kind: "directory", reason: "added-ancestor", requiredBy: "A/B/f.txt" },
      { path: "A/B", kind: "directory", reason: "added-ancestor", requiredBy: "A/B/f.txt" },
    ]);
    expect(plan.effects).toContainEqual({ target: "A", kind: "schedule-add", scope: "repository", appliesTo: "node" });
    expect(plan.confirmationTier).toBe("in-task");
  });

  it("marks a deleted directory as a subtree effect with consequence confirmation", () => {
    const plan = compileCommitPlan({
      planId: "plan-3",
      intentRevision: 1,
      items: [item("del", { itemStatus: "deleted", isDirectory: true })],
      requestedPaths: ["del"],
      commitScope: scope(["del"]),
    });
    expect(plan.effects).toContainEqual({ target: "del", kind: "schedule-delete", scope: "repository", appliesTo: "subtree" });
    expect(plan.risks).toEqual(["writes-repository", "affects-subtree"]);
    expect(plan.confirmationTier).toBe("consequence");
  });

  it("marks a copied directory with a structure effect and subtree risk", () => {
    const plan = compileCommitPlan({
      planId: "plan-4",
      intentRevision: 1,
      items: [item("copydir", { itemStatus: "added", isDirectory: true, copied: true })],
      requestedPaths: ["copydir"],
      commitScope: scope(["copydir"]),
    });
    expect(plan.effects).toContainEqual({ target: "copydir", kind: "schedule-add", scope: "repository", appliesTo: "node" });
    expect(plan.effects).toContainEqual({ target: "copydir", kind: "structure", scope: "repository", appliesTo: "subtree" });
    expect(plan.risks).toEqual(["writes-repository", "affects-subtree"]);
    expect(plan.confirmationTier).toBe("consequence");
  });

  it("adds a property-write effect for property-only changes", () => {
    const plan = compileCommitPlan({
      planId: "plan-5",
      intentRevision: 1,
      items: [item("d", { isDirectory: true, propertyStatus: "modified" })],
      requestedPaths: ["d"],
      commitScope: scope(["d"]),
    });
    expect(plan.effects).toContainEqual({ target: "d", kind: "property-write", scope: "repository", appliesTo: "node" });
    expect(plan.effects).toContainEqual({ target: "d", kind: "content-write", scope: "repository", appliesTo: "node" });
    expect(plan.risks).toEqual(["writes-repository"]);
    expect(plan.confirmationTier).toBe("in-task");
  });

  it("maps commit-scope blockers into the plan unchanged", () => {
    const plan = compileCommitPlan({
      planId: "plan-6",
      intentRevision: 1,
      items: [item("del", { itemStatus: "deleted" }), item("del/f.txt", { itemStatus: "deleted" })],
      requestedPaths: ["del/f.txt"],
      commitScope: scope(["del/f.txt"], {
        blockers: [{ code: "deleted-ancestor-not-selected", path: "del/f.txt", ancestor: "del" }],
      }),
    });
    expect(plan.blockers).toEqual([
      { code: "deleted-ancestor-not-selected", path: "del/f.txt", relatedPath: "del" },
    ]);
  });
});

describe("compileRevertPlan", () => {
  it("classifies each status into the measured SVN 1.14.5 revert matrix", () => {
    // Matrix rows as measured in
    // tests/integration/revert-semantics.test.ts: plain adds keep the local
    // file unversioned, copied items lose the local copy, deleted/missing/
    // replaced restore from BASE, conflicts additionally clear the marker.
    const items = [
      item("modified.txt", { itemStatus: "modified" }),
      item("propdir", { itemStatus: "normal", isDirectory: true, propertyStatus: "modified" }),
      item("both.txt", { itemStatus: "modified", propertyStatus: "modified" }),
      item("added.txt", { itemStatus: "added" }),
      item("copied.txt", { itemStatus: "added", copied: true }),
      item("deleted.txt", { itemStatus: "deleted" }),
      item("replaced.txt", { itemStatus: "replaced" }),
      item("conflicted.txt", { itemStatus: "conflicted" }),
      item("tree.txt", { itemStatus: "conflicted", treeConflicted: true }),
      item("missing.txt", { itemStatus: "missing" }),
    ];
    const requestedPaths = items.map((entry) => entry.path);
    const plan = compileRevertPlan({
      planId: "revert-matrix",
      intentRevision: 2,
      items,
      requestedPaths,
      expandedPaths: requestedPaths,
    });
    expect(plan).toMatchObject({
      planId: "revert-matrix",
      kind: "revert",
      intentRevision: 2,
      requiredTargets: [],
      blockers: [],
      // only the content-shaped targets can be protected by an
      // independent local copy, so the plan reports content capability with
      // partial coverage instead of the previous blanket "none".
      recovery: "content",
      effectCoverage: "complete",
      confirmationTier: "consequence",
    });
    expect(plan.recoveryAssessment).toMatchObject({
      // A directory target is classified structurally before anything else, so
      // a property-only directory is never captured; an absent file has no
      // local bytes left to copy, which the missing.txt row records below.
      capturedTargets: ["both.txt", "conflicted.txt", "missing.txt", "modified.txt"],
      notCaptured: [
        { path: "added.txt", reason: "schedule-change" },
        { path: "copied.txt", reason: "schedule-change" },
        { path: "deleted.txt", reason: "absent-source" },
        { path: "propdir", reason: "structural-change" },
        { path: "replaced.txt", reason: "schedule-change" },
        { path: "tree.txt", reason: "structural-change" },
      ],
      restorable: true,
    });
    expect(plan.effects).toEqual([
      { target: "modified.txt", kind: "content-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content"], localFile: "restored-from-base" } },
      { target: "propdir", kind: "property-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["properties"], localFile: "none" } },
      { target: "both.txt", kind: "content-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content", "properties"], localFile: "restored-from-base" } },
      { target: "both.txt", kind: "property-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content", "properties"], localFile: "restored-from-base" } },
      { target: "added.txt", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned" } },
      { target: "copied.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-copy"], localFile: "removed" } },
      { target: "deleted.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-delete"], localFile: "restored-from-base" } },
      { target: "replaced.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-replace"], localFile: "restored-from-base" } },
      { target: "conflicted.txt", kind: "content-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content", "conflict-state"], localFile: "restored-from-base" } },
      { target: "tree.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-delete", "tree-conflict"], localFile: "restored-from-base" } },
      { target: "missing.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content"], localFile: "restored-from-base" } },
    ]);
    // No directory is a subtree exception here, so no affects-subtree risk.
    expect(plan.risks).toEqual(["discards-uncommitted-content", "no-verified-recovery"]);
  });

  it("enumerates a plainly added directory at node scope with its implied subtree count", () => {
    // SVN 1.14.5 lists children of a plain `svn add` individually, so the
    // service expands the directory into exact targets and the directory
    // itself stays a node-scoped effect that only reports the count.
    const items = [
      item("newdir", { itemStatus: "added", isDirectory: true }),
      item("newdir/a.txt", { itemStatus: "added" }),
      item("newdir/sub", { itemStatus: "added", isDirectory: true }),
      item("newdir/sub/b.txt", { itemStatus: "added" }),
    ];
    const plan = compileRevertPlan({
      planId: "revert-dir",
      intentRevision: 1,
      items,
      requestedPaths: ["newdir"],
      expandedPaths: ["newdir", "newdir/a.txt", "newdir/sub", "newdir/sub/b.txt"],
    });
    expect(plan.effects).toEqual([
      { target: "newdir", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned", impliedSubtreeCount: 3 } },
      { target: "newdir/a.txt", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned" } },
      { target: "newdir/sub", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned", impliedSubtreeCount: 1 } },
      { target: "newdir/sub/b.txt", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned" } },
    ]);
    expect(plan.risks).toEqual(["discards-uncommitted-content", "no-verified-recovery"]);
    expect(plan.effectCoverage).toBe("complete");
  });

  it("scopes only copied and deleted directories to the subtree and degrades coverage honestly", () => {
    // Copied and deleted directory descendants are not enumerable from status
    // (measured in revert-semantics), so they stay subtree targets executed
    // with --depth infinity and the plan admits bounded-scope coverage.
    const items = [
      item("copydir", { itemStatus: "added", isDirectory: true, copied: true }),
      item("deldir", { itemStatus: "deleted", isDirectory: true }),
    ];
    const plan = compileRevertPlan({
      planId: "revert-subtree",
      intentRevision: 1,
      items,
      requestedPaths: ["copydir", "deldir"],
      expandedPaths: ["copydir", "deldir"],
      subtreePaths: ["copydir", "deldir"],
    });
    expect(plan.effects).toEqual([
      { target: "copydir", kind: "structure", scope: "working-copy", appliesTo: "subtree",
        revert: { aspects: ["schedule-copy"], localFile: "removed" } },
      { target: "deldir", kind: "structure", scope: "working-copy", appliesTo: "subtree",
        revert: { aspects: ["schedule-delete"], localFile: "restored-from-base" } },
    ]);
    expect(plan.risks).toEqual(["discards-uncommitted-content", "no-verified-recovery", "affects-subtree"]);
    expect(plan.effectCoverage).toBe("bounded-scope");
    expect(plan.confirmationTier).toBe("consequence");
  });

  it("presents the other move end as a counterpart without widening the targets", () => {
    const items = [
      item("old.txt", { itemStatus: "deleted", movedTo: "new.txt" }),
      item("new.txt", { itemStatus: "added", copied: true, movedFrom: "old.txt" }),
    ];
    const oneEnd = compileRevertPlan({
      planId: "revert-move",
      intentRevision: 1,
      items,
      requestedPaths: ["new.txt"],
      expandedPaths: ["new.txt"],
    });
    expect(oneEnd.effects).toEqual([
      { target: "new.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-copy"], localFile: "removed", moveCounterpart: "old.txt" } },
    ]);
    expect(oneEnd.requestedTargets).toEqual([{ path: "new.txt", kind: "file" }]);

    const bothEnds = compileRevertPlan({
      planId: "revert-move-both",
      intentRevision: 1,
      items,
      requestedPaths: ["old.txt", "new.txt"],
      expandedPaths: ["old.txt", "new.txt"],
    });
    expect(bothEnds.effects.every((effect) => effect.revert?.moveCounterpart === undefined)).toBe(true);
  });

  it("turns a deleted-path obstruction into a blocker and marks the effect", () => {
    // Measured: SVN silently overwrites an unversioned impostor at a deleted
    // path, so the application layer must block instead.
    const items = [item("victim.txt", { itemStatus: "deleted" })];
    const plan = compileRevertPlan({
      planId: "revert-obstructed",
      intentRevision: 1,
      items,
      requestedPaths: ["victim.txt"],
      expandedPaths: ["victim.txt"],
      obstructions: new Map([["victim.txt", "victim.txt"]]),
    });
    expect(plan.blockers).toEqual([
      { code: "revert-obstructed", path: "victim.txt", relatedPath: "victim.txt" },
    ]);
    expect(plan.effects).toEqual([
      { target: "victim.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-delete"], localFile: "restored-from-base", obstructedBy: "victim.txt" } },
    ]);
  });

  it("carries filtered non-versioned selections as not-requested entries", () => {
    const plan = compileRevertPlan({
      planId: "revert-partial",
      intentRevision: 1,
      items: [item("keep.txt", { itemStatus: "modified" })],
      requestedPaths: ["keep.txt"],
      expandedPaths: ["keep.txt"],
      notRequested: [{ path: "scratch.txt", reason: "not-versioned" }],
    });
    expect(plan.notRequested).toEqual([{ path: "scratch.txt", reason: "not-versioned" }]);
    expect(plan.effects).toHaveLength(1);
  });
});
