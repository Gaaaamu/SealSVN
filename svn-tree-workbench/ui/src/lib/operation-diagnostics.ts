import { normalizeOperationPath, parseOperationOutputEvents, type OperationOutputRow } from "./operation-output.js";
import type { MessageKey } from "../i18n/types.js";
import type { WorkingCopyInfo } from "../types.js";

export interface OperationDiagnostic {
  /** Display path only: never use a diagnostic path as an operation target. */
  path: string;
  reason: string;
  reasonKey?: MessageKey;
  codes: string[];
  lines: string[];
}

export interface OperationResultRow extends OperationOutputRow {
  diagnostic?: OperationDiagnostic;
}

/** Preflight/start failures may have no child-process output at all. */
export function withOperationFailure(rows: readonly OperationOutputRow[], error?: string): readonly OperationOutputRow[] {
  if (!error || rows.some((row) => row.kind === "error")) return rows;
  const fallback = parseOperationOutputEvents(error.split(/\r?\n/u).map((text, index) => ({ sequence: index, at: "", kind: "stderr", text })));
  return [...rows, ...fallback.map((row): OperationOutputRow => ({ ...row, id: `operation-job-error-${row.sequence}`, kind: "error", action: "Error", tone: "error", synthetic: true }))];
}

interface DiagnosticPart {
  row: OperationOutputRow;
  text: string;
  path: string | undefined;
  reason: string;
  code: string | undefined;
  wrapper: boolean;
  context: boolean;
  repositoryLocator: boolean;
}

/** Only remove a proven root prefix; never guess a path from a basename. */
export function operationDisplayPath(value: string, workingCopyRoot?: string): string {
  if (!workingCopyRoot) return value;
  const normalized = normalizeOperationPath(value);
  const root = normalizeOperationPath(workingCopyRoot).replace(/\/$/u, "");
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : value;
}

