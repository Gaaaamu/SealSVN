import type { OperationJobEvent } from "../types.js";

export type SvnNotificationCode = "A" | "U" | "D" | "C" | "G" | "E" | "R" | "X";
export type SvnPropertyNotificationCode = "U" | "C" | "G";

export interface SvnUpdateColumns {
  content: SvnNotificationCode | null;
  properties: SvnPropertyNotificationCode | null;
  lockBroken: boolean;
  treeConflict: boolean;
  copiedWithHistory: boolean;
}

export type OperationOutputRowKind =
  | "path"
  | "section"
  | "transfer"
  | "revision"
  | "conflict-summary"
  | "warning"
  | "error"
  | "output";

/** `resolved`: a conflict this operation reported that has since been resolved. */
export type OperationOutputTone = "default" | "success" | "conflict" | "resolved" | "warning" | "error";

/**
 * A presentation-neutral row for the compact Update / Commit transcript.
 *
 * Event-backed IDs are derived only from the job event sequence. Postflight
 * conflict rows have a deterministic normalized-path ID because no job event
 * exists for them.
 */
export interface OperationOutputRow {
  id: string;
  sequence: number | null;
  at: string | null;
  stream: "stdout" | "stderr" | "postflight";
  kind: OperationOutputRowKind;
  action: string;
  path: string;
  raw: string;
  actionCode: SvnNotificationCode | null;
  columns: SvnUpdateColumns | null;
  revision: number | null;
  conflictCount: number | null;
  conflict: boolean;
  postflightConflict: boolean;
  synthetic: boolean;
  binary: boolean;
  tone: OperationOutputTone;
}

export type OperationConflictPath = string | { readonly path: string };

const NOTIFICATION_LABELS: Readonly<Record<SvnNotificationCode, string>> = {
  A: "Added",
  U: "Updated",
  D: "Deleted",
  C: "Conflicted",
  G: "Merged",
  E: "Existed",
  R: "Replaced",
  X: "External",
};

const UPDATE_STATUS_PATTERN = /^([AUDCGERX ])([UCG ])([B ])([C+ ])\s+(.+)$/u;
const COMMIT_PATH_PATTERN = /^(Sending|Adding|Deleting|Replacing)\s+(?:(\(bin\))\s+)?(.+)$/u;
const UPDATE_SECTION_PATTERN = /^Updating '(.+)':$/u;
const EXTERNAL_SECTION_PATTERN = /^Fetching external item into '(.+)':$/u;
const UPDATE_REVISION_PATTERN = /^(?:Updated to|At) revision (\d+)\.$/u;
const EXTERNAL_REVISION_PATTERN = /^External at revision (\d+)\.$/u;
const COMMIT_REVISION_PATTERN = /^Committed revision (\d+)\.$/u;
const CONFLICT_SUMMARY_PATTERN = /^\s*(Text|Property|Tree) conflicts:\s*(\d+)\s*$/u;
const SKIPPED_SUMMARY_PATTERN = /^\s*Skipped paths:\s*(\d+)\s*$/u;

function rowFromEvent(
  event: OperationJobEvent,
  values: Omit<
    OperationOutputRow,
    "id" | "sequence" | "at" | "stream" | "raw" | "postflightConflict" | "synthetic"
  >,
): OperationOutputRow {
  return {
    id: `operation-event-${event.sequence}`,
    sequence: event.sequence,
    at: event.at,
    stream: event.kind === "stderr" ? "stderr" : "stdout",
    raw: event.text ?? "",
    postflightConflict: false,
    synthetic: false,
    ...values,
  };
}

function emptyColumns(): SvnUpdateColumns {
  return {
    content: null,
    properties: null,
    lockBroken: false,
    treeConflict: false,
    copiedWithHistory: false,
  };
}

function notificationCode(value: string): SvnNotificationCode | null {
  return value === "A" || value === "U" || value === "D" || value === "C"
    || value === "G" || value === "E" || value === "R" || value === "X"
    ? value
    : null;
}

function propertyNotificationCode(value: string): SvnPropertyNotificationCode | null {
  return value === "U" || value === "C" || value === "G" ? value : null;
}

function effectiveNotificationCode(columns: SvnUpdateColumns): SvnNotificationCode | null {
  if (columns.content === "C" || columns.properties === "C" || columns.treeConflict) return "C";
  return columns.content ?? columns.properties;
}

