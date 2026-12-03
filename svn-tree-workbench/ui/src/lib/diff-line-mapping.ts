import type { MessageKey } from "../i18n/types";

export type DiffSide = "base" | "mine" | "incoming" | "result";

export const DIFF_SIDES: readonly DiffSide[] = ["base", "mine", "incoming", "result"];

/**
 * One logical line. `text` excludes the line terminator; `hasNewline` records
 * whether the source actually ended it, so a missing final newline cannot be
 * quietly normalized away by the view layer.
 */
export interface DiffLine {
  index: number;
  text: string;
  hasNewline: boolean;
}

export interface DiffSideText {
  side: DiffSide;
  lines: readonly DiffLine[];
}

/** A run of lines that exist in one side but has no counterpart in another. */
export interface DiffLineGap {
  side: DiffSide;
  start: number;
  end: number;
}

export interface DiffLineMapping {
  sides: Readonly<Record<DiffSide, readonly DiffLine[]>>;
  /**
   * For each side, the anchor line index per aligned block. Two lines are
   * anchors of the same block when they are the same line content-wise; gaps
   * between anchors are the insertions within that block.
   */
  anchors: Readonly<Record<DiffSide, readonly (number | undefined)[]>>;
  /** Number of aligned blocks; anchors are indexed by block. */
  blockCount: number;
  /** Gaps that have no counterpart on the other side, for honest display. */
  gaps: readonly DiffLineGap[];
  /** True when the inputs were too large and only a coarse mapping was built. */
  coarse: boolean;
}

// Beyond this many lines on the shorter side, the block alignment falls back to
// a coarse mapping: a bounded editor stays honest about "no line mapping"
// instead of freezing the window on an O(n*m) table.
const MAX_ALIGNED_LINES = 4000;

/**
 * Splits text into logical lines without losing whether the final newline was
 * present. An empty string is zero lines, not one empty line.
 */
export function splitDiffLines(value: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let offset = 0;
  while (offset < value.length) {
    let contentEnd = offset;
    while (contentEnd < value.length && value[contentEnd] !== "\r" && value[contentEnd] !== "\n") {
      contentEnd += 1;
    }
    let end = contentEnd;
    if (value[end] === "\r" && value[end + 1] === "\n") end += 2;
    else if (value[end] === "\r" || value[end] === "\n") end += 1;
    lines.push({ index: lines.length, text: value.slice(offset, contentEnd), hasNewline: end > contentEnd });
    offset = end;
  }
  return lines;
}

/**
 * Longest-common-subsequence table over two trimmed middles. Returns, for each
 * index pair, whether the two lines are matched.
 */

interface Pairing {
  /** leftIndex -> rightIndex for matched lines only. */
  forward: Map<number, number>;
  backward: Map<number, number>;
}

/**
 * Two logical lines belong together when their content matches. The trailing
 * newline is deliberately NOT part of this test: a conflict side that simply
 * lacks a final newline would otherwise miss on every single line and destroy
 * the whole alignment. Losing or gaining that newline is a real difference, but
 * it belongs to the save/validation path (`hasNewline` on each line), not to
 * deciding which lines correspond.
 */
function sameLine(left: DiffLine, right: DiffLine): boolean {
  return left.text === right.text;
}

/**
 * Pairs two sides line by line, so a leading insertion does not re-label every
 * following line as changed. Common prefix and suffix are matched directly and
 * the divergent middle goes through an LCS, which keeps the common case of a
 * few edits in a large file linear.
 */
