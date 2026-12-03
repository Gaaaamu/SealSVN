import { describe, expect, it } from "vitest";
import {
  applyResultConflictChoice,
  ConflictMarkerRangeError,
  decideConflictAdvance,
  isConflictDiscardIntentCurrent,
  nextConflictTargetId,
  nextHunkIndexAfterResolution,
  scanResultConflictMarkers,
  stepResultConflictHunk,
} from "../../ui/src/lib/conflict-navigation.js";

function markerBlock(mine: string, incoming: string): string {
  return `<<<<<<< mine\n${mine}\n=======\n${incoming}\n>>>>>>> incoming\n`;
}

describe("conflict file navigation", () => {
  it("selects the next surviving target in the user's previous order", () => {
    expect(nextConflictTargetId(["a", "b", "c"], "b", ["a", "c"])).toBe("c");
    expect(nextConflictTargetId(["a", "b", "c"], "c", ["a", "b"])).toBe("a");
    expect(nextConflictTargetId(["a", "b", "c"], "a", ["b", "c"], -1)).toBe("c");
  });

  it("uses newly inserted targets only after no prior neighbor survives", () => {
    expect(nextConflictTargetId(["a", "b", "c"], "b", ["new", "c", "a"])).toBe("c");
    expect(nextConflictTargetId(["a", "b"], "b", ["new"])).toBe("new");
    expect(nextConflictTargetId(["a", "b"], "b", ["new", "other"], -1)).toBe("other");
  });

  it("handles unknown current targets and an empty result deterministically", () => {
    expect(nextConflictTargetId(["a"], "missing", ["x", "y"])).toBe("x");
    expect(nextConflictTargetId(["a"], "missing", ["x", "y"], -1)).toBe("y");
    expect(nextConflictTargetId(["a"], "a", [])).toBeUndefined();
  });

  it("advances only from the exact job's complete postflight inventory", () => {
    const pending = {
      jobId: "job-2",
      token: 4,
      resolvedPath: "b",
      previousPaths: ["a", "b", "c"],
      succeeded: true,
    };

    expect(decideConflictAdvance(pending, undefined, ["a", "c"])).toEqual({ kind: "waiting" });
    expect(decideConflictAdvance(pending, {
      jobId: "older-job",
      inventoryState: "complete",
    }, ["a", "c"])).toEqual({ kind: "waiting" });
    expect(decideConflictAdvance(pending, {
      jobId: "job-2",
      inventoryState: "partial",
    }, ["a", "c"])).toEqual({ kind: "stay", reason: "inventory-unverified" });
    expect(decideConflictAdvance(pending, {
      jobId: "job-2",
      inventoryState: "failed",
    }, ["a", "c"])).toEqual({ kind: "stay", reason: "inventory-unverified" });
    expect(decideConflictAdvance(pending, {
      jobId: "job-2",
      inventoryState: "complete",
    }, ["a", "b", "c"])).toEqual({ kind: "stay", reason: "still-conflicted" });
    expect(decideConflictAdvance(pending, {
      jobId: "job-2",
      inventoryState: "complete",
    }, ["a", "c"])).toEqual({ kind: "advance", nextPath: "c" });
    expect(decideConflictAdvance(pending, {
      jobId: "job-2",
      inventoryState: "complete",
    }, [])).toEqual({ kind: "advance" });
  });

  it("waits for write success even if a matching inventory arrives first", () => {
    expect(decideConflictAdvance({
      jobId: "job",
      token: 1,
      resolvedPath: "a",
      previousPaths: ["a"],
      succeeded: false,
    }, {
      jobId: "job",
      inventoryState: "complete",
    }, [])).toEqual({ kind: "waiting" });
  });

  it("applies a delayed discard intent only to its still-current draft and target", () => {
    const intent = {
      originPath: "a.txt",
      targetPath: "b.txt",
      draftVersion: 7,
      navigationIntent: 3,
    };
    const current = {
      selectedPath: "a.txt",
      draftVersion: 7,
      navigationIntent: 3,
      paths: ["a.txt", "b.txt"],
    };

    expect(isConflictDiscardIntentCurrent(intent, current)).toBe(true);
    expect(isConflictDiscardIntentCurrent(intent, { ...current, selectedPath: "c.txt" })).toBe(false);
    expect(isConflictDiscardIntentCurrent(intent, { ...current, draftVersion: 8 })).toBe(false);
    expect(isConflictDiscardIntentCurrent(intent, { ...current, navigationIntent: 4 })).toBe(false);
    expect(isConflictDiscardIntentCurrent(intent, { ...current, paths: ["a.txt"] })).toBe(false);
  });
});

