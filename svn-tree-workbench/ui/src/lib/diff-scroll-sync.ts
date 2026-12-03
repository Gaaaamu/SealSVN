import { correspondingLine, type DiffLineMapping, type DiffSide } from "./diff-line-mapping";

export interface PaneScrollState {
  /** Total scrollable content height, in pixels. */
  scrollHeight: number;
  /** Visible height, in pixels. */
  viewportHeight: number;
}

export interface PaneScrollRequest {
  side: DiffSide;
  /** Scroll offset to apply, in pixels. */
  top: number;
}

export type ScrollSyncDecision =
  /** Every requested pane moves to a line-linked position. */
  | { kind: "sync"; requests: readonly PaneScrollRequest[] }
  /**
   * The correspondence is real but drifts too far to be worth following; the
   * other panes hold their position instead of jumping.
   */
  | { kind: "hold"; reason: "unanchored" }
  /** The panes cannot be linked, so every pane scrolls independently. */
  | { kind: "independent"; reason: "unmapped" | "too-large" };

/**
 * Beyond this many logical lines from the nearest shared line, a pane holds its
 * position rather than following. A shared file can legitimately be hundreds of
 * lines apart at one spot; snapping there would look like a scroll bug even
 * though the correspondence is technically correct.
 */
export const MAX_SCROLL_ANCHOR_DISTANCE = 8;

/**
 * Plans a cross-pane scroll from a source pane's pixel position. The position
 * is converted to a logical line, mapped through the real line correspondence,
 * and converted back, so insertions and deletions inside the visible region do
 * not pull the other panes out of register the way copying `scrollTop` does.
 */
export function planScrollSync(args: {
  mapping: DiffLineMapping;
  source: DiffSide;
  sourceTop: number;
  lineHeight: number;
  panes: Readonly<Partial<Record<DiffSide, PaneScrollState>>>;
}): ScrollSyncDecision {
  const { mapping, source, sourceTop, lineHeight, panes } = args;
  const sourceState = panes[source];
  const sourceLines = mapping.sides[source];
  if (!sourceState || sourceLines.length === 0) return { kind: "independent", reason: "unmapped" };
  if (mapping.coarse || !Number.isFinite(lineHeight) || lineHeight <= 0) {
    return { kind: "independent", reason: mapping.coarse ? "too-large" : "unmapped" };
  }

  const sourceLine = Math.min(
    Math.max(Math.floor(Math.max(sourceTop, 0) / lineHeight), 0),
    sourceLines.length - 1,
  );
  const requests: PaneScrollRequest[] = [];
  let held = false;

  for (const [side, state] of Object.entries(panes) as Array<[DiffSide, PaneScrollState | undefined]>) {
    if (!state || side === source) continue;
    if (mapping.sides[side].length === 0) continue;
    const correspondence = correspondingLine(mapping, source, sourceLine, side);
    if (!correspondence) {
      held = true;
      continue;
    }
    if (Math.abs(correspondence.delta) > MAX_SCROLL_ANCHOR_DISTANCE) {
      held = true;
      continue;
    }
    requests.push({ side, top: clampScrollTop(correspondence.line * lineHeight, state) });
  }

  if (requests.length === 0) return { kind: "hold", reason: "unanchored" };
  return { kind: "sync", requests };
}

function clampScrollTop(top: number, state: PaneScrollState): number {
  const maximum = Math.max(state.scrollHeight - state.viewportHeight, 0);
  return Math.min(Math.max(top, 0), maximum);
}

export interface PaneLike {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
}

export interface PaneScrollApplication {
  /** Sides whose offset must be written, in a stable order. */
  writes: ReadonlyArray<{ side: DiffSide; top: number }>;
  /** The offset every linked pane should share horizontally. */
  left: number;
  /** True when a pane was left alone because its anchor is out of reach. */
  held: boolean;
}

/**
 * Decides what the other panes should do when one of them scrolls. Split from
 * the DOM so the behaviour is testable without event plumbing: the caller owns
 * the elements and applies `writes` itself.
 */
export function applyPaneScroll(args: {
  mapping: DiffLineMapping;
  source: DiffSide;
  sourceTop: number;
  sourceLeft: number;
  lineHeight: number;
  panes: Readonly<Partial<Record<DiffSide, PaneLike>>>;
}): PaneScrollApplication | undefined {
  const { mapping, source, panes } = args;
  if (args.lineHeight <= 0) return undefined;
  const sourcePane = panes[source];
  if (!sourcePane || mapping.sides[source].length === 0) return undefined;

  const paneStates: Partial<Record<DiffSide, PaneScrollState>> = {};
  for (const [side, pane] of Object.entries(panes) as Array<[DiffSide, PaneLike | undefined]>) {
    if (pane) paneStates[side] = { scrollHeight: pane.scrollHeight, viewportHeight: pane.clientHeight };
  }
  const decision = planScrollSync({
    mapping,
    source,
    sourceTop: args.sourceTop,
    lineHeight: args.lineHeight,
    panes: paneStates,
  });
  if (decision.kind !== "sync") return { writes: [], left: args.sourceLeft, held: true };

  const writes = decision.requests.flatMap((request) => {
    const pane = panes[request.side];
    // Writing an unchanged offset would dispatch a scroll event for nothing.
    return pane && pane.scrollTop !== request.top ? [{ side: request.side, top: request.top }] : [];
  });
  return { writes, left: args.sourceLeft, held: false };
}

