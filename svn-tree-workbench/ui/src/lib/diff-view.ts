import type { DiffLine } from "../types.js";
import type { VirtualViewportSnapshot } from "./virtual-viewport.js";

export const DIFF_ROW_HEIGHT = 20;
export const DIFF_OVERSCAN_ROWS = 12;
export const DIFF_VIRTUALIZATION_THRESHOLD = 2_000;
const DIFF_FIXED_COLUMNS_WIDTH = 116;
const DIFF_MIN_TEXT_WIDTH = 320;
const DIFF_COLUMN_WIDTH = 8;
const DIFF_MAX_MEASURED_COLUMNS = 8_192;

export interface DiffRenderWindow {
  virtualized: boolean;
  start: number;
  end: number;
  totalHeight: number;
}

export interface DiffClipboard {
  writeText(value: string): Promise<void>;
}

export interface DiffCopyRequestGate {
  context: unknown;
  generation: number;
}

export interface DiffCopyRequestTicket {
  context: unknown;
  generation: number;
}

export function createDiffCopyRequestGate(context: unknown): DiffCopyRequestGate {
  return { context, generation: 0 };
}

export function syncDiffCopyRequestContext(
  gate: DiffCopyRequestGate,
  context: unknown,
): void {
  if (Object.is(gate.context, context)) return;
  gate.context = context;
  gate.generation += 1;
}

export function beginDiffCopyRequest(
  gate: DiffCopyRequestGate,
  context: unknown,
): DiffCopyRequestTicket {
  syncDiffCopyRequestContext(gate, context);
  gate.generation += 1;
  return { context, generation: gate.generation };
}

export function diffCopyRequestIsCurrent(
  gate: DiffCopyRequestGate,
  ticket: DiffCopyRequestTicket,
  context: unknown,
): boolean {
  return gate.generation === ticket.generation
    && Object.is(gate.context, context)
    && Object.is(ticket.context, context);
}

export function shouldNavigateDiffSearch(
  event: Pick<KeyboardEvent, "isComposing" | "key" | "target">,
  input: EventTarget | null,
): boolean {
  return event.key === "Enter"
    && !event.isComposing
    && event.target === input;
}

export function diffRenderWindow(
  lineCount: number,
  viewport: VirtualViewportSnapshot,
): DiffRenderWindow {
  const count = Number.isSafeInteger(lineCount) && lineCount > 0 ? lineCount : 0;
  const totalHeight = count * DIFF_ROW_HEIGHT;
  if (count <= DIFF_VIRTUALIZATION_THRESHOLD) {
    return { virtualized: false, start: 0, end: count, totalHeight };
  }
  const viewportHeight = Math.max(viewport.viewportHeight, 0);
  const effectiveScrollTop = Math.min(
    Math.max(viewport.scrollTop, 0),
    Math.max(totalHeight - viewportHeight, 0),
  );
  const start = Math.max(
    Math.floor(effectiveScrollTop / DIFF_ROW_HEIGHT) - DIFF_OVERSCAN_ROWS,
    0,
  );
  const end = Math.min(
    Math.ceil((effectiveScrollTop + viewportHeight) / DIFF_ROW_HEIGHT) + DIFF_OVERSCAN_ROWS,
    count,
  );
  return { virtualized: true, start, end, totalHeight };
}

export function matchingDiffLineIndexes(
  lines: readonly DiffLine[],
  query: string,
): number[] {
  if (!query) return [];
  const normalized = query.toLowerCase();
  return lines.flatMap((line, index) => (
    line.text.toLowerCase().includes(normalized) ? [index] : []
  ));
}

export function stepDiffMatch(
  matches: readonly number[],
  current: number | undefined,
  direction: -1 | 1,
): number | undefined {
  if (!matches.length) return undefined;
  if (current === undefined) return direction === 1 ? matches[0] : matches.at(-1);
  if (direction === 1) return matches.find((line) => line > current) ?? matches[0];
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    if (matches[index]! < current) return matches[index];
  }
  return matches.at(-1);
}

export async function copyRawDiff(
  raw: string,
  clipboard: DiffClipboard | undefined,
): Promise<void> {
  // The caller turns any failure here into `diff.copyFailedReason`, which names
  // the clipboard as the reason; this message only ever reaches a developer.
  if (!clipboard) throw new Error("Clipboard access is unavailable."); // internal-invariant
  await clipboard.writeText(raw);
}

function textColumns(value: string): number {
  let columns = 0;
  for (const character of value) {
    columns = character === "\t"
      ? columns + (8 - (columns % 8))
      : columns + (character.codePointAt(0)! > 0xff ? 2 : 1);
    if (columns >= DIFF_MAX_MEASURED_COLUMNS) return DIFF_MAX_MEASURED_COLUMNS;
  }
  return columns;
}

export function diffTableMinWidth(lines: readonly DiffLine[]): number {
  const widest = lines.reduce(
    (current, line) => Math.max(current, textColumns(line.text)),
    0,
  );
  return DIFF_FIXED_COLUMNS_WIDTH
    + Math.max(DIFF_MIN_TEXT_WIDTH, widest * DIFF_COLUMN_WIDTH);
}
