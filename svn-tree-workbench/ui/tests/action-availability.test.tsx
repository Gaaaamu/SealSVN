import { describe, expect, it } from "vitest";
import type { StatusItem } from "../src/types";
import { resolveActionAvailability } from "../src/lib/action-availability";

function item(path: string, itemStatus: string, isVersioned: boolean): StatusItem {
  return {
    path,
    absolutePath: `D:\\fixture\\${path}`,
    name: path,
    itemStatus,
    propertyStatus: "none",
    isVersioned,
    isDirectory: false,
    treeConflicted: false,
  };
}

// These predicates mirror the server-side guards so the UI explains a block
// instead of silently dropping paths: commit/revert reject unversioned targets
// (svn-service.ts commit planner and revert planner), Add to SVN rejects
// anything already versioned (unversioned-tree.ts).
describe("resolveActionAvailability", () => {
  it("allows commit and revert for versioned changed paths only", () => {
    const versioned = item("modified.txt", "modified", true);
    const unversioned = item("new.txt", "unversioned", false);

    expect(resolveActionAvailability("commit", [versioned])).toEqual({ available: true, blocked: [] });
    expect(resolveActionAvailability("revert", [versioned])).toEqual({ available: true, blocked: [] });
    expect(resolveActionAvailability("commit", [versioned, unversioned])).toEqual({
      available: false,
      blocked: [{ reason: "versioned-required", paths: ["new.txt"] }],
    });
    expect(resolveActionAvailability("revert", [unversioned])).toEqual({
      available: false,
      blocked: [{ reason: "versioned-required", paths: ["new.txt"] }],
    });
  });

  it("blocks commit, but not revert, for text, property and tree conflicts", () => {
    const modified = item("modified.txt", "modified", true);
    const text = item("text.txt", "conflicted", true);
    const property = { ...item("prop.txt", "modified", true), propertyStatus: "conflicted" };
    const tree = { ...item("tree.txt", "modified", true), treeConflicted: true };
    const unversioned = item("new.txt", "unversioned", false);

    expect(resolveActionAvailability("commit", [modified, text, property, tree, unversioned])).toEqual({
      available: false,
      blocked: [
        { reason: "conflict-resolution-required", paths: ["text.txt", "prop.txt", "tree.txt"] },
        { reason: "versioned-required", paths: ["new.txt"] },
      ],
    });
    expect(resolveActionAvailability("revert", [text])).toEqual({ available: true, blocked: [] });
  });

  it("allows Add to SVN for unversioned paths only", () => {
    const versioned = item("modified.txt", "modified", true);
    const unversioned = item("new.txt", "unversioned", false);

    expect(resolveActionAvailability("add", [unversioned])).toEqual({ available: true, blocked: [] });
    expect(resolveActionAvailability("add", [unversioned, versioned])).toEqual({
      available: false,
      blocked: [{ reason: "unversioned-required", paths: ["modified.txt"] }],
    });
  });

  it("treats an unversioned item carrying versioned metadata as blocked for commit", () => {
    const stale = item("ghost.txt", "unversioned", true);

    expect(resolveActionAvailability("commit", [stale]).available).toBe(false);
    expect(resolveActionAvailability("add", [stale])).toEqual({ available: true, blocked: [] });
  });

  it("keeps an empty selection unavailable without naming block reasons", () => {
    expect(resolveActionAvailability("commit", [])).toEqual({ available: false, blocked: [] });
    expect(resolveActionAvailability("revert", [])).toEqual({ available: false, blocked: [] });
    expect(resolveActionAvailability("add", [])).toEqual({ available: false, blocked: [] });
  });
});
