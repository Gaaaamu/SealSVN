// behaviour coverage. The four conflict panes follow their real line
// correspondence instead of sharing one pixel offset.
//
// Known boundary (S2): the side panes still render every artifact line as a
// static block. `.conflict-code-line` is a fixed-height row and the result
// editor is a single native textarea, so this is a paint cost rather than a
// correctness one, and virtualizing the panes would have to agree with the
// shared block window the scroll sync relies on. Virtualization is therefore
// deferred until a real fixture shows it is the bottleneck, not added blind.
import { describe, expect, it } from "vitest";
import { buildDiffLineMapping, type DiffSide } from "../src/lib/diff-line-mapping";
import { applyPaneScroll, type PaneLike } from "../src/lib/diff-scroll-sync";

const ROW_HEIGHT = 15.5;
const VIEWPORT = 15.5;

function pane(lineCount: number, scrollTop = 0): PaneLike {
  return { scrollHeight: lineCount * ROW_HEIGHT, clientHeight: VIEWPORT, scrollTop };
}

type Panes = Partial<Record<DiffSide, PaneLike>>;

function apply(
  mapping: ReturnType<typeof buildDiffLineMapping>,
  source: DiffSide,
  sourceTop: number,
  panes: Panes,
  sourceLeft = 0,
) {
  return applyPaneScroll({ mapping, source, sourceTop, sourceLeft, lineHeight: ROW_HEIGHT, panes });
}

/** Long enough that the panes can actually scroll in the fixture. */
const BODY = Array.from({ length: 15 }, (_, index) => `line-${index}`).join("\n");
const SHIFTED = `inserted\n${BODY}`;

describe("applyPaneScroll", () => {
  it("moves the other panes to the corresponding line instead of the same offset", () => {
    // mine and the result carry one extra leading line, so an identical pixel
    // offset means different content on each side. This is exactly the drift a
    // scrollTop copy produces.
    const mapping = buildDiffLineMapping({
      base: `${BODY}\n`,
      mine: `${SHIFTED}\n`,
      incoming: `${BODY}\n`,
      result: `${SHIFTED}\n`,
    });

    const application = apply(mapping, "result", 10 * ROW_HEIGHT, {
      base: pane(15),
      mine: pane(16),
      incoming: pane(15),
      result: pane(16, 10 * ROW_HEIGHT),
    });

    // The sides without the inserted line land one row higher than the side
    // that has it - the four panes are deliberately NOT at one shared offset.
    expect(application).toEqual({
      writes: [
        { side: "base", top: 9 * ROW_HEIGHT },
        { side: "mine", top: 10 * ROW_HEIGHT },
        { side: "incoming", top: 9 * ROW_HEIGHT },
      ],
      left: 0,
      held: false,
    });
  });

  it("skips a pane that is already at the target offset", () => {
    const mapping = buildDiffLineMapping({ base: `${BODY}\n`, result: `${BODY}\n` });

    const application = apply(mapping, "result", 5 * ROW_HEIGHT, {
      base: pane(15, 5 * ROW_HEIGHT),
      result: pane(15, 5 * ROW_HEIGHT),
    });

    // Writing an unchanged offset would only dispatch a scroll event for
    // nothing, which is what keeps a programmatic sync from re-triggering.
    expect(application).toEqual({ writes: [], left: 0, held: false });
  });

  it("shares the horizontal offset so the panes stay on the same columns", () => {
    const mapping = buildDiffLineMapping({ base: `${BODY}\n`, result: `${BODY}\n` });

    const application = apply(mapping, "result", 0, { base: pane(15), result: pane(15) }, 42);

    expect(application?.left).toBe(42);
  });

  it("holds the panes when the nearest shared line is out of reach", () => {
    // The result keeps only the first and last base line, so a line in the
    // middle has no counterpart anywhere near it.
    const base = Array.from({ length: 31 }, (_, index) => `line-${index}`).join("\n");
    const result = ["line-0", ...Array.from({ length: 10 }, () => "unmatched"), "line-30"].join("\n");
    const mapping = buildDiffLineMapping({ base, result });

    const application = apply(mapping, "result", 1 * ROW_HEIGHT, {
      base: pane(31),
      result: pane(12, ROW_HEIGHT),
    });

    expect(application).toEqual({ writes: [], left: 0, held: true });
  });

  it("does not link panes when the mapping is coarse", () => {
    const huge = Array.from({ length: 4500 }, (_, index) => `line-${index}`).join("\n");
    const mapping = buildDiffLineMapping({ base: huge, result: "changed\n" });

    // A coarse mapping refuses to move anything rather than guessing.
    expect(apply(mapping, "result", 0, { base: pane(4500), result: pane(1) }))
      .toEqual({ writes: [], left: 0, held: true });
  });

  it("ignores a missing source pane, an empty side, and a non-positive row height", () => {
    const mapping = buildDiffLineMapping({ base: `${BODY}\n`, result: `${BODY}\n` });

    expect(apply(mapping, "result", 0, { base: pane(15) })).toBeUndefined();
    expect(applyPaneScroll({
      mapping,
      source: "result",
      sourceTop: 0,
      sourceLeft: 0,
      lineHeight: 0,
      panes: { base: pane(15), result: pane(15) },
    })).toBeUndefined();

    const empty = buildDiffLineMapping({ base: `${BODY}\n`, result: "" });
    expect(apply(empty, "result", 0, { base: pane(15), result: pane(0) })).toBeUndefined();
  });

  it("moves only the sides the mapping carries", () => {
    const mapping = buildDiffLineMapping({ mine: `${BODY}\n`, result: `${BODY}\n` });

    const application = apply(mapping, "result", 5 * ROW_HEIGHT, {
      mine: pane(15),
      result: pane(15, 5 * ROW_HEIGHT),
    });

    // base and incoming are absent from this two-way mapping, so they are
    // never requested.
    expect(application?.writes).toEqual([{ side: "mine", top: 5 * ROW_HEIGHT }]);
  });
});
