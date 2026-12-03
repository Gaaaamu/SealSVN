import { useCallback, useEffect, useRef } from "preact/hooks";
import {
  buildDiffLineMapping,
  type DiffLineMapping,
  type DiffSide,
} from "../lib/diff-line-mapping";
import { applyPaneScroll, type PaneLike } from "../lib/diff-scroll-sync";

export type ConflictPaneContent = Readonly<Record<DiffSide, { text?: string }>>;

export interface ConflictPaneScroll {
  registerPane: (side: DiffSide) => (element: HTMLDivElement | HTMLTextAreaElement | null) => void;
  onPaneScroll: (event: Event) => void;
  /** The mapping currently linking the panes, or undefined when they are not. */
  mapping: () => DiffLineMapping | undefined;
  /** True when a real line mapping (not a coarse one) links the panes. */
  linked: () => boolean;
}

// `.conflict-code-line` is a fixed 1.55em row and the Result textarea uses
// `wrap="off"`, so logical lines and visual rows coincide on every pane and a
// pixel offset converts to a line index without measuring the DOM.
const CONFLICT_ROW_EM = 1.55;

function contentRowHeight(element: HTMLElement): number {
  const style = globalThis.getComputedStyle?.(element);
  const fontSize = Number.parseFloat(style?.fontSize ?? "");
  if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * CONFLICT_ROW_EM;
  // A test environment without layout still gets a usable positive row height.
  const lineHeight = Number.parseFloat(style?.lineHeight ?? "");
  return Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 0;
}

function contentSignature(content: ConflictPaneContent): string {
  return (["base", "mine", "incoming", "result"] as const)
    .map((side) => `${side}:${content[side].text?.length ?? -1}`)
    .join("|");
}

/**
 * Links the four conflict panes by their real line correspondence. Panes are
 * addressed through refs and read their state at event time, so scrolling never
 * re-renders the editor and the mapping is never captured stale inside the
 * long-lived scroll listener. `onSynced` reports the source offset so a caller
 * can move elements that ride along with a pane (the result line-number gutter).
 */
export function useConflictPaneScroll(
  content: ConflictPaneContent,
  onSynced?: (source: { side: DiffSide; top: number; left: number }) => void,
): ConflictPaneScroll {
  const panes = useRef(new Map<DiffSide, HTMLDivElement | HTMLTextAreaElement>());
  const synchronizing = useRef(false);
  const mapping = useRef<DiffLineMapping | undefined>(undefined);
  const signature = useRef("");
  const synced = useRef(onSynced);
  synced.current = onSynced;

  const nextSignature = contentSignature(content);
  useEffect(() => {
    if (signature.current === nextSignature) return;
    signature.current = nextSignature;
    const input: Partial<Record<DiffSide, string>> = {};
    for (const side of ["base", "mine", "incoming", "result"] as const) {
      const text = content[side].text;
      if (text !== undefined) input[side] = text;
    }
    mapping.current = buildDiffLineMapping(input);
  }, [content, nextSignature]);

  useEffect(() => () => {
    panes.current.clear();
  }, []);

  const registerPane = useCallback((side: DiffSide) => (element: HTMLDivElement | HTMLTextAreaElement | null) => {
    if (element) panes.current.set(side, element);
    else panes.current.delete(side);
  }, []);

  const onPaneScroll = useCallback((event: Event) => {
    if (synchronizing.current) return;
    const source = event.currentTarget as HTMLDivElement | HTMLTextAreaElement | null;
    if (!source) return;
    const sourceSide = [...panes.current.entries()].find(([, element]) => element === source)?.[0];
    const activeMapping = mapping.current;
    if (!sourceSide || !activeMapping || !activeMapping.sides[sourceSide].length) return;

    const panesForPlan: Partial<Record<DiffSide, PaneLike>> = {};
    const elements = new Map<DiffSide, HTMLDivElement | HTMLTextAreaElement>();
    for (const [side, element] of panes.current) {
      panesForPlan[side] = element;
      elements.set(side, element);
    }
    const application = applyPaneScroll({
      mapping: activeMapping,
      source: sourceSide,
      sourceTop: source.scrollTop,
      sourceLeft: source.scrollLeft,
      lineHeight: contentRowHeight(source),
      panes: panesForPlan,
    });
    if (!application || application.writes.length === 0) return;

    synchronizing.current = true;
    try {
      for (const write of application.writes) {
        const target = elements.get(write.side);
        // Writing scrollTop dispatches another scroll event; the guard turns
        // that re-entrant event into a no-op instead of a feedback loop.
        if (target) target.scrollTop = write.top;
      }
      // A shared horizontal offset keeps the panes on the same columns.
      for (const [side, element] of elements) {
        if (side === sourceSide) continue;
        if (element.scrollLeft !== application.left) element.scrollLeft = application.left;
      }
      synced.current?.({ side: sourceSide, top: source.scrollTop, left: source.scrollLeft });
    } finally {
      synchronizing.current = false;
    }
  }, []);

  return {
    registerPane,
    onPaneScroll,
    mapping: () => mapping.current,
    linked: () => mapping.current !== undefined && !mapping.current.coarse,
  };
}
