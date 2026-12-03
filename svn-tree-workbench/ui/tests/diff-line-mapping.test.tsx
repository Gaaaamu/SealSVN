import { describe, expect, it } from "vitest";
import {
  buildDiffLineMapping,
  correspondingLine,
  mappingIsUsable,
  pairLines,
  splitDiffLines,
} from "../src/lib/diff-line-mapping";

const lines = (value: string) => splitDiffLines(value);

describe("splitDiffLines", () => {
  it("keeps whether the final line ended with a newline", () => {
    expect(lines("a\nb\n")).toEqual([
      { index: 0, text: "a", hasNewline: true },
      { index: 1, text: "b", hasNewline: true },
    ]);
    expect(lines("a\nb")).toEqual([
      { index: 0, text: "a", hasNewline: true },
      { index: 1, text: "b", hasNewline: false },
    ]);
    expect(lines("a\r\nb\rc")).toEqual([
      { index: 0, text: "a", hasNewline: true },
      { index: 1, text: "b", hasNewline: true },
      { index: 2, text: "c", hasNewline: false },
    ]);
  });

  it("treats an empty text as zero lines, not one blank line", () => {
    expect(lines("")).toEqual([]);
    expect(lines("\n")).toEqual([{ index: 0, text: "", hasNewline: true }]);
  });
});

describe("pairLines", () => {
  it("does not re-label every following line after a leading insertion", () => {
    const left = lines("a\nb\nc");
    const right = lines("new\na\nb\nc");
    const { forward } = pairLines(left, right);

    // Only the inserted line is unpaired; a, b and c keep their identity, which
    // is exactly what stops a first-line insertion from marking everything
    // below it as changed.
    expect([...forward.entries()].sort(([a], [b]) => a - b)).toEqual([[0, 1], [1, 2], [2, 3]]);
    expect([...forward.keys()]).not.toContain(3);
  });

  it("pairs across a middle insertion, a deletion, and repeated lines", () => {
    const left = lines("keep\ndup\ndup\nremoved\ntail");
    const right = lines("keep\ndup\ndup\ninserted\ntail");
    const { forward } = pairLines(left, right);

    expect(forward.get(0)).toBe(0);
    expect(forward.get(1)).toBe(1);
    expect(forward.get(2)).toBe(2);
    expect(forward.has(3)).toBe(false);
    expect(forward.get(4)).toBe(4);
  });

  it("still aligns a side that only differs by its final newline", () => {
    const left = lines("a\nb");
    const right = lines("a\nb\n");
    const { forward } = pairLines(left, right);

    // Content lines correspond; the newline difference is carried by
    // `hasNewline` on each line rather than by breaking the alignment.
    expect(forward.get(0)).toBe(0);
    expect(forward.get(1)).toBe(1);
    expect(left[1]!.hasNewline).toBe(false);
    expect(right[1]!.hasNewline).toBe(true);
  });
});

