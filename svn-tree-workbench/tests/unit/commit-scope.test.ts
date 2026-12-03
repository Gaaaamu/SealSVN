import { describe, expect, it } from "vitest";
import { describeCommitBlockers, planCommitTargets } from "../../server/src/commit-scope.js";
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

function directory(path: string, itemStatus = "added", overrides: Partial<StatusItem> = {}): StatusItem {
  return item(path, { itemStatus, isDirectory: true, ...overrides });
}

describe("planCommitTargets", () => {
  it("extends the selection with required added parent directories", () => {
    const items = [
      directory("Source"),
      directory("Source/Public"),
      directory("Source/Public/Audio"),
      item("Source/Public/Audio/ExampleAudioSubsystem.h", { itemStatus: "added" }),
    ];
    const plan = planCommitTargets(items, ["Source/Public/Audio/ExampleAudioSubsystem.h"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual([
      "Source",
      "Source/Public",
      "Source/Public/Audio",
      "Source/Public/Audio/ExampleAudioSubsystem.h",
    ]);
  });

  it("does not add parents that are not scheduled added directories", () => {
    const items = [item("src/file.txt")];
    const plan = planCommitTargets(items, ["src/file.txt"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual(["src/file.txt"]);
  });

  it("blocks a deleted ancestor that is not selected", () => {
    const items = [
      item("del", { itemStatus: "deleted" }),
      item("del/f1.txt", { itemStatus: "deleted" }),
    ];
    const plan = planCommitTargets(items, ["del/f1.txt"]);
    expect(plan.blockers).toEqual([
      { code: "deleted-ancestor-not-selected", path: "del/f1.txt", ancestor: "del" },
    ]);
  });

  it("blocks a replaced ancestor that is not selected", () => {
    const items = [
      item("swap", { itemStatus: "replaced" }),
      item("swap/child.txt", { itemStatus: "modified" }),
    ];
    const plan = planCommitTargets(items, ["swap/child.txt"]);
    expect(plan.blockers).toEqual([
      { code: "deleted-ancestor-not-selected", path: "swap/child.txt", ancestor: "swap" },
    ]);
  });

  it("allows an explicitly selected deleted root", () => {
    const items = [item("del", { itemStatus: "deleted" })];
    const plan = planCommitTargets(items, ["del"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual(["del"]);
  });

  it("allows deleted descendants when the deleted root is also selected", () => {
    const items = [
      item("del", { itemStatus: "deleted" }),
      item("del/f1.txt", { itemStatus: "deleted" }),
    ];
    const plan = planCommitTargets(items, ["del", "del/f1.txt"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual(["del", "del/f1.txt"]);
  });

  it("blocks a partial selection inside a copied directory", () => {
    const items = [
      directory("copydir", "added", { copied: true }),
      item("copydir/a.txt", { copied: true }),
    ];
    const plan = planCommitTargets(items, ["copydir/a.txt"]);
    expect(plan.blockers).toEqual([
      { code: "copied-directory-partial-selection", path: "copydir/a.txt", ancestor: "copydir" },
    ]);
  });

  it("blocks nested additions that pull in a copied ancestor", () => {
    const items = [
      directory("C", "added", { copied: true }),
      directory("C/new"),
      item("C/new/x.txt", { itemStatus: "added" }),
    ];
    const plan = planCommitTargets(items, ["C/new/x.txt"]);
    expect(plan.blockers).toEqual([
      { code: "copied-directory-partial-selection", path: "C/new/x.txt", ancestor: "C" },
    ]);
  });

  it("allows an explicitly selected copy root", () => {
    const items = [
      directory("copydir", "added", { copied: true }),
      item("copydir/a.txt", { copied: true }),
    ];
    const plan = planCommitTargets(items, ["copydir"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual(["copydir"]);
  });

  it("handles a mixed selection with expansion and no blockers", () => {
    const items = [
      directory("A"),
      directory("A/B"),
      item("A/B/f.txt", { itemStatus: "added" }),
      item("notes.txt"),
    ];
    const plan = planCommitTargets(items, ["A/B/f.txt", "notes.txt"]);
    expect(plan.blockers).toEqual([]);
    expect(plan.targets).toEqual(["A", "A/B", "A/B/f.txt", "notes.txt"]);
  });

  it("reports the nearest unselected deleted ancestor only", () => {
    const items = [
      item("outer", { itemStatus: "deleted" }),
      item("outer/inner", { itemStatus: "deleted" }),
      item("outer/inner/f.txt", { itemStatus: "deleted" }),
    ];
    const plan = planCommitTargets(items, ["outer/inner/f.txt"]);
    expect(plan.blockers).toEqual([
      { code: "deleted-ancestor-not-selected", path: "outer/inner/f.txt", ancestor: "outer/inner" },
    ]);
  });

  it("never treats an external working copy root as a parent or ancestor", () => {
    // The service always runs status with --ignore-externals and parseStatusXml
    // drops item="external" entries, so external roots never reach this
    // planner; this locks the contract so a future caller passing unfiltered
    // items still cannot expand into or block on an external boundary.
    const items = [
      item("vendor", { itemStatus: "external", isDirectory: true }),
      directory("A"),
      item("A/f.txt", { itemStatus: "added" }),
    ];
    const externalSelection = planCommitTargets(items, ["vendor/lib.txt"]);
    expect(externalSelection).toEqual({
      targets: ["vendor/lib.txt"],
      blockers: [],
    });
    const normalSelection = planCommitTargets(items, ["A/f.txt"]);
    expect(normalSelection.targets).toEqual(["A", "A/f.txt"]);
    expect(normalSelection.blockers).toEqual([]);
  });
});

describe("describeCommitBlockers", () => {
  it("names both the selected path and the blocking ancestor", () => {
    const message = describeCommitBlockers([
      { code: "deleted-ancestor-not-selected", path: "del/f1.txt", ancestor: "del" },
      { code: "copied-directory-partial-selection", path: "copydir/a.txt", ancestor: "copydir" },
    ]);
    expect(message).toContain("del/f1.txt");
    expect(message).toContain("del");
    expect(message).toContain("copydir/a.txt");
    expect(message).toContain("copydir");
  });
});
