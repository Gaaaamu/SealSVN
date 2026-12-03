import { describe, expect, it } from "vitest";
import { conflictArtifactPaths, hiddenConflictArtifacts, withoutConflictArtifacts } from "../src/lib/conflict-artifacts";
import type { StatusItem, StatusSnapshot, TreeNode } from "../src/types";

function item(itemPath: string, itemStatus: string, extra: Partial<StatusItem> = {}): StatusItem {
  return {
    path: itemPath,
    absolutePath: `C:\\fixture\\${itemPath.replaceAll("/", "\\")}`,
    name: itemPath.split("/").at(-1)!,
    itemStatus,
    propertyStatus: "none",
    isVersioned: itemStatus !== "unversioned",
    isDirectory: false,
    treeConflicted: false,
    ...extra,
  };
}

function leaf(status: StatusItem): TreeNode {
  return { id: status.path, name: status.name, path: status.path, kind: status.isDirectory ? "directory" : "file", status, children: [], descendantChangeCount: 1 };
}

describe("conflict artifact visibility", () => {
  const victim = item("src/a.txt", "conflicted", { conflictArtifacts: ["src/a.txt.mine", "src/a.txt.r1", "src/a.txt.r2"] });
  const artifacts = ["src/a.txt.mine", "src/a.txt.r1", "src/a.txt.r2"].map((itemPath) => item(itemPath, "unversioned"));

  it("hides only the files SVN reported for a node that is still conflicted", () => {
    const lookAlike = item("src/b.txt.mine", "unversioned");
    expect([...conflictArtifactPaths([victim, ...artifacts, lookAlike])].sort()).toEqual(["src/a.txt.mine", "src/a.txt.r1", "src/a.txt.r2"]);
  });

  it("keeps artifacts visible once the node is no longer conflicted", () => {
    expect(conflictArtifactPaths([{ ...victim, itemStatus: "modified" }, ...artifacts]).size).toBe(0);
  });

  it("never hides a reported path that is versioned, a directory, elsewhere or differently named", () => {
    const odd = item("src/a.txt.r1", "added");
    const directory = item("src/a.txt.r2", "unversioned", { isDirectory: true });
    const elsewhere = item("other/a.txt.mine", "unversioned");
    const renamed = item("src/b.working", "unversioned");
    const reporting = { ...victim, conflictArtifacts: ["src/a.txt.r1", "src/a.txt.r2", "other/a.txt.mine", "src/b.working"] };
    expect(conflictArtifactPaths([reporting, odd, directory, elsewhere, renamed]).size).toBe(0);
  });

  it("hides a directory's property reject file inside that directory", () => {
    const directory = item("dir", "normal", { isDirectory: true, propertyStatus: "conflicted", conflictArtifacts: ["dir/dir_conflicts.prej"] });
    const reject = item("dir/dir_conflicts.prej", "unversioned");
    expect([...conflictArtifactPaths([directory, reject])]).toEqual(["dir/dir_conflicts.prej"]);
  });

  it("removes hidden artifacts from items and tree together so every count agrees", () => {
    const newFile = item("src/new.txt", "unversioned");
    const items = [victim, ...artifacts, newFile];
    const source: StatusSnapshot = {
      info: { scopePath: "C:\\fixture", workingCopyRoot: "C:\\fixture", repositoryRoot: "file:///r", repositoryUrl: "file:///r/trunk", repositoryUuid: "u", revision: 2 },
      generatedAt: "2026-11-13T00:00:00.000Z",
      hash: "server-hash",
      items,
      tree: [{ id: "src", name: "src", path: "src", kind: "directory", children: items.map(leaf), descendantChangeCount: items.length }],
    };
    const visible = withoutConflictArtifacts(source);
    expect(visible.items.map((entry) => entry.path)).toEqual(["src/a.txt", "src/new.txt"]);
    expect(visible.tree[0]?.children.map((node) => node.path)).toEqual(["src/a.txt", "src/new.txt"]);
    expect(visible.tree[0]?.descendantChangeCount).toBe(2);
    expect(visible.hash).toBe("server-hash");
    expect(withoutConflictArtifacts({ ...source, items: [newFile] })).toEqual({ ...source, items: [newFile] });
  });
});

describe("hidden conflict artifact record", () => {
  it("lists exactly what was removed from that snapshot and nothing for any other", () => {
    const victim = item("a.txt", "conflicted", { conflictArtifacts: ["a.txt.mine", "a.txt.r1"] });
    const items = [victim, item("a.txt.mine", "unversioned"), item("a.txt.r1", "unversioned"), item("new.txt", "unversioned")];
    const source: StatusSnapshot = {
      info: { scopePath: "C:\\fixture", workingCopyRoot: "C:\\fixture", repositoryRoot: "file:///r", repositoryUrl: "file:///r/trunk", repositoryUuid: "u", revision: 2 },
      generatedAt: "2026-11-13T00:00:00.000Z",
      hash: "h",
      items,
      tree: items.map(leaf),
    };
    const visible = withoutConflictArtifacts(source);
    expect(hiddenConflictArtifacts(visible)).toEqual([
      { path: "a.txt.mine", conflictedPath: "a.txt" },
      { path: "a.txt.r1", conflictedPath: "a.txt" },
    ]);
    expect(hiddenConflictArtifacts(visible).length + visible.items.length).toBe(source.items.length);
    expect(hiddenConflictArtifacts(source)).toEqual([]);
    expect(hiddenConflictArtifacts({ ...visible })).toEqual([]);
  });
});
