export type ConflictNavigationDirection = -1 | 1;
/** Which side comes first when both sides of one conflict block are accepted. */
export type ResultJoinOrder = "mine-first" | "incoming-first";
export type ResultConflictChoice = "mine" | "incoming" | "both";
export type ConflictInventoryPostflightState = "complete" | "partial" | "failed";

export interface ConflictInventoryPostflight {
  jobId: string;
  inventoryState: ConflictInventoryPostflightState;
}

export interface PendingConflictAdvance {
  jobId: string;
  token: number;
  resolvedPath: string;
  previousPaths: string[];
  succeeded: boolean;
}

export interface ConflictDiscardIntent {
  originPath: string;
  targetPath: string;
  draftVersion: number;
  navigationIntent: number;
}

export type ConflictAdvanceDecision =
  | { kind: "waiting" }
  | { kind: "advance"; nextPath?: string }
  | { kind: "stay"; reason: "inventory-unverified" | "still-conflicted" };

export interface ResultConflictHunk {
  start: number;
  end: number;
  source: string;
  mine: string;
  base?: string;
  incoming: string;
  labels: {
    mine: string;
    base?: string;
    incoming: string;
  };
}

export interface ResultConflictMarkerScan {
  hunks: ResultConflictHunk[];
  malformed: boolean;
}

/**
 * An application dialog does not block background inventory updates. Only
 * apply a confirmed discard intent while its original draft, navigation
 * context, and target path still match the latest render.
 */
export function isConflictDiscardIntentCurrent(
  intent: ConflictDiscardIntent,
  current: {
    selectedPath: string;
    draftVersion: number;
    navigationIntent: number;
    paths: readonly string[];
  },
): boolean {
  return current.selectedPath === intent.originPath
    && current.draftVersion === intent.draftVersion
    && current.navigationIntent === intent.navigationIntent
    && current.paths.includes(intent.targetPath);
}

interface ScannedLine {
  start: number;
  end: number;
  content: string;
}

type MarkerKind = "start" | "base" | "separator" | "end";

interface Marker {
  kind: MarkerKind;
  label: string;
}

function scanLines(value: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let offset = 0;
  while (offset < value.length) {
    let contentEnd = offset;
    while (contentEnd < value.length && value[contentEnd] !== "\r" && value[contentEnd] !== "\n") {
      contentEnd += 1;
    }
    let end = contentEnd;
    if (value[end] === "\r" && value[end + 1] === "\n") end += 2;
    else if (value[end] === "\r" || value[end] === "\n") end += 1;
    lines.push({ start: offset, end, content: value.slice(offset, contentEnd) });
    offset = end;
  }
  return lines;
}

function marker(line: ScannedLine): Marker | undefined {
  const patterns: ReadonlyArray<readonly [MarkerKind, RegExp]> = [
    ["start", /^<{7}(?!<)(?:[ \t]+(.*))?$/u],
    ["base", /^\|{7}(?!\|)(?:[ \t]+(.*))?$/u],
    ["separator", /^={7}(?!=)(?:[ \t]+(.*))?$/u],
    ["end", /^>{7}(?!>)(?:[ \t]+(.*))?$/u],
  ];
  for (const [kind, pattern] of patterns) {
    const match = pattern.exec(line.content);
    if (match) return { kind, label: match[1] ?? "" };
  }
  return undefined;
}

function nextMarker(
  lines: readonly ScannedLine[],
  startIndex: number,
): { index: number; marker: Marker } | undefined {
  for (let index = startIndex; index < lines.length; index += 1) {
    const found = marker(lines[index]!);
    if (found) return { index, marker: found };
  }
  return undefined;
}

function afterMalformedBlock(lines: readonly ScannedLine[], startIndex: number): number {
  let depth = 0;
  for (let index = startIndex; index < lines.length; index += 1) {
    const found = marker(lines[index]!);
    if (found?.kind === "start") depth += 1;
    if (found?.kind === "end") {
      depth -= 1;
      if (depth <= 0) return index + 1;
    }
  }
  return lines.length;
}

/**
 * Selects the adjacent surviving conflict using the order the user was
 * already working through. Newly discovered targets are only a fallback.
 */
export function nextConflictTargetId(
  previousIds: readonly string[],
  currentId: string,
  nextIds: readonly string[],
  direction: ConflictNavigationDirection = 1,
): string | undefined {
  if (!nextIds.length) return undefined;
  const remaining = new Set(nextIds);
  const currentIndex = previousIds.indexOf(currentId);
  if (currentIndex >= 0 && previousIds.length > 1) {
    for (let offset = 1; offset < previousIds.length; offset += 1) {
      const index = (currentIndex + direction * offset + previousIds.length * 2) % previousIds.length;
      const candidate = previousIds[index]!;
      if (remaining.has(candidate)) return candidate;
    }
  }
  return direction === 1 ? nextIds[0] : nextIds.at(-1);
}

/**
 * Advances only from the complete postflight inventory produced for the exact
 * successful write job. Partial or failed scans end the automatic transition
 * without treating an absent path as proof that its conflict was resolved.
 */
export function decideConflictAdvance(
  pending: PendingConflictAdvance,
  postflight: ConflictInventoryPostflight | undefined,
  nextIds: readonly string[],
): ConflictAdvanceDecision {
  if (!pending.succeeded || postflight?.jobId !== pending.jobId) return { kind: "waiting" };
  if (postflight.inventoryState !== "complete") {
    return { kind: "stay", reason: "inventory-unverified" };
  }
  if (nextIds.includes(pending.resolvedPath)) {
    return { kind: "stay", reason: "still-conflicted" };
  }
  const nextPath = nextConflictTargetId(
    pending.previousPaths,
    pending.resolvedPath,
    nextIds,
  );
  return nextPath ? { kind: "advance", nextPath } : { kind: "advance" };
}

