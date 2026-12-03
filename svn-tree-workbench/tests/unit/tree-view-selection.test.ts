import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDirectoryTree } from "../../server/src/tree.js";
import type { StatusItem } from "../../server/src/types.js";
import {
  flattenFlatTree,
  flattenTree,
  rowsForView,
  selectVisibleIds,
  selectTreeRow,
} from "../../ui/src/lib/tree.js";

function item(itemPath: string, options: { status?: string; directory?: boolean } = {}): StatusItem {
  const status = options.status ?? "modified";
  return {
    path: itemPath,
    absolutePath: `C:\\wc\\${itemPath.replaceAll("/", "\\")}`,
    name: path.posix.basename(itemPath),
    itemStatus: status,
    propertyStatus: "none",
    isVersioned: status !== "unversioned",
    isDirectory: options.directory ?? false,
    treeConflicted: false,
  };
}

function rowId(rows: ReturnType<typeof flattenTree>, itemPath: string): string {
  const row = rows.find((candidate) => candidate.node.status?.path === itemPath);
  if (!row) throw new Error(`Missing test row: ${itemPath}`);
  return row.node.id;
}

describe("tree and flat change views", () => {
  it("shows only real changed items in flat mode and sorts natural full paths", () => {
    const tree = buildDirectoryTree([
      item("Content" , { directory: true }),
      item("Content/file10.txt"),
      item("Content/file2.txt"),
      item("Structural/child.txt"),
    ]);
    const flatRows = flattenFlatTree(tree);

    expect(flatRows.map((row) => row.label)).toEqual([
      "Content",
      "Content/file2.txt",
      "Content/file10.txt",
      "Structural/child.txt",
    ]);
    expect(flatRows.some((row) => row.label === "Structural")).toBe(false);
    expect(flatRows.find((row) => row.label === "Content")?.checkboxPaths).toEqual(["Content"]);
  });

  it("keeps tree directory checkbox groups while flat directory rows select only themselves", () => {
    const tree = buildDirectoryTree([
      item("Content", { directory: true }),
      item("Content/child.txt"),
    ]);
    const directoryId = tree[0]!.id;
    const treeDirectory = flattenTree(tree, new Set([directoryId]))[0]!;
    const flatDirectory = flattenFlatTree(tree).find((row) => row.label === "Content")!;

    expect(treeDirectory.checkboxPaths).toEqual(["Content", "Content/child.txt"]);
    expect(flatDirectory.checkboxPaths).toEqual(["Content"]);
    expect(rowsForView(tree, new Set(), "flat").map((row) => row.label)).toEqual([
      "Content",
      "Content/child.txt",
    ]);
  });
});

describe("Windows-style change row selection", () => {
  const tree = buildDirectoryTree([
    item("Group/a.txt"),
    item("Group/b.txt"),
    item("Group/c.txt"),
  ]);
  const rows = flattenTree(tree, new Set([tree[0]!.id]));
  const a = rowId(rows, "Group/a.txt");
  const b = rowId(rows, "Group/b.txt");
  const c = rowId(rows, "Group/c.txt");

  it("replaces on a plain click and toggles with Ctrl", () => {
    expect(selectTreeRow(rows, new Set(["old.txt"]), a, undefined, { additive: false, range: false }))
      .toEqual(new Set(["Group/a.txt"]));
    expect(selectTreeRow(rows, new Set(["Group/a.txt"]), b, a, { additive: true, range: false }))
      .toEqual(new Set(["Group/a.txt", "Group/b.txt"]));
    expect(selectTreeRow(rows, new Set(["Group/a.txt", "Group/b.txt"]), b, a, { additive: true, range: false }))
      .toEqual(new Set(["Group/a.txt"]));
  });

  it("replaces with a forward or reverse Shift range and appends with Ctrl+Shift", () => {
    expect(selectTreeRow(rows, new Set(["old.txt"]), c, a, { additive: false, range: true }))
      .toEqual(new Set(["Group/a.txt", "Group/b.txt", "Group/c.txt"]));
    expect(selectTreeRow(rows, new Set(), a, c, { additive: false, range: true }))
      .toEqual(new Set(["Group/a.txt", "Group/b.txt", "Group/c.txt"]));
    expect(selectTreeRow(rows, new Set(["old.txt"]), c, a, { additive: true, range: true }))
      .toEqual(new Set(["old.txt", "Group/a.txt", "Group/b.txt", "Group/c.txt"]));
  });

  it("falls back safely when a Shift anchor is no longer visible", () => {
    expect(selectTreeRow(rows, new Set(["old.txt"]), b, "missing", { additive: false, range: true }))
      .toEqual(new Set(["Group/b.txt"]));
    expect(selectTreeRow(rows, new Set(["old.txt", "Group/b.txt"]), b, "missing", { additive: true, range: true }))
      .toEqual(new Set(["old.txt", "Group/b.txt"]));
  });

  it("ignores structural ancestor rows and hidden descendants", () => {
    const nestedTree = buildDirectoryTree([
      item("Root/Sub/hidden.txt"),
      item("Root/a.txt"),
      item("Root/c.txt"),
    ]);
    const rootId = nestedTree[0]!.id;
    const visibleRows = flattenTree(nestedTree, new Set([rootId]));
    const first = rowId(visibleRows, "Root/a.txt");
    const last = rowId(visibleRows, "Root/c.txt");

    expect(selectTreeRow(visibleRows, new Set(), last, first, { additive: false, range: true }))
      .toEqual(new Set(["Root/a.txt", "Root/c.txt"]));
    expect(selectTreeRow(visibleRows, new Set(["Root/a.txt"]), rootId, first, { additive: false, range: false }))
      .toEqual(new Set(["Root/a.txt"]));
  });

  it("selects an explicitly changed directory row without implicitly selecting its children", () => {
    const directoryTree = buildDirectoryTree([
      item("Changed", { directory: true }),
      item("Changed/child.txt"),
    ]);
    const directoryRows = flattenTree(directoryTree, new Set([directoryTree[0]!.id]));
    const directory = rowId(directoryRows, "Changed");

    expect(selectTreeRow(directoryRows, new Set(), directory, undefined, { additive: false, range: false }))
      .toEqual(new Set(["Changed"]));
  });
});

describe("shared visible-row selection", () => {
  const visible = ["primary:same.txt", "primary:next.txt", "external:same.txt", "external:last.txt"];

  it("extends ranges across primary and external groups using opaque IDs", () => {
    expect(selectVisibleIds(visible, new Set(), "external:last.txt", "primary:next.txt", { additive: false, range: true }))
      .toEqual(new Set(["primary:next.txt", "external:same.txt", "external:last.txt"]));
    expect(selectVisibleIds(visible, new Set(["primary:same.txt"]), "external:last.txt", "primary:next.txt", { additive: true, range: true }))
      .toEqual(new Set(visible));
  });

  it("keeps identical repository paths distinct when their target IDs differ", () => {
    expect(selectVisibleIds(visible, new Set(["primary:same.txt"]), "external:same.txt", undefined, { additive: true, range: false }))
      .toEqual(new Set(["primary:same.txt", "external:same.txt"]));
  });

  it("cannot select a hidden ID or a non-row group header", () => {
    expect(selectVisibleIds(visible, new Set(["primary:same.txt"]), "external:hidden.txt", undefined, { additive: false, range: false }))
      .toEqual(new Set(["primary:same.txt"]));
    expect(selectVisibleIds(visible, new Set(), "group:external", undefined, { additive: false, range: false }))
      .toEqual(new Set());
  });
});
