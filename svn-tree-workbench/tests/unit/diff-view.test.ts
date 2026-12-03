import { describe, expect, it, vi } from "vitest";
import {
  DIFF_OVERSCAN_ROWS,
  DIFF_ROW_HEIGHT,
  DIFF_VIRTUALIZATION_THRESHOLD,
  beginDiffCopyRequest,
  copyRawDiff,
  createDiffCopyRequestGate,
  diffCopyRequestIsCurrent,
  diffRenderWindow,
  diffTableMinWidth,
  matchingDiffLineIndexes,
  shouldNavigateDiffSearch,
  stepDiffMatch,
  syncDiffCopyRequestContext,
} from "../../ui/src/lib/diff-view.js";
import type { DiffLine } from "../../ui/src/types.js";

function lines(...text: string[]): DiffLine[] {
  return text.map((value) => ({ type: "context", text: value }));
}

describe("diff viewport window", () => {
  it("keeps small diffs fully mounted", () => {
    expect(diffRenderWindow(DIFF_VIRTUALIZATION_THRESHOLD, {
      scrollTop: 40_000,
      viewportHeight: 100,
    })).toEqual({
      virtualized: false,
      start: 0,
      end: DIFF_VIRTUALIZATION_THRESHOLD,
      totalHeight: DIFF_VIRTUALIZATION_THRESHOLD * DIFF_ROW_HEIGHT,
    });
  });

  it("bounds a large diff to the visible rows plus overscan", () => {
    expect(diffRenderWindow(20_000, {
      scrollTop: 0,
      viewportHeight: 400,
    })).toEqual({
      virtualized: true,
      start: 0,
      end: 20 + DIFF_OVERSCAN_ROWS,
      totalHeight: 20_000 * DIFF_ROW_HEIGHT,
    });

    const window = diffRenderWindow(20_000, {
      scrollTop: 10_000,
      viewportHeight: 400,
    });

    expect(window).toEqual({
      virtualized: true,
      start: 500 - DIFF_OVERSCAN_ROWS,
      end: 520 + DIFF_OVERSCAN_ROWS,
      totalHeight: 20_000 * DIFF_ROW_HEIGHT,
    });
  });

  it("clamps stale scroll positions after a diff shrinks", () => {
    expect(diffRenderWindow(3_000, {
      scrollTop: Number.MAX_SAFE_INTEGER,
      viewportHeight: 200,
    })).toMatchObject({
      start: 2_990 - DIFF_OVERSCAN_ROWS,
      end: 3_000,
    });
    expect(diffRenderWindow(-1, {
      scrollTop: -20,
      viewportHeight: -1,
    })).toEqual({ virtualized: false, start: 0, end: 0, totalHeight: 0 });
  });
});

describe("large diff navigation", () => {
  it("finds case-insensitive matches and wraps in both directions", () => {
    const matches = matchingDiffLineIndexes(
      lines("alpha", "Beta value", "other", "beta again"),
      "BETA",
    );

    expect(matches).toEqual([1, 3]);
    expect(stepDiffMatch(matches, undefined, 1)).toBe(1);
    expect(stepDiffMatch(matches, 1, 1)).toBe(3);
    expect(stepDiffMatch(matches, 3, 1)).toBe(1);
    expect(stepDiffMatch(matches, 3, -1)).toBe(1);
    expect(stepDiffMatch(matches, 1, -1)).toBe(3);
    expect(stepDiffMatch([], 1, 1)).toBeUndefined();
  });

  it("keeps horizontal width stable across viewport windows", () => {
    expect(diffTableMinWidth(lines("short", "1234567890"))).toBe(436);
    expect(diffTableMinWidth(lines("\tvalue"))).toBe(436);
    expect(diffTableMinWidth(lines("x".repeat(100)))).toBe(916);
    expect(diffTableMinWidth(lines("x".repeat(20_000)))).toBe(65_652);
    expect(diffTableMinWidth(lines("界".repeat(50)))).toBe(916);
  });

  it("copies the complete raw diff without rebuilding it from rendered lines", async () => {
    const writeText = vi.fn(async () => undefined);
    const raw = "Index: a.txt\r\n--- a.txt\r\n+++ a.txt\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n";

    await copyRawDiff(raw, { writeText });

    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText).toHaveBeenCalledWith(raw);
    await expect(copyRawDiff(raw, undefined)).rejects.toThrow(/clipboard access is unavailable/i);
  });

  it("accepts only the latest copy result for the current diff context", () => {
    const firstContext = {};
    const secondContext = {};
    const returnedFirstContext = {};
    const gate = createDiffCopyRequestGate(firstContext);
    const firstAttempt = beginDiffCopyRequest(gate, firstContext);
    const secondAttempt = beginDiffCopyRequest(gate, firstContext);

    expect(diffCopyRequestIsCurrent(gate, firstAttempt, firstContext)).toBe(false);
    expect(diffCopyRequestIsCurrent(gate, secondAttempt, firstContext)).toBe(true);

    syncDiffCopyRequestContext(gate, secondContext);
    expect(diffCopyRequestIsCurrent(gate, secondAttempt, secondContext)).toBe(false);

    syncDiffCopyRequestContext(gate, returnedFirstContext);
    expect(diffCopyRequestIsCurrent(gate, secondAttempt, returnedFirstContext)).toBe(false);
  });

  it("navigates only from a non-composing Enter in the search input", () => {
    const input = new EventTarget();
    const button = new EventTarget();

    expect(shouldNavigateDiffSearch(
      { key: "Enter", isComposing: false, target: input } as KeyboardEvent,
      input,
    )).toBe(true);
    expect(shouldNavigateDiffSearch(
      { key: "Enter", isComposing: false, target: button } as KeyboardEvent,
      input,
    )).toBe(false);
    expect(shouldNavigateDiffSearch(
      { key: "Enter", isComposing: true, target: input } as KeyboardEvent,
      input,
    )).toBe(false);
    expect(shouldNavigateDiffSearch(
      { key: "Space", isComposing: false, target: input } as KeyboardEvent,
      input,
    )).toBe(false);
  });
});