/**
 * Parses only complete standard two-way or diff3 conflict marker blocks from
 * the current Result text. Any orphaned, nested, or incomplete marker marks
 * the scan malformed so callers can disable automatic acceptance.
 */
export function scanResultConflictMarkers(value: string): ResultConflictMarkerScan {
  const lines = scanLines(value);
  const hunks: ResultConflictHunk[] = [];
  let malformed = false;
  let index = 0;

  while (index < lines.length) {
    const opening = marker(lines[index]!);
    if (!opening) {
      index += 1;
      continue;
    }
    if (opening.kind !== "start") {
      malformed = true;
      index += 1;
      continue;
    }

    const firstBoundary = nextMarker(lines, index + 1);
    if (!firstBoundary || (firstBoundary.marker.kind !== "base" && firstBoundary.marker.kind !== "separator")) {
      malformed = true;
      index = afterMalformedBlock(lines, index);
      continue;
    }

    const openingLine = lines[index]!;
    const firstBoundaryLine = lines[firstBoundary.index]!;
    let separator = firstBoundary;
    let base: string | undefined;
    let baseLabel: string | undefined;

    if (firstBoundary.marker.kind === "base") {
      const foundSeparator = nextMarker(lines, firstBoundary.index + 1);
      if (!foundSeparator || foundSeparator.marker.kind !== "separator") {
        malformed = true;
        index = afterMalformedBlock(lines, index);
        continue;
      }
      separator = foundSeparator;
      base = value.slice(firstBoundaryLine.end, lines[separator.index]!.start);
      baseLabel = firstBoundary.marker.label;
    }

    const closing = nextMarker(lines, separator.index + 1);
    if (!closing || closing.marker.kind !== "end") {
      malformed = true;
      index = afterMalformedBlock(lines, index);
      continue;
    }

    const separatorLine = lines[separator.index]!;
    const closingLine = lines[closing.index]!;
    hunks.push({
      start: openingLine.start,
      end: closingLine.end,
      source: value.slice(openingLine.start, closingLine.end),
      mine: value.slice(openingLine.end, firstBoundaryLine.start),
      ...(base === undefined ? {} : { base }),
      incoming: value.slice(separatorLine.end, closingLine.start),
      labels: {
        mine: opening.label,
        ...(baseLabel === undefined ? {} : { base: baseLabel }),
        incoming: closing.marker.label,
      },
    });
    index = closing.index + 1;
  }

  return { hunks, malformed };
}

export function stepResultConflictHunk(
  hunkCount: number,
  currentIndex: number,
  direction: ConflictNavigationDirection,
): number | undefined {
  if (!Number.isInteger(hunkCount) || hunkCount <= 0) return undefined;
  const normalized = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < hunkCount
    ? currentIndex
    : direction === 1
      ? hunkCount - 1
      : 0;
  return (normalized + direction + hunkCount) % hunkCount;
}

/**
 * why a marker hunk could not be applied.
 *
 * A typed reason rather than a bare message, because the caller localizes it:
 * the marker scan the hunk came from can be out of range for the text, or stale
 * because the result changed after the scan. Both are ordinary conditions the
 * user can act on, so neither may surface as an untranslated English sentence.
 */
export class ConflictMarkerRangeError extends Error {
  constructor(readonly reason: "out-of-range" | "stale") {
    super(reason === "stale"
      ? "The conflict markers changed since they were scanned."
      : "The conflict marker range does not belong to this result.");
    this.name = "ConflictMarkerRangeError";
  }
}

export function applyResultConflictChoice(
  value: string,
  hunk: ResultConflictHunk,
  choice: ResultConflictChoice,
  joinOrder: ResultJoinOrder = "mine-first",
): string {
  if (
    !Number.isSafeInteger(hunk.start)
    || !Number.isSafeInteger(hunk.end)
    || hunk.start < 0
    || hunk.end < hunk.start
    || hunk.end > value.length
  ) {
    throw new ConflictMarkerRangeError("out-of-range");
  }
  if (value.slice(hunk.start, hunk.end) !== hunk.source) {
    throw new ConflictMarkerRangeError("stale");
  }
  const replacement = choice === "mine"
    ? hunk.mine
    : choice === "incoming"
      ? hunk.incoming
      : joinConflictSides(hunk.mine, hunk.incoming, joinOrder);
  return `${value.slice(0, hunk.start)}${replacement}${value.slice(hunk.end)}`;
}

/**
 * Keeps the cursor on the hunk that moved into the resolved hunk's position;
 * resolving the last hunk wraps to the first remaining one.
 */
export function nextHunkIndexAfterResolution(
  resolvedIndex: number,
  remainingCount: number,
): number | undefined {
  if (!Number.isInteger(remainingCount) || remainingCount <= 0) return undefined;
  if (!Number.isInteger(resolvedIndex) || resolvedIndex < 0) return 0;
  return resolvedIndex < remainingCount ? resolvedIndex : 0;
}

/**
 * Which side comes first when both sides of a conflict block are accepted. The
 * order is a real editing decision, so it is explicit rather than fixed.
 */
export function joinConflictSides(
  mine: string,
  incoming: string,
  order: ResultJoinOrder,
): string {
  return order === "mine-first" ? mine + incoming : incoming + mine;
}