function diagnosticRow(event: OperationJobEvent, text: string): OperationOutputRow | null {
  const warning = /\bwarning\b|\bW\d{6}\b/iu.test(text);
  const error = /\berror\b|\bfailed\b|\bE\d{6}\b/iu.test(text);
  if (!warning && !error) return null;

  const isError = error && !warning;
  return rowFromEvent(event, {
    kind: isError ? "error" : "warning",
    action: isError ? "Error" : "Warning",
    path: text,
    actionCode: null,
    columns: null,
    revision: null,
    conflictCount: null,
    conflict: false,
    binary: false,
    tone: isError ? "error" : "warning",
  });
}

function parseOutputEvent(event: OperationJobEvent): OperationOutputRow | null {
  if ((event.kind !== "stdout" && event.kind !== "stderr") || event.text === undefined) return null;
  const text = event.text.trimEnd();
  if (!text.trim()) return null;

  const updateStatus = UPDATE_STATUS_PATTERN.exec(text);
  if (updateStatus) {
    const columns = emptyColumns();
    columns.content = notificationCode(updateStatus[1]!);
    columns.properties = propertyNotificationCode(updateStatus[2]!);
    columns.lockBroken = updateStatus[3] === "B";
    columns.treeConflict = updateStatus[4] === "C";
    columns.copiedWithHistory = updateStatus[4] === "+";
    const actionCode = effectiveNotificationCode(columns);
    if (actionCode) {
      const conflict = actionCode === "C";
      return rowFromEvent(event, {
        kind: "path",
        action: NOTIFICATION_LABELS[actionCode],
        path: updateStatus[5]!.trim(),
        actionCode,
        columns,
        revision: null,
        conflictCount: null,
        conflict,
        binary: false,
        tone: conflict ? "conflict" : "default",
      });
    }
  }

  const commitPath = COMMIT_PATH_PATTERN.exec(text);
  if (commitPath) {
    return rowFromEvent(event, {
      kind: "path",
      action: commitPath[1]!,
      path: commitPath[3]!.trim(),
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      binary: commitPath[2] === "(bin)",
      tone: "default",
    });
  }

  const updateSection = UPDATE_SECTION_PATTERN.exec(text);
  if (updateSection) {
    return rowFromEvent(event, {
      kind: "section",
      action: "Updating",
      path: updateSection[1]!,
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      binary: false,
      tone: "default",
    });
  }

  const externalSection = EXTERNAL_SECTION_PATTERN.exec(text);
  if (externalSection) {
    return rowFromEvent(event, {
      kind: "section",
      action: "External",
      path: externalSection[1]!,
      actionCode: "X",
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      binary: false,
      tone: "default",
    });
  }

  const revisionMatch = UPDATE_REVISION_PATTERN.exec(text)
    ?? COMMIT_REVISION_PATTERN.exec(text)
    ?? EXTERNAL_REVISION_PATTERN.exec(text);
  if (revisionMatch) {
    return rowFromEvent(event, {
      kind: "revision",
      action: "Completed",
      path: text,
      actionCode: null,
      columns: null,
      revision: Number(revisionMatch[1]),
      conflictCount: null,
      conflict: false,
      binary: false,
      tone: "default",
    });
  }

  if (text === "Summary of conflicts:") {
    return rowFromEvent(event, {
      kind: "conflict-summary",
      action: "Conflicts",
      path: text,
      actionCode: "C",
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: true,
      binary: false,
      tone: "conflict",
    });
  }

  const conflictSummary = CONFLICT_SUMMARY_PATTERN.exec(text);
  if (conflictSummary) {
    const count = Number(conflictSummary[2]);
    return rowFromEvent(event, {
      kind: "conflict-summary",
      action: `${conflictSummary[1]} conflicts`,
      path: String(count),
      actionCode: "C",
      columns: null,
      revision: null,
      conflictCount: count,
      conflict: count > 0,
      binary: false,
      tone: count > 0 ? "conflict" : "default",
    });
  }

  const skippedSummary = SKIPPED_SUMMARY_PATTERN.exec(text);
  if (skippedSummary) {
    const count = Number(skippedSummary[1]);
    return rowFromEvent(event, {
      kind: "conflict-summary",
      action: "Skipped paths",
      path: String(count),
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: count,
      conflict: false,
      binary: false,
      tone: count > 0 ? "warning" : "default",
    });
  }

  const transmitting = /^Transmitting file data(?:\s+(.+))?$/u.exec(text);
  if (transmitting) {
    return rowFromEvent(event, {
      kind: "transfer",
      action: "Transmitting",
      path: transmitting[1] ? `file data ${transmitting[1]}` : "file data",
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      binary: false,
      tone: "default",
    });
  }

  const committing = /^Committing(?:\s+(.+))?$/u.exec(text);
  if (committing) {
    return rowFromEvent(event, {
      kind: "transfer",
      action: "Committing",
      path: committing[1] ?? "",
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      binary: false,
      tone: "default",
    });
  }

  const diagnostic = diagnosticRow(event, text);
  if (diagnostic) return diagnostic;

  return rowFromEvent(event, {
    kind: "output",
    action: event.kind === "stderr" ? "Diagnostic" : "Output",
    path: text,
    actionCode: null,
    columns: null,
    revision: null,
    conflictCount: null,
    conflict: false,
    binary: false,
    tone: "default",
  });
}