function diagnosticPart(row: OperationOutputRow): DiagnosticPart {
  const match = /^(?:svn:\s*)?(?:error:\s*)?(?:(E\d{6}):\s*)?(.*)$/iu.exec(row.raw.trim());
  const code = match?.[1];
  const text = match?.[2] ?? row.raw;
  const wrapper = /^(?:Commit|Update|Merge|Switch|Checkout|Lock|Unlock) failed\s*\(details follow\):?$/iu.test(text);
  const context = /^While (?:preparing|processing|updating|committing|handling)\b/iu.test(text);
  // SVN quotes paths in its native diagnostics. A quote is a path only in a
  // recognized path-bearing sentence or when it is an absolute/URL locator.
  const quoted = /(?:^|\s)('((?:[^'\r\n]|'(?![\s:]))+)')(?=[:\s.]|$)/u.exec(text);
  const candidate = quoted?.[2];
  const path = candidate && (
    /^(?:File|Directory|Path|Working copy|Node|Aborting commit|Can't (?:open|read|write)|Unable to (?:open|read|write)|While (?:preparing|processing|updating|committing|handling))\b/iu.test(text)
    || /^(?:[a-z]:[\\/]|[\\/]|[a-z]+:\/\/)/iu.test(candidate)
  ) ? candidate : undefined;
  const repositoryLocator = Boolean(path && /(?:^|\/)!(?:svn)(?:\/|$)/iu.test(path.replaceAll("\\", "/")));
  let reason = path && quoted ? text.replace(quoted[1]!, "").replace(/\s+/gu, " ").trim() : text;
  if (path) {
    // A colon after the path is punctuation, not part of the cause.
    reason = reason.replace(/^(?:(?:File|Directory|Path|Node)\s*)?:\s*/iu, "");
    reason = reason.replace(/\s+:\s*/u, ": ");
    reason = reason.replace(/^(?:Can't|Unable to)\s+(?:open|read|write)(?:\s+(?:file|directory))?:\s*/iu, "");
  }
  return { row, text, path, reason, code, wrapper, context, repositoryLocator };
}

function reasonKey(reason: string): MessageKey | undefined {
  if (/^(?:File|Directory|Path|Node)?\s*(?:is )?out of date\.?$/iu.test(reason)) return "operationProgress.errorOutOfDate";
  if (/^Aborting commit due to unresolved conflicts\.?$/iu.test(reason)) return "operationProgress.errorUnresolvedConflicts";
  if (/^Aborting commit:?\s*remains in (?:tree-)?conflict\.?$/iu.test(reason)) return "operationProgress.errorRemainsInConflict";
  return undefined;
}

/**
 * The repository path of the working-copy root (for example `trunk`), derived
 * from `svn info` of the session scope. Undefined when it cannot be proven.
 */
export function workingCopyRootRepositoryPath(info: WorkingCopyInfo | undefined): string | undefined {
  if (!info || !info.repositoryUrl.startsWith(info.repositoryRoot)) return undefined;
  let scopeRepositoryPath: string;
  try {
    scopeRepositoryPath = normalizeOperationPath(decodeURIComponent(info.repositoryUrl.slice(info.repositoryRoot.length))).replace(/^\//u, "").replace(/^\.$/u, "");
  } catch {
    return undefined;
  }
  const scope = normalizeOperationPath(info.scopePath);
  const root = normalizeOperationPath(info.workingCopyRoot);
  if (scope === root) return scopeRepositoryPath;
  if (!scope.startsWith(`${root}/`)) return undefined;
  const scopeRelative = scope.slice(root.length + 1);
  if (scopeRepositoryPath === scopeRelative) return "";
  return scopeRepositoryPath.endsWith(`/${scopeRelative}`)
    ? scopeRepositoryPath.slice(0, -scopeRelative.length - 1)
    : undefined;
}

/**
 * SVN reports one out-of-date node twice: by its working-copy path and then by
 * its repository path (`File '/trunk/a.txt' is out of date`). The second is
 * the same node only when it directly follows with the same cause and equals
 * the working-copy root's repository path joined with the first's relative
 * path; without a proven repository path nothing is folded.
 */
function repositoryEchoOf(
  previous: DiagnosticPart | undefined,
  part: DiagnosticPart,
  workingCopyRoot?: string,
  rootRepositoryPath?: string,
): boolean {
  if (!workingCopyRoot || rootRepositoryPath === undefined) return false;
  if (!previous?.path || !part.path?.startsWith("/") || previous.reason !== part.reason) return false;
  const local = operationDisplayPath(previous.path, workingCopyRoot);
  if (local === previous.path) return false;
  const expected = [rootRepositoryPath, normalizeOperationPath(local)].filter(Boolean).join("/");
  return normalizeOperationPath(part.path).replace(/^\//u, "") === expected;
}

/**
 * Group native error chains, not arbitrary equal codes. Different concrete
 * paths remain separate errors. Known wrappers and While-preparing/!svn
 * context may join a chain; unfamiliar diagnostic text is always retained.
 * The input transcript stays untouched for the raw-output disclosure.
 */
export function groupOperationDiagnostics(
  rows: readonly OperationOutputRow[],
  workingCopyRoot?: string,
  rootRepositoryPath?: string,
): OperationResultRow[] {
  const result: OperationResultRow[] = [];
  let chain: DiagnosticPart[] = [];

  const flush = () => {
    if (!chain.length) return;
    const first = chain[0]!;
    const target = chain.find((part) => part.path && !part.repositoryLocator)?.path
      ?? chain.find((part) => part.path)?.path ?? "";
    const causes = chain.filter((part) => !part.wrapper && !part.context);
    // In a recognized context chain the final leaf explains the wrapper.
    // Otherwise retain every distinct cause rather than silently dropping one.
    const contextual = chain.some((part) => part.context);
    const reasonParts = contextual && causes.length > 1
      ? causes.filter((part) => !part.path || !/^(?:File|Directory|Path|Node)\s+could not be prepared\.?$/iu.test(part.reason))
      : causes;
    const reason = [...new Set(reasonParts.map((part) => part.reason).filter(Boolean))].join("\n")
      || chain.at(-1)!.text;
    const path = operationDisplayPath(target, workingCopyRoot);
    const localizedReason = reasonKey(reason);
    const diagnostic: OperationDiagnostic = {
      path,
      reason,
      codes: [...new Set(chain.flatMap((part) => part.code ? [part.code] : []))],
      lines: chain.map((part) => part.row.raw),
      ...(localizedReason ? { reasonKey: localizedReason } : {}),
    };
    result.push({ ...first.row, path, raw: diagnostic.lines.join("\n"), diagnostic });
    chain = [];
  };

  for (const row of rows) {
    if (row.kind !== "error") {
      flush();
      result.push(row);
      continue;
    }
    const part = diagnosticPart(row);
    const last = chain.at(-1);
    const existingPath = chain.find((item) => item.path && !item.repositoryLocator)?.path;
    const samePath = existingPath && part.path
      && normalizeOperationPath(existingPath) === normalizeOperationPath(part.path);
    const wrapperOnly = chain.length > 0 && chain.every((item) => item.wrapper);
    const continuation = part.context && (samePath || chain.every((item) => item.wrapper || item.context))
      || part.repositoryLocator && chain.some((item) => item.context)
      || Boolean(last?.context && (!part.path || samePath))
      || repositoryEchoOf(last, part, workingCopyRoot, rootRepositoryPath);
    if (chain.length && !wrapperOnly && !continuation) flush();
    // A new explicit wrapper starts a new chain, even for the same target.
    if (part.wrapper && chain.length) flush();
    chain.push(part);
  }
  flush();
  return result;
}
