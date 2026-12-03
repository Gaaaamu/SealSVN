import { describe, expect, it } from "vitest";
import { buildDiffLineMapping, correspondingLine, splitDiffLines, type DiffSide } from "../src/lib/diff-line-mapping";
import { planScrollSync, type PaneScrollState } from "../src/lib/diff-scroll-sync";

const LINE_HEIGHT = 20;
const lines = (count: number) => splitDiffLines(Array.from({ length: count }, (_, index) => `line-${index}`).join("\n"));

function panes(
  counts: Partial<Record<DiffSide, number>>,
  viewportHeight = LINE_HEIGHT,
): Partial<Record<DiffSide, PaneScrollState>> {
  const result: Partial<Record<DiffSide, PaneScrollState>> = {};
  for (const [side, lines] of Object.entries(counts) as Array<[DiffSide, number]>) {
    result[side] = { scrollHeight: lines * LINE_HEIGHT, viewportHeight };
  }
  return result;
}

describe("planScrollSync", () => {
  it("follows the logical line across a leading insertion instead of copying scrollTop", () => {
    const mapping = buildDiffLineMapping({
      base: "a\nb\nc\nd\n",
      result: "inserted\na\nb\nc\nd\n",
    });

    // Scrolled to the second line of the result, which is base line 0.
    const decision = planScrollSync({
      mapping,
      source: "result",
      sourceTop: LINE_HEIGHT,
      lineHeight: LINE_HEIGHT,
      panes: panes({ result: 5, base: 4 }),
    });

    expect(decision).toEqual({ kind: "sync", requests: [{ side: "base", top: 0 }] });
  });

  it("follows the logical line even when the two panes are far apart in pixels", () => {
    // The result dropped the first ten base lines, so the same scroll offset
    // means very different content on each side. This is the case that copying
    // scrollTop gets wrong.
    const base = Array.from({ length: 40 }, (_, index) => `line-${index}`).join("\n");
    const result = Array.from({ length: 30 }, (_, index) => `line-${index + 10}`).join("\n");
    const mapping = buildDiffLineMapping({ base, result });
    expect(correspondingLine(mapping, "result", 0, "base")).toEqual({ line: 10, delta: 0 });
    expect(correspondingLine(mapping, "result", 9, "base")).toEqual({ line: 19, delta: 0 });

    const decision = planScrollSync({
      mapping,
      source: "result",
      sourceTop: 0,
      lineHeight: LINE_HEIGHT,
      panes: panes({ result: 30, base: 40 }),
    });

    // base scrolls to its line 10, not to the identical pixel offset 0.
    expect(decision).toEqual({ kind: "sync", requests: [{ side: "base", top: 10 * LINE_HEIGHT }] });
  });

  it("follows an exactly mapped line however far the panes have drifted apart", () => {
    // The result keeps only the first and last base lines. Result line 1 maps
    // exactly to base line 30, thirty lines below where the base pane sits, and
    // that is still the correct destination: `delta` measures how far a line had
    // to move to find an anchor, not how far the anchor sits from the viewport.
    const base = Array.from({ length: 31 }, (_, index) => `line-${index}`).join("\n");
    const mapping = buildDiffLineMapping({ base, result: "line-0\nline-30\n" });
    expect(correspondingLine(mapping, "result", 0, "base")).toEqual({ line: 0, delta: 0 });
    expect(correspondingLine(mapping, "result", 1, "base")).toEqual({ line: 30, delta: 0 });

    const plan = (sourceTop: number) => planScrollSync({
      mapping,
      source: "result",
      sourceTop,
      lineHeight: LINE_HEIGHT,
      panes: panes({ result: 2, base: 31 }),
    });
    expect(plan(0)).toEqual({ kind: "sync", requests: [{ side: "base", top: 0 }] });
    expect(plan(LINE_HEIGHT)).toEqual({ kind: "sync", requests: [{ side: "base", top: 30 * LINE_HEIGHT }] });
  });

  // `MAX_SCROLL_ANCHOR_DISTANCE` bounds how far a source line may sit from the
  // nearest anchor before the planner refuses to follow it. Real alignments
  // produce exact pairs (delta 0) or a run of unmatched lines, so this branch is
  // a guard against pathological input rather than a common path; it is left
  // deliberately untested-by-fixture rather than pinned with a synthetic mapping
  // that the alignment step could never generate.

  it("clamps a request to a pane that cannot scroll as far", () => {
    const mapping = buildDiffLineMapping({
      base: "a\nb\n",
      result: `a\n${Array.from({ length: 4 }, (_, index) => `r-${index}`).join("\n")}\nb\n`,
    });

    const decision = planScrollSync({
      mapping,
      source: "result",
      sourceTop: 3 * LINE_HEIGHT,
      lineHeight: LINE_HEIGHT,
      panes: {
        result: { scrollHeight: 6 * LINE_HEIGHT, viewportHeight: LINE_HEIGHT },
        base: { scrollHeight: 2 * LINE_HEIGHT, viewportHeight: LINE_HEIGHT },
      },
    });

    // base line 1 is its last line, so its top scroll offset is 1 * 20.
    expect(decision).toEqual({ kind: "sync", requests: [{ side: "base", top: LINE_HEIGHT }] });
  });

  it("reports independent scrolling when there is no usable mapping", () => {
    const mapping = buildDiffLineMapping({ base: "a\nb\n", result: "a\nb\n" });
    const huge = buildDiffLineMapping({
      base: Array.from({ length: 4500 }, (_, index) => `l-${index}`).join("\n"),
      result: "x\n",
    });

    expect(planScrollSync({
      mapping,
      source: "base",
      sourceTop: 0,
      lineHeight: 0,
      panes: panes({ base: 2, result: 2 }),
    })).toEqual({ kind: "independent", reason: "unmapped" });

    expect(planScrollSync({
      mapping: huge,
      source: "result",
      sourceTop: 0,
      lineHeight: LINE_HEIGHT,
      panes: panes({ result: 1, base: 4500 }),
    })).toEqual({ kind: "independent", reason: "too-large" });
  });

  it("syncs every mapped pane from one source position", () => {
    // A realistic four-side conflict: the result carries a line inserted at the
    // top and the incoming side added one in the middle. Scrolling the result
    // must move the other panes to the right logical line, each to a different
    // pixel offset.
    const mapping = buildDiffLineMapping({
      base: "a\nb\nc\nd\n",
      mine: "x\na\nb\nc\nd\n",
      incoming: "a\nb\ny\nc\nd\n",
      result: "x\na\nb\ny\nc\nd\n",
    });

    expect(planScrollSync({
      mapping,
      source: "result",
      sourceTop: 2 * LINE_HEIGHT,
      lineHeight: LINE_HEIGHT,
      panes: panes({ result: 6, mine: 5, incoming: 6, base: 4 }),
    })).toEqual({
      kind: "sync",
      requests: [
        { side: "mine", top: 2 * LINE_HEIGHT },
        { side: "incoming", top: LINE_HEIGHT },
        { side: "base", top: LINE_HEIGHT },
      ],
    });
  });

  it("ignores sides that the mapping does not carry", () => {
    const mapping = buildDiffLineMapping({ mine: "a\nb\n", incoming: "a\nb\n" });
    const decision = planScrollSync({
      mapping,
      source: "mine",
      sourceTop: LINE_HEIGHT,
      lineHeight: LINE_HEIGHT,
      panes: panes({ mine: 2, incoming: 2, base: 2 }),
    });

    // `base` is absent from this two-way mapping, so it is never requested and
    // the incoming pane still follows, clamped to the less it can scroll.
    expect(decision).toEqual({ kind: "sync", requests: [{ side: "incoming", top: LINE_HEIGHT }] });
  });
});