describe("current-result conflict marker navigation", () => {
  it("reparses two-way and diff3 hunks while preserving their line endings", () => {
    const value = [
      "before\r\n",
      "<<<<<<< .mine\r\n",
      "mine\r\n",
      "||||||| .r3\r\n",
      "base\r\n",
      "=======\r\n",
      "incoming\r\n",
      ">>>>>>> .r4\r\n",
      markerBlock("mine-2", "incoming-2"),
      "after\r\n",
    ].join("");
    const scan = scanResultConflictMarkers(value);

    expect(scan.malformed).toBe(false);
    expect(scan.hunks).toHaveLength(2);
    expect(scan.hunks[0]).toMatchObject({
      mine: "mine\r\n",
      base: "base\r\n",
      incoming: "incoming\r\n",
      labels: { mine: ".mine", base: ".r3", incoming: ".r4" },
    });
    expect(value.slice(scan.hunks[0]!.start, scan.hunks[0]!.end)).toContain(">>>>>>> .r4\r\n");
  });

  it("removes accepted hunks from the next scan and advances at the same position", () => {
    const value = `before\n${markerBlock("A", "B")}middle\n${markerBlock("C", "D")}after\n`;
    const initial = scanResultConflictMarkers(value);
    const afterFirst = applyResultConflictChoice(value, initial.hunks[0]!, "incoming");
    const rescanned = scanResultConflictMarkers(afterFirst);

    expect(afterFirst).toContain("B\n");
    expect(rescanned.hunks).toHaveLength(1);
    expect(rescanned.hunks[0]?.mine).toBe("C\n");
    expect(nextHunkIndexAfterResolution(0, rescanned.hunks.length)).toBe(0);
    expect(nextHunkIndexAfterResolution(1, rescanned.hunks.length)).toBe(0);
    expect(nextHunkIndexAfterResolution(0, 0)).toBeUndefined();
  });

  it("detects markers inserted into the current result and distinguishes duplicate content by range", () => {
    const duplicate = markerBlock("same", "same-incoming");
    const value = `${duplicate}between\n${duplicate}`;
    const scan = scanResultConflictMarkers(value);

    expect(scan.hunks).toHaveLength(2);
    expect(scan.hunks[0]?.start).toBe(0);
    expect(scan.hunks[1]!.start).toBeGreaterThan(scan.hunks[0]!.end);
    const resolvedSecond = applyResultConflictChoice(value, scan.hunks[1]!, "mine");
    const remaining = scanResultConflictMarkers(resolvedSecond);
    expect(remaining.hunks).toHaveLength(1);
    expect(remaining.hunks[0]?.start).toBe(0);
  });

  it("reports incomplete, orphaned, and nested markers as malformed without inventing a hunk", () => {
    const samples = [
      "<<<<<<< mine\nlocal\n=======\nincoming\n",
      "orphan\n>>>>>>> incoming\n",
      "<<<<<<< mine\nouter\n<<<<<<< nested\nnested\n=======\nincoming\n>>>>>>> end\n",
    ];
    for (const value of samples) {
      expect(scanResultConflictMarkers(value)).toEqual({ hunks: [], malformed: true });
    }
  });

  it("keeps complete hunks usable while exposing unrelated malformed markers", () => {
    const value = `${markerBlock("mine", "incoming")}=======\n`;
    const scan = scanResultConflictMarkers(value);
    expect(scan.hunks).toHaveLength(1);
    expect(scan.malformed).toBe(true);
  });

  it("wraps marker navigation and applies all supported choices", () => {
    expect(stepResultConflictHunk(3, 0, -1)).toBe(2);
    expect(stepResultConflictHunk(3, 2, 1)).toBe(0);
    expect(stepResultConflictHunk(0, 0, 1)).toBeUndefined();

    const value = markerBlock("mine", "incoming");
    const hunk = scanResultConflictMarkers(value).hunks[0]!;
    expect(applyResultConflictChoice(value, hunk, "mine")).toBe("mine\n");
    expect(applyResultConflictChoice(value, hunk, "incoming")).toBe("incoming\n");
    expect(applyResultConflictChoice(value, hunk, "both")).toBe("mine\nincoming\n");
    // the failure is a typed reason the caller localizes, not a
    // message string the UI would have to show verbatim.
    expect(() => applyResultConflictChoice(`prefix\n${value}`, hunk, "mine"))
      .toThrow(ConflictMarkerRangeError);
    try {
      applyResultConflictChoice(`prefix\n${value}`, hunk, "mine");
    } catch (error) {
      expect((error as ConflictMarkerRangeError).reason).toBe("stale");
    }
  });

  it("handles EOF, CR-only, astral text, and edits before the current hunk", () => {
    const eof = "<<<<<<< mine\nlocal\n=======\nincoming\n>>>>>>> incoming";
    expect(scanResultConflictMarkers(eof).hunks[0]?.end).toBe(eof.length);

    const crOnly = "<<<<<<< mine\rlocal\r=======\rincoming\r>>>>>>> incoming\r";
    expect(scanResultConflictMarkers(crOnly)).toMatchObject({
      malformed: false,
      hunks: [{ mine: "local\r", incoming: "incoming\r" }],
    });

    const astralPrefix = `😀 heading\n${markerBlock("mine", "incoming")}`;
    const astralScan = scanResultConflictMarkers(astralPrefix);
    expect(astralScan.hunks[0]?.start).toBe("😀 heading\n".length);

    const editedPrefix = `inserted\n${astralPrefix}`;
    const editedScan = scanResultConflictMarkers(editedPrefix);
    expect(applyResultConflictChoice(editedPrefix, editedScan.hunks[0]!, "incoming"))
      .toBe("inserted\n😀 heading\nincoming\n");
  });

  it("does not treat indented or overlong marker-like lines as conflict syntax", () => {
    const value = [
      " <<<<<<< mine\n",
      "local\n",
      "========\n",
      "incoming\n",
      ">>>>>>>> incoming\n",
    ].join("");
    expect(scanResultConflictMarkers(value)).toEqual({ hunks: [], malformed: false });
  });
});
