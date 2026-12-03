import { describe, expect, it } from "vitest";
import { planIncomingRows, projectIncomingRows } from "../../ui/src/lib/incoming-rows.js";
import { selectionStateForPaths, toggleSelectionPaths } from "../../ui/src/lib/tree.js";

const rows = [
  { id: "trunk:a.txt", groupId: "trunk", searchText: "a.txt modified" },
  { id: "trunk:b.txt", groupId: "trunk", searchText: "b.txt added" },
  { id: "external:c.txt", groupId: "external", searchText: "c.txt deleted" },
];

describe("incoming row planning", () => {
  it("keeps collapsed group rows available to the group selection control", () => {
    const plan = planIncomingRows(rows, "", new Set(["trunk"]));

    expect(plan.visibleRows.map((row) => row.id)).toEqual(["external:c.txt"]);
    expect(plan.rowsByGroup.get("trunk")?.map((row) => row.id))
      .toEqual(["trunk:a.txt", "trunk:b.txt"]);

    const selected = new Set(["trunk:a.txt", "trunk:b.txt"]);
    const groupIds = plan.rowsByGroup.get("trunk")?.map((row) => row.id) ?? [];
    expect(selectionStateForPaths(groupIds, selected)).toBe("checked");
    expect(toggleSelectionPaths(groupIds, selected, false)).toEqual(new Set());
  });

  it("applies search before grouping while collapse affects only rendered rows", () => {
    const plan = planIncomingRows(rows, "added", new Set(["trunk"]));

    expect(plan.visibleRows).toEqual([]);
    expect(plan.rowsByGroup.get("trunk")?.map((row) => row.id)).toEqual(["trunk:b.txt"]);
    expect(plan.rowsByGroup.has("external")).toBe(false);
  });

  it("projects headers and rows into one stable logical order for virtualization", () => {
    const plan = planIncomingRows(rows, "", new Set(["external"]));
    const projected = projectIncomingRows([
      { id: "trunk", group: { name: "trunk" } },
      { id: "external", group: { name: "external" } },
    ], plan, new Set(["external"]));

    expect(projected.map((row) => `${row.kind}:${row.id}`)).toEqual([
      "group:group:trunk",
      "item:trunk:a.txt",
      "item:trunk:b.txt",
      "group:group:external",
    ]);
    expect(projected.at(-1)).toMatchObject({ kind: "group", collapsed: true });
  });
});
