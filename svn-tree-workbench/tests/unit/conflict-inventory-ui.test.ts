import { describe, expect, it } from "vitest";
import { mergeConflictInventory } from "../../ui/src/lib/conflict-inventory.js";
import type { ConflictInventory, ConflictTarget } from "../../ui/src/types.js";

function target(path: string, ownerPath = ".", stale = false): ConflictTarget {
  return {
    path,
    itemStatus: "conflicted",
    propertyStatus: "none",
    treeConflicted: false,
    owner: {
      kind: ownerPath === "." ? "working-copy" : "external",
      path: ownerPath,
      scopePath: `C:\\wc\\${ownerPath}`,
      workingCopyRoot: `C:\\wc\\${ownerPath}`,
    },
    ...(stale ? { stale: true } : {}),
  };
}

function inventory(
  state: ConflictInventory["state"],
  conflicts: ConflictTarget[],
): ConflictInventory {
  return {
    generatedAt: "2026-07-23T00:00:00.000Z",
    state,
    conflicts,
    issues: state === "partial"
      ? [{ ownerKind: "external", ownerPath: "vendor", stage: "status", message: "unavailable" }]
      : [],
  };
}

describe("mergeConflictInventory", () => {
  it("keeps omitted last-known conflicts as stale when a scan is partial", () => {
    const previous = inventory("complete", [
      target("current.txt"),
      target("vendor/still-known.txt", "vendor"),
    ]);
    const next = inventory("partial", [target("current.txt")]);

    expect(mergeConflictInventory(previous, next).conflicts).toEqual([
      target("current.txt"),
      target("vendor/still-known.txt", "vendor", true),
    ]);
  });

  it("lets a complete scan remove old conflicts and clears stale markers", () => {
    const previous = inventory("partial", [target("old.txt", ".", true)]);
    const next = inventory("complete", [target("current.txt", ".", true)]);

    expect(mergeConflictInventory(previous, next).conflicts).toEqual([target("current.txt")]);
  });

  it("prefers a current result over the stale copy of the same conflict", () => {
    const previous = inventory("partial", [target("same.txt", ".", true)]);
    const next = inventory("partial", [target("same.txt")]);

    expect(mergeConflictInventory(previous, next).conflicts).toEqual([target("same.txt")]);
  });
});
