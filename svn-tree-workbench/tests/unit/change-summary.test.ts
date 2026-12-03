import { describe, expect, it } from "vitest";
import {
  allChangeSummaryFiltersSelected,
  CHANGE_SUMMARY_FILTERS,
  DEFAULT_CHANGE_KIND_FILTERS,
  DEFAULT_CHANGE_SUMMARY_FILTERS,
  matchesChangeKindFilter,
  matchesChangeSummaryFilter,
  summarizeChangeKinds,
  summarizeChanges,
} from "../../ui/src/lib/change-summary.js";
import type { StatusItem } from "../../ui/src/types.js";

function statusItem(path: string, overrides: Partial<StatusItem>): StatusItem {
  return {
    path,
    absolutePath: `C:\\working-copy\\${path}`,
    name: path.split("/").at(-1) ?? path,
    itemStatus: "normal",
    propertyStatus: "normal",
    isVersioned: true,
    isDirectory: false,
    treeConflicted: false,
    ...overrides,
  };
}

describe("working copy change summary", () => {
  it("uses the same repository lock knowledge for counts and filters without changing local status", () => {
    const modified = statusItem("modified.txt", { itemStatus: "modified" });
    const expired = statusItem("expired.txt", { itemStatus: "modified", lock: { owner: "me", comment: "", created: "" } });
    const locks = new Map([[modified.path, { lock: { owner: "qa_lock_owner", comment: "", created: "" }, stale: false }], [expired.path, { lock: undefined, stale: false }]]);
    const counts = Object.fromEntries(summarizeChanges([modified, expired], locks).map((item) => [item.id, item.count]));
    expect(counts).toMatchObject({ modified: 2, locked: 1 });
    expect(matchesChangeSummaryFilter(modified, new Set(["locked"]), locks)).toBe(true);
    expect(matchesChangeSummaryFilter(expired, new Set(["locked"]), locks)).toBe(false);
    expect(modified.lock).toBeUndefined();
    expect(expired.lock?.owner).toBe("me");
  });
  it("selects every visible local-change category by default", () => {
    expect(CHANGE_SUMMARY_FILTERS).toEqual([
      "modified",
      "added",
      "deleted",
      "unversioned",
      "conflicted",
      "locked",
      "blocked",
    ]);
    expect(DEFAULT_CHANGE_SUMMARY_FILTERS).toEqual(CHANGE_SUMMARY_FILTERS);
    expect(allChangeSummaryFiltersSelected(new Set(DEFAULT_CHANGE_SUMMARY_FILTERS))).toBe(true);
    expect(allChangeSummaryFiltersSelected(new Set(["modified", "added"]))).toBe(false);
  });

  it("keeps files and directories as an independent inclusive filter", () => {
    const items = [
      statusItem("src/modified.txt", { itemStatus: "modified" }),
      statusItem("src/generated", { itemStatus: "added", isDirectory: true }),
    ];

    expect(DEFAULT_CHANGE_KIND_FILTERS).toEqual(["files", "directories"]);
    expect(Object.fromEntries(summarizeChangeKinds(items).map((item) => [item.id, item.count]))).toEqual({
      files: 1,
      directories: 1,
    });
    expect(items.filter((item) => matchesChangeKindFilter(item, new Set(["files"]))).map((item) => item.path)).toEqual([
      "src/modified.txt",
    ]);
    expect(items.filter((item) => matchesChangeKindFilter(item, new Set(["directories"]))).map((item) => item.path)).toEqual([
      "src/generated",
    ]);
    expect(items.filter((item) => matchesChangeKindFilter(item, new Set())).map((item) => item.path)).toEqual([]);
  });

  it("derives generic SVN status counts without repository-specific assumptions", () => {
    const summary = summarizeChanges([
      statusItem("src/modified.txt", { itemStatus: "modified" }),
      statusItem("src/properties.txt", { propertyStatus: "modified" }),
      statusItem("src/added.txt", { itemStatus: "added", propertyStatus: "modified" }),
      statusItem("src/deleted.txt", { itemStatus: "deleted" }),
      statusItem("src/missing.txt", { itemStatus: "missing" }),
      statusItem("notes.todo", { itemStatus: "unversioned", isVersioned: false }),
      statusItem("src/conflict.txt", { itemStatus: "conflicted", treeConflicted: true }),
      statusItem("src/locked.txt", { itemStatus: "modified", lock: { owner: "user", comment: "editing", created: "now" } }),
      statusItem("src/obstructed.txt", { itemStatus: "obstructed" }),
      statusItem("src/incomplete", { itemStatus: "incomplete", isDirectory: true }),
    ]);

    expect(Object.fromEntries(summary.map((item) => [item.id, item.count]))).toEqual({
      modified: 3,
      added: 1,
      deleted: 2,
      unversioned: 1,
      conflicted: 1,
      locked: 1,
      blocked: 2,
    });
  });

  it("matches multiple change filters as a deduplicated union", () => {
    const items = [
      statusItem("src/modified.txt", { itemStatus: "modified" }),
      statusItem("src/added.txt", { itemStatus: "added" }),
      statusItem("src/locked-modified.txt", { itemStatus: "modified", lock: { owner: "user", comment: "editing", created: "now" } }),
      statusItem("notes.todo", { itemStatus: "unversioned", isVersioned: false }),
    ];

    expect(items.filter((item) => matchesChangeSummaryFilter(item, new Set())).map((item) => item.path)).toEqual([]);
    expect(items.filter((item) => matchesChangeSummaryFilter(item, new Set(DEFAULT_CHANGE_SUMMARY_FILTERS))).map((item) => item.path)).toEqual(items.map((item) => item.path));
    expect(items.filter((item) => matchesChangeSummaryFilter(item, new Set(["modified", "locked"]))).map((item) => item.path)).toEqual([
      "src/modified.txt",
      "src/locked-modified.txt",
    ]);
    expect(items.filter((item) => matchesChangeSummaryFilter(item, new Set(["added", "unversioned"]))).map((item) => item.path)).toEqual([
      "src/added.txt",
      "notes.todo",
    ]);
  });
});