export function pairLines(left: readonly DiffLine[], right: readonly DiffLine[]): Pairing {
  const forward = new Map<number, number>();
  const backward = new Map<number, number>();
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && sameLine(left[prefix]!, right[prefix]!)) {
    forward.set(prefix, prefix);
    backward.set(prefix, prefix);
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix
    && suffix < right.length - prefix
    && sameLine(left[left.length - 1 - suffix]!, right[right.length - 1 - suffix]!)
  ) {
    const leftIndex = left.length - 1 - suffix;
    const rightIndex = right.length - 1 - suffix;
    forward.set(leftIndex, rightIndex);
    backward.set(rightIndex, leftIndex);
    suffix += 1;
  }

  const leftMiddle = left.slice(prefix, left.length - suffix);
  const rightMiddle = right.slice(prefix, right.length - suffix);
  if (leftMiddle.length > MAX_ALIGNED_LINES || rightMiddle.length > MAX_ALIGNED_LINES) {
    return { forward, backward };
  }
  const matched = lcsMatches(leftMiddle, rightMiddle);
  for (let i = 0; i < leftMiddle.length; i += 1) {
    for (let j = 0; j < rightMiddle.length; j += 1) {
      if (!matched[i]![j]) continue;
      forward.set(prefix + i, prefix + j);
      backward.set(prefix + j, prefix + i);
    }
  }
  return { forward, backward };
}

