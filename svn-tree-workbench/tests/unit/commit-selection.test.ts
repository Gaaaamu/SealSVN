import { describe, expect, it } from "vitest";
import {
  commitInclusionCounts,
  reconcileIncludedForCommit,
  toggleDirectoryPathSet,
  withRequiredAddedParentPaths,
} from "../../ui/src/lib/commit-selection.js";
import type { StatusItem, TreeNode } from "../../ui/src/types.js";

function statusItem(itemPath: string, overrides: Partial<StatusItem> = {}): StatusItem {
  return {
    path: itemPath,
    absolutePath: `C:\\working-copy\\${itemPath.replaceAll("/", "\\")}`,
    name: itemPath.split("/").at(-1) ?? itemPath,
    itemStatus: "modified",
    propertyStatus: "normal",
    isVersioned: true,
    isDirectory: false,
    treeConflicted: false,
    ...overrides,
  };
}

describe("commit selection", () => {
  it("automatically includes every added parent required by a selected file", () => {
    const items = [
      statusItem("Source", { itemStatus: "added", isDirectory: true }),
      statusItem("Source/Public", { itemStatus: "added", isDirectory: true }),
      statusItem("Source/Public/Audio", { itemStatus: "added", isDirectory: true }),
      statusItem("Source/Public/Audio/ExampleAudioSubsystem.h", { itemStatus: "added" }),
    ];

    expect(withRequiredAddedParentPaths(items, ["Source/Public/Audio/ExampleAudioSubsystem.h"]))
      .toEqual([
        "Source",
        "Source/Public",
        "Source/Public/Audio",
        "Source/Public/Audio/ExampleAudioSubsystem.h",
      ]);
  });

  it("does not include ordinary structural ancestors or unrelated added directories", () => {
    const items = [
      statusItem("Source/Public", { itemStatus: "normal", isDirectory: true }),
      statusItem("Source/Public/Audio", { itemStatus: "added", isDirectory: true }),
      statusItem("Source/Public/Audio/header.h", { itemStatus: "added" }),
      statusItem("Source/Public/Other", { itemStatus: "added", isDirectory: true }),
    ];

    expect(withRequiredAddedParentPaths(items, ["Source/Public/Audio/header.h"]))
      .toEqual(["Source/Public/Audio", "Source/Public/Audio/header.h"]);
  });
});

function treeNode(path: string, children: TreeNode[] = [], withStatus = false): TreeNode {
  return {
    id: path,
    name: path.split("/").at(-1) ?? path,
    path,
    kind: children.length > 0 || !withStatus ? "directory" : "file",
    ...(withStatus ? { status: statusItem(path) } : {}),
    children,
    descendantChangeCount: children.length + (withStatus ? 1 : 0),
  };
}

describe("reconcileIncludedForCommit", () => {
  it("keeps only paths still present in the change set and never resurrects parents", () => {
    // Required added parents are surfaced as dependencies by the server plan;
    // reconciliation must not re-add them to the inclusion set.
    const included = new Set(["dir/a.txt", "gone.txt"]);
    const changed = new Set(["dir", "dir/a.txt"]);
    expect([...reconcileIncludedForCommit(included, changed)]).toEqual(["dir/a.txt"]);
  });

  it("returns the original set instance when nothing changed", () => {
    const included = new Set(["a.txt"]);
    const changed = new Set(["a.txt", "b.txt"]);
    expect(reconcileIncludedForCommit(included, changed)).toBe(included);
  });
});

describe("commitInclusionCounts", () => {
  it("counts included paths hidden by the current filter separately", () => {
    const included = new Set(["visible.txt", "hidden-one.txt", "hidden-two.txt"]);
    const visible = new Set(["visible.txt", "not-included.txt"]);
    expect(commitInclusionCounts(included, visible)).toEqual({ included: 3, hidden: 2 });
  });

  it("reports zero hidden when every included path is visible", () => {
    const included = new Set(["a.txt"]);
    expect(commitInclusionCounts(included, new Set(["a.txt"]))).toEqual({ included: 1, hidden: 0 });
    expect(commitInclusionCounts(new Set(), new Set(["a.txt"]))).toEqual({ included: 0, hidden: 0 });
  });
});

describe("toggleDirectoryPathSet", () => {
  // The node comes from the filtered tree: "hidden-child.txt" was filtered
  // out, so the directory toggle must not touch its inclusion state.
  const filteredDirectory = treeNode("dir", [
    treeNode("dir/visible-child.txt", [], true),
  ]);

  it("checking a directory includes only its visible changed descendants", () => {
    const included = new Set(["hidden-child-already-in.txt"]);
    const next = toggleDirectoryPathSet(filteredDirectory, included, true);
    expect([...next].sort()).toEqual(["dir/visible-child.txt", "hidden-child-already-in.txt"].sort());
  });

  it("unchecking a directory leaves filter-hidden inclusions untouched", () => {
    const included = new Set(["dir/visible-child.txt", "dir/hidden-child.txt", "other.txt"]);
    const next = toggleDirectoryPathSet(filteredDirectory, included, false);
    expect([...next].sort()).toEqual(["dir/hidden-child.txt", "other.txt"]);
  });

  it("toggles a directory that is itself a changed item", () => {
    const directoryWithStatus = treeNode("del", [treeNode("del/f.txt", [], true)], true);
    const included = new Set<string>();
    expect([...toggleDirectoryPathSet(directoryWithStatus, included, true)].sort())
      .toEqual(["del", "del/f.txt"]);
    expect([...toggleDirectoryPathSet(directoryWithStatus, new Set(["del", "del/f.txt"]), false)])
      .toEqual([]);
  });
});