describe("buildDiffLineMapping", () => {
  it("maps a leading insertion to the same logical position on every side", () => {
    const mapping = buildDiffLineMapping({
      base: "a\nb\nc\n",
      mine: "x\na\nb\nc\n",
      incoming: "a\nb\ny\nc\n",
      result: "x\na\nb\ny\nc\n",
    });

    expect(mapping.coarse).toBe(false);
    // Result line 0 is the inserted "x": present in mine, absent in base. It
    // snaps to the following shared line, which is line 0 on every other side.
    expect(correspondingLine(mapping, "result", 0, "mine")).toEqual({ line: 0, delta: 0 });
    expect(correspondingLine(mapping, "result", 0, "base")).toEqual({ line: 0, delta: 1 });
    expect(correspondingLine(mapping, "result", 0, "incoming")).toEqual({ line: 0, delta: 1 });
    // "a" is line 1 in the result, line 0 in base and line 1 in mine.
    expect(correspondingLine(mapping, "result", 1, "base")).toEqual({ line: 0, delta: 0 });
    expect(correspondingLine(mapping, "result", 1, "mine")).toEqual({ line: 1, delta: 0 });
    // "c" moved down differently on each side but still resolves exactly.
    expect(correspondingLine(mapping, "result", 4, "base")).toEqual({ line: 2, delta: 0 });
    expect(correspondingLine(mapping, "result", 4, "incoming")).toEqual({ line: 3, delta: 0 });
  });

  it("falls back to the nearest anchor and reports how far it had to move", () => {
    const mapping = buildDiffLineMapping({
      base: "a\nb\nc\n",
      result: "a\nadded-1\nadded-2\nb\nc\n",
    });

    // An inserted run pins to the line that follows it, so scrolling inside the
    // run does not drag the other panes down to the previous paragraph. The
    // delta says how many source lines away the anchor actually is.
    expect(correspondingLine(mapping, "result", 1, "base")).toEqual({ line: 1, delta: 2 });
    expect(correspondingLine(mapping, "result", 2, "base")).toEqual({ line: 1, delta: 1 });
    expect(correspondingLine(mapping, "result", 3, "base")).toEqual({ line: 1, delta: 0 });
    expect(correspondingLine(mapping, "result", 4, "base")).toEqual({ line: 2, delta: 0 });
  });

  it("maps between two non-result sides through the aligned blocks", () => {
    const mapping = buildDiffLineMapping({
      base: "a\nb\nc\n",
      mine: "a\nb\nlocal\nc\n",
      incoming: "a\nb\nc\n",
    });

    // No result side: the mapping anchors on incoming (the last present side).
    expect(mappingIsUsable(mapping)).toBe(true);
    // "local" exists only in mine, so it pins to the following shared line (c).
    expect(correspondingLine(mapping, "mine", 2, "incoming")).toEqual({ line: 2, delta: 1 });
    expect(correspondingLine(mapping, "mine", 3, "incoming")).toEqual({ line: 2, delta: 0 });
    expect(correspondingLine(mapping, "mine", 0, "base")).toEqual({ line: 0, delta: 0 });
  });

  it("reports a two-way conflict without inventing a base alignment", () => {
    const mapping = buildDiffLineMapping({ mine: "a\nlocal\n", incoming: "a\nincoming\n" });

    expect(mapping.sides.base).toEqual([]);
    expect(correspondingLine(mapping, "mine", 0, "incoming")).toEqual({ line: 0, delta: 0 });
    // Both edited lines are unmatched, so neither side can place the other;
    // the caller falls back to a nearby anchor rather than a fabricated pair.
    expect(correspondingLine(mapping, "mine", 1, "incoming")).toEqual({ line: 0, delta: -1 });
  });

  it("records the gaps it could not pair, on both sides", () => {
    const mapping = buildDiffLineMapping({ base: "a\nb\n", result: "a\nonly-here\nb\n" });

    // The inserted result line has no base counterpart, and the base line that
    // ends the file is still anchored.
    expect(mapping.gaps).toEqual([{ side: "result", start: 1, end: 2 }]);
  });

  it("marks a base line that the result dropped as a base gap", () => {
    const mapping = buildDiffLineMapping({ base: "a\ndropped\nb\n", result: "a\nb\n" });

    expect(mapping.gaps).toEqual([{ side: "base", start: 1, end: 2 }]);
  });

  it("degrades to a coarse mapping instead of freezing on a huge input", () => {
    const big = Array.from({ length: 4500 }, (_, index) => `line-${index}`).join("\n");
    const mapping = buildDiffLineMapping({ base: big, result: "changed\n" });

    expect(mapping.coarse).toBe(true);
    expect(mappingIsUsable(mapping)).toBe(false);
    // A coarse mapping refuses to claim a correspondence rather than guessing.
    expect(correspondingLine(mapping, "result", 0, "base")).toBeUndefined();
  });

  it("never claims a correspondence when a side is missing entirely", () => {
    const mapping = buildDiffLineMapping({ base: "a\n", result: "" });
    expect(correspondingLine(mapping, "result", 0, "base")).toBeUndefined();
  });
});
