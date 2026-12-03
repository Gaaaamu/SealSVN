import { CONFLICT_SUMMARY_HEADING, type OperationOutputRow } from "../lib/operation-output.js";
import type { MessageKey } from "./types.js";

type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

/**
 * The output parser keeps SVN's own English action words as stable row data;
 * only the result table translates them. Unknown words stay verbatim so a new
 * SVN notification is still readable.
 */
const ACTION_KEYS: Readonly<Record<string, MessageKey>> = {
  Added: "operationOutput.added",
  Updated: "operationOutput.updated",
  Deleted: "operationOutput.deleted",
  Conflicted: "operationOutput.conflicted",
  Merged: "operationOutput.merged",
  Existed: "operationOutput.existed",
  Replaced: "operationOutput.replaced",
  External: "operationOutput.external",
  Sending: "operationOutput.sending",
  Adding: "operationOutput.adding",
  Deleting: "operationOutput.deleting",
  Replacing: "operationOutput.replacing",
  Updating: "operationOutput.updating",
  Completed: "operationOutput.completed",
  Conflicts: "operationOutput.conflicts",
  "Text conflicts": "operationOutput.textConflicts",
  "Property conflicts": "operationOutput.propertyConflicts",
  "Tree conflicts": "operationOutput.treeConflicts",
  "Skipped paths": "operationOutput.skippedPaths",
  Transmitting: "operationOutput.transmitting",
  Committing: "operationOutput.committing",
  Resolved: "operationOutput.resolved",
  Error: "operationOutput.error",
  Warning: "operationOutput.warning",
  Diagnostic: "operationOutput.diagnostic",
  Output: "operationOutput.output",
};

export function operationActionLabel(action: string, t: Translate): string {
  const key = ACTION_KEYS[action];
  return key ? t(key) : action;
}

/** Localized text for summary rows whose "path" cell carries an SVN sentence. */
export function operationSummaryText(row: OperationOutputRow, t: Translate): string {
  if (row.kind === "revision" && row.revision !== null) {
    const revision = row.revision;
    if (/^Committed revision /u.test(row.path)) return t("operationOutput.committedRevision", { revision });
    if (/^Updated to revision /u.test(row.path)) return t("operationOutput.updatedToRevision", { revision });
    if (/^At revision /u.test(row.path)) return t("operationOutput.atRevision", { revision });
    if (/^External at revision /u.test(row.path)) return t("operationOutput.externalAtRevision", { revision });
  }
  if (row.kind === "conflict-summary" && row.path === CONFLICT_SUMMARY_HEADING) return t("operationOutput.conflictSummary");
  if (row.kind === "conflict-summary" && row.path.startsWith(`${CONFLICT_SUMMARY_HEADING} `)) {
    // A folded summary: "Text conflicts: 2; Property conflicts: 1".
    const parts = row.path.slice(CONFLICT_SUMMARY_HEADING.length + 1).split("; ").map((part) => {
      const separator = part.lastIndexOf(": ");
      return separator < 0 ? part : `${operationActionLabel(part.slice(0, separator), t)} ${part.slice(separator + 2)}`;
    });
    return t("operationOutput.conflictSummaryParts", { parts: parts.join(t("operationOutput.summaryPartSeparator")) });
  }
  if (row.kind === "transfer" && /^file data\b/u.test(row.path)) return row.path.replace(/^file data/u, t("operationOutput.fileData"));
  return row.path;
}