function lcsMatches(left: readonly DiffLine[], right: readonly DiffLine[]): boolean[][] {
  const rows = left.length + 1;
  const columns = right.length + 1;
  const table: number[][] = Array.from({ length: rows }, () => new Array<number>(columns).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i]![j] = sameLine(left[i]!, right[j]!)
        ? table[i + 1]![j + 1]! + 1
        : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const matched: boolean[][] = Array.from({ length: left.length }, () => new Array<boolean>(right.length).fill(false));
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (sameLine(left[i]!, right[j]!)) {
      matched[i]![j] = true;
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return matched;
}

function emptySides(): Record<DiffSide, readonly DiffLine[]> {
  return { base: [], mine: [], incoming: [], result: [] };
}

/**
 * Builds the cross-side line mapping from the texts a conflict editor holds.
 * Missing sides (for example a two-way conflict with no base) are simply absent
 * from the mapping rather than being filled with a guessed alignment.
 */
export function buildDiffLineMapping(input: Partial<Record<DiffSide, string>>): DiffLineMapping {
  const sides = emptySides() as Record<DiffSide, readonly DiffLine[]>;
  for (const side of DIFF_SIDES) {
    const value = input[side];
    if (value === undefined) continue;
    sides[side] = splitDiffLines(value);
  }

  const present = DIFF_SIDES.filter((side) => input[side] !== undefined);
  // The result pane is what the user is editing; anchor everything to it when
  // it exists, otherwise anchor to the incoming side so a view without a result
  // column still synchronizes.
  const primary: DiffSide = present.includes("result") ? "result" : present[present.length - 1] ?? "base";
  const pairings = new Map<DiffSide, Pairing>();
  for (const side of present) {
    if (side === primary) continue;
    pairings.set(side, pairLines(sides[side], sides[primary]));
  }

  const anchors: Record<DiffSide, (number | undefined)[]> = {
    base: [], mine: [], incoming: [], result: [],
  };
  const primaryLines = sides[primary];
  // `anchors[side][i]` answers "which primary line does side line i align with",
  // so it is filled from each side's own line count via the forward direction.
  for (const side of present) {
    if (side === primary) continue;
    const pairing = pairings.get(side)!;
    for (let index = 0; index < sides[side].length; index += 1) {
      anchors[side][index] = pairing.forward.get(index);
    }
  }
  anchors[primary] = primaryLines.map((_line, index) => index);

  // A line belongs to an aligned block when at least one other present side
  // places it; everything else is a gap on that side.
  const placed: Record<DiffSide, boolean[]> = {
    base: sides.base.map(() => false),
    mine: sides.mine.map(() => false),
    incoming: sides.incoming.map(() => false),
    result: primaryLines.map(() => false),
  };
  for (const side of present) {
    if (side === primary) continue;
    const pairing = pairings.get(side)!;
    for (const index of pairing.forward.keys()) placed[side][index] = true;
    for (const index of pairing.backward.keys()) placed[primary][index] = true;
  }
  const gaps: DiffLineGap[] = [];
  for (const side of present) {
    for (const run of unplacedRuns(placed[side].map((value) => (value ? 0 : undefined)))) {
      gaps.push({ side, ...run });
    }
  }

  const coarse = present.some((side) => {
    if (side === primary) return false;
    return sides[side].length > MAX_ALIGNED_LINES || primaryLines.length > MAX_ALIGNED_LINES;
  });

  return { sides, anchors, blockCount: primaryLines.length, gaps, coarse };
}

/**
 * The line on `target` that corresponds to `line` on `source`. Insertions have
 * no counterpart, so the caller gets the nearest anchored pair plus how far the
 * request fell from it. The search runs exact, then downward, then upward: an
 * inserted line belongs "before" the following shared line, which is where its
 * whole run should stay pinned rather than jumping to the previous paragraph.
 */
export function correspondingLine(
  mapping: DiffLineMapping,
  source: DiffSide,
  line: number,
  target: DiffSide,
): { line: number; delta: number } | undefined {
  if (source === target) return { line, delta: 0 };
  if (mapping.coarse) return undefined;
  const sourceLines = mapping.sides[source];
  const targetLines = mapping.sides[target];
  if (!sourceLines.length || !targetLines.length) return undefined;
  const clamped = Math.min(Math.max(line, 0), sourceLines.length - 1);

  const exact = mappedLineFor(mapping, source, clamped, target);
  if (exact !== undefined) return { line: exact, delta: 0 };
  for (let candidate = clamped + 1; candidate < sourceLines.length; candidate += 1) {
    const mapped = mappedLineFor(mapping, source, candidate, target);
    if (mapped !== undefined) return { line: mapped, delta: candidate - clamped };
  }
  for (let candidate = clamped - 1; candidate >= 0; candidate -= 1) {
    const mapped = mappedLineFor(mapping, source, candidate, target);
    if (mapped !== undefined) return { line: mapped, delta: candidate - clamped };
  }
  return undefined;
}

function mappedLineFor(
  mapping: DiffLineMapping,
  source: DiffSide,
  sourceLine: number,
  target: DiffSide,
): number | undefined {
  const sourceAnchors = mapping.anchors[source];
  const targetAnchors = mapping.anchors[target];
  if (!sourceAnchors.length || !targetAnchors.length) return undefined;
  // Anchors are shared primary-line coordinates, so a source line first
  // resolves to its aligned block and that block then resolves to the target.
  const block = sourceAnchors[sourceLine];
  if (block === undefined) return undefined;
  for (let index = 0; index < targetAnchors.length; index += 1) {
    if (targetAnchors[index] === block) return index;
  }
  return undefined;
}

/** Contiguous runs of `anchors` that the row does not place, as line ranges. */
function unplacedRuns(anchors: readonly (number | undefined)[]): Array<{ start: number; end: number }> {
  const runs: Array<{ start: number; end: number }> = [];
  let start: number | undefined;
  for (let index = 0; index <= anchors.length; index += 1) {
    const placed = index < anchors.length && anchors[index] !== undefined;
    if (!placed && start === undefined) start = index;
    if (placed && start !== undefined) {
      runs.push({ start, end: index });
      start = undefined;
    }
  }
  return runs;
}

/** True when the mapping can place every present side at one shared position. */
export function mappingIsUsable(mapping: DiffLineMapping): boolean {
  if (mapping.coarse) return false;
  const present = DIFF_SIDES.filter((side) => mapping.sides[side].length > 0);
  return present.length >= 2;
}

const GAP_NOTE: Readonly<Record<DiffSide, MessageKey>> = {
  base: "conflict.mapping.absentInBase",
  mine: "conflict.mapping.absentInMine",
  incoming: "conflict.mapping.absentInIncoming",
  result: "conflict.mapping.absentInResult",
};

/** The catalog key explaining that a line has no counterpart on one side. */
export function absentLineKey(target: DiffSide): MessageKey {
  return GAP_NOTE[target];
}
