import { describe, expect, it } from "vitest";
import {
  classifyConflictPostflight,
  type ConflictPostflightInventory,
} from "../../ui/src/lib/conflict-postflight.js";

function inventory(
  state: ConflictPostflightInventory["state"],
  conflictCount: number,
): ConflictPostflightInventory {
  return {
    state,
    conflicts: Array.from({ length: conflictCount }, (_, index) => ({ path: `file-${index}.txt` })),
  };
}

describe("conflict postflight classification", () => {
  it.each(["update", "switch", "merge", "patch-apply"])(
    "checks conflict-producing %s jobs",
    (jobKind) => {
      expect(classifyConflictPostflight(jobKind, inventory("complete", 0))).toEqual({
        state: "clean",
        conflictCount: 0,
        shouldReopenActivePrompt: false,
      });
    },
  );

  it.each(["checkout", "commit", "resolve", "revert", "cleanup", "unknown"])(
    "ignores non-conflict-producing %s jobs",
    (jobKind) => {
      expect(classifyConflictPostflight(jobKind, "scan-failed")).toBeUndefined();
    },
  );

  it("reopens the active prompt when a complete scan finds conflicts", () => {
    expect(classifyConflictPostflight("update", inventory("complete", 2))).toEqual({
      state: "conflicts",
      conflictCount: 2,
      shouldReopenActivePrompt: true,
    });
  });

  it("keeps a partial inventory distinct even when it found no conflicts", () => {
    expect(classifyConflictPostflight("switch", inventory("partial", 0))).toEqual({
      state: "partial",
      conflictCount: 0,
      shouldReopenActivePrompt: true,
    });
  });

  it("preserves the known conflict count without treating a partial scan as complete", () => {
    expect(classifyConflictPostflight("merge", inventory("partial", 1))).toEqual({
      state: "partial",
      conflictCount: 1,
      shouldReopenActivePrompt: true,
    });
  });

  it("keeps scan failure separate from a zero-conflict result", () => {
    expect(classifyConflictPostflight("patch-apply", "scan-failed")).toEqual({
      state: "scan-failed",
      shouldReopenActivePrompt: true,
    });
  });
});