/**
 * Merge overlapping cursor pages. A later page replaces the same sequence so
 * settled activity metadata can update without duplicating transcript rows.
 */
export function mergeOperationEventPages(
  previous: readonly OperationJobEvent[],
  incoming: readonly OperationJobEvent[],
): OperationJobEvent[] {
  const merged = new Map<number, OperationJobEvent>();
  for (const event of previous) merged.set(event.sequence, event);
  for (const event of incoming) merged.set(event.sequence, event);
  return [...merged.values()].sort((left, right) => left.sequence - right.sequence);
}

export const CONFLICT_SUMMARY_HEADING = "Summary of conflicts:";

/**
 * Presents SVN's conflict summary block as one row: the heading row keeps its
 * identity and gains the counts as `Action: N` parts in SVN's own words (the
 * result table localizes them). Every original line stays in `raw`, and the
 * raw-output disclosure is built from the unfolded transcript.
 */
export function foldConflictSummaryRows(rows: readonly OperationOutputRow[]): OperationOutputRow[] {
  const result: OperationOutputRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (row.kind !== "conflict-summary" || row.path !== CONFLICT_SUMMARY_HEADING) {
      result.push(row);
      continue;
    }
    const parts: OperationOutputRow[] = [];
    while (rows[index + 1]?.kind === "conflict-summary" && rows[index + 1]!.path !== CONFLICT_SUMMARY_HEADING) {
      parts.push(rows[index + 1]!);
      index += 1;
    }
    if (parts.length === 0) {
      result.push(row);
      continue;
    }
    const conflict = parts.some((part) => part.conflict);
    const resolved = conflict && parts.every((part) => !part.conflict || part.tone === "resolved");
    result.push({
      ...row,
      path: `${CONFLICT_SUMMARY_HEADING} ${parts.map((part) => `${part.action}: ${part.path}`).join("; ")}`,
      raw: [row.raw, ...parts.map((part) => part.raw)].join("\n"),
      conflictCount: reportedConflictCount(parts) ?? null,
      conflict,
      tone: resolved ? "resolved" : conflict ? "conflict" : parts.some((part) => part.tone === "warning") ? "warning" : "default",
    });
  }
  return result;
}

/** Conflicts the operation itself reported in its summary; undefined without one. */
export function reportedConflictCount(rows: readonly OperationOutputRow[]): number | undefined {
  const counts = rows.filter((row) => row.kind === "conflict-summary" && / conflicts$/u.test(row.action) && row.conflictCount !== null);
  return counts.length ? counts.reduce((total, row) => total + row.conflictCount!, 0) : undefined;
}

export function parseOperationOutputEvents(events: readonly OperationJobEvent[]): OperationOutputRow[] {
  return mergeOperationEventPages([], events)
    .map(parseOutputEvent)
    .filter((row): row is OperationOutputRow => row !== null);
}

/**
 * Normalize a working-copy path for exact equality checks only. This does not
 * perform basename, suffix, or case-folded matching.
 */
export function normalizeOperationPath(rawPath: string): string {
  let value = rawPath.trim().replaceAll("\\", "/");
  const unc = value.startsWith("//");
  const rooted = !unc && value.startsWith("/");
  if (unc) value = value.slice(2);
  else if (rooted) value = value.slice(1);

  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments.at(-1) !== "..") {
        segments.pop();
      } else if (!rooted && !unc) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }

  if (segments[0] && /^[a-z]:$/u.test(segments[0])) {
    segments[0] = segments[0].toUpperCase();
  }
  const prefix = unc ? "//" : rooted ? "/" : "";
  return `${prefix}${segments.join("/")}` || (prefix || ".");
}

function conflictPathValue(conflict: OperationConflictPath): string {
  return typeof conflict === "string" ? conflict : conflict.path;
}

function baseTone(row: OperationOutputRow): OperationOutputTone {
  if (row.kind === "error") return "error";
  if (row.kind === "warning") return "warning";
  if (row.conflict) return "conflict";
  return row.tone === "success" || row.tone === "warning" ? row.tone : "default";
}

/**
 * Overlay the authoritative postflight conflict inventory by exact normalized
 * path. One existing path row is marked per conflict; a deterministic
 * synthetic row is appended when SVN did not emit a matching path row.
 *
 * A conflict resolved since keeps its row, marked resolved, so the transcript
 * still shows what the operation reported; a resolved row is appended only
 * when the operation reported no row for that path. Once the working copy has
 * no conflicts left, SVN's conflict summary is marked resolved too.
 */
export function overlayPostflightConflicts(
  rows: readonly OperationOutputRow[],
  conflicts: readonly OperationConflictPath[],
  resolvedPaths: readonly string[] = [],
  postflightAuthoritative = false,
): OperationOutputRow[] {
  const outputRows = rows
    .filter((row) => !row.synthetic)
    .map((row) => ({
      ...row,
      postflightConflict: false,
      tone: baseTone(row),
    }));
  const uniqueConflicts = new Map<string, string>();
  const uniqueResolvedPaths = new Map<string, string>();
  for (const conflict of conflicts) {
    const path = conflictPathValue(conflict);
    const normalized = normalizeOperationPath(path);
    if (!uniqueConflicts.has(normalized)) uniqueConflicts.set(normalized, path);
  }
  for (const path of resolvedPaths) {
    const normalized = normalizeOperationPath(path);
    if (!uniqueConflicts.has(normalized) && !uniqueResolvedPaths.has(normalized)) {
      uniqueResolvedPaths.set(normalized, path);
    }
  }
  if (postflightAuthoritative) {
    for (const row of outputRows) {
      if (row.kind !== "path" || !row.conflict) continue;
      const normalized = normalizeOperationPath(row.path);
      if (!uniqueConflicts.has(normalized) && !uniqueResolvedPaths.has(normalized)) {
        uniqueResolvedPaths.set(normalized, row.path);
      }
    }
  }

  const rowIndexesByPath = new Map<string, number[]>();
  for (let index = 0; index < outputRows.length; index += 1) {
    const row = outputRows[index]!;
    if (row.kind !== "path") continue;
    const key = normalizeOperationPath(row.path);
    const indexes = rowIndexesByPath.get(key);
    if (indexes) indexes.push(index);
    else rowIndexesByPath.set(key, [index]);
  }

  const latestMatchingRow = (normalizedPath: string): number | undefined => {
    const candidates = rowIndexesByPath.get(normalizedPath) ?? [];
    for (let candidateIndex = candidates.length - 1; candidateIndex >= 0; candidateIndex -= 1) {
      const candidate = candidates[candidateIndex]!;
      if (outputRows[candidate]!.conflict) return candidate;
    }
    return candidates.at(-1);
  };

  for (const [normalizedResolvedPath, originalResolvedPath] of uniqueResolvedPaths) {
    const rowIndex = latestMatchingRow(normalizedResolvedPath);
    if (rowIndex !== undefined && outputRows[rowIndex]!.conflict) {
      outputRows[rowIndex] = { ...outputRows[rowIndex]!, tone: "resolved" };
      continue;
    }
    outputRows.push({
      id: `postflight-resolved-${encodeURIComponent(normalizedResolvedPath)}`,
      sequence: null,
      at: null,
      stream: "postflight",
      kind: "path",
      action: "Resolved",
      path: originalResolvedPath,
      raw: originalResolvedPath,
      actionCode: null,
      columns: null,
      revision: null,
      conflictCount: null,
      conflict: false,
      postflightConflict: false,
      synthetic: true,
      binary: false,
      tone: "success",
    });
  }

  for (const [normalizedConflictPath, originalConflictPath] of uniqueConflicts) {
    const rowIndex = latestMatchingRow(normalizedConflictPath);
    if (rowIndex !== undefined) {
      const row = outputRows[rowIndex]!;
      outputRows[rowIndex] = {
        ...row,
        postflightConflict: true,
        tone: "conflict",
      };
      continue;
    }

    outputRows.push({
      id: `postflight-conflict-${encodeURIComponent(normalizedConflictPath)}`,
      sequence: null,
      at: null,
      stream: "postflight",
      kind: "path",
      action: "Conflicted",
      path: originalConflictPath,
      raw: originalConflictPath,
      actionCode: "C",
      columns: {
        content: "C",
        properties: null,
        lockBroken: false,
        treeConflict: false,
        copiedWithHistory: false,
      },
      revision: null,
      conflictCount: null,
      conflict: true,
      postflightConflict: true,
      synthetic: true,
      binary: false,
      tone: "conflict",
    });
  }
  if (postflightAuthoritative && uniqueConflicts.size === 0) {
    for (let index = 0; index < outputRows.length; index += 1) {
      const row = outputRows[index]!;
      if (row.kind === "conflict-summary" && row.conflict) outputRows[index] = { ...row, tone: "resolved" };
    }
  }
  return outputRows;
}
