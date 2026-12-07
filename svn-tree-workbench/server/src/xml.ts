import { stat } from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { createHash } from "node:crypto";
import iconv from "iconv-lite";
import type {
  ChangedPath,
  LogEntry,
  RepositoryStatusGroup,
  RepositoryStatusItem,
  RepositoryStatusSnapshot,
  StatusItem,
  StatusSnapshot,
  WorkingCopyInfo,
} from "./types.js";
import { isNativePathInside, toRelativeDisplayPath } from "./path-security.js";
import { compareCaseInsensitiveText, compareText } from "./text-sort.js";
import {
  DEFAULT_LOG_PARSE_LIMITS,
  logSafetyLimitError,
  type LogParseLimits,
} from "./log-limits.js";
import {
  assertSingleInfoXmlWithinLimits,
  assertStatusResultWithinLimits,
  assertStatusXmlWithinLimits,
  mapWithConcurrencyLimit,
  MAX_STATUS_RESULT_ITEMS,
  MAX_STATUS_STAT_CONCURRENCY,
} from "./status-limits.js";

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseAttributeValue: false,
  trimValues: false,
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object" && "#text" in value) {
    return String((value as { "#text": unknown })["#text"] ?? "");
  }
  return "";
}

const LEGACY_LATIN1_MOJIBAKE = /[\u00c0-\u00ff]/gu;
const HAN_CHARACTER = /\p{Script=Han}/u;

/**
 * Some older Windows SVN clients submitted GBK/GB18030 bytes as if they were
 * Latin-1 text. SVN correctly stores that already-corrupted Unicode string in
 * its UTF-8 XML response. Recover only a lossless, Chinese-looking candidate;
 * ordinary UTF-8 commit messages are left untouched.
 */
function recoverLegacyChineseLogMessage(value: string): string {
  const mojibakeCharacterCount = value.match(LEGACY_LATIN1_MOJIBAKE)?.length ?? 0;
  if (mojibakeCharacterCount < 4 || [...value].some((character) => character.codePointAt(0)! > 0xff)) {
    return value;
  }
  const source = Buffer.from(value, "latin1");
  const recovered = iconv.decode(source, "gb18030");
  if (
    recovered.includes("\ufffd")
    || !HAN_CHARACTER.test(recovered)
    || !iconv.encode(recovered, "gb18030").equals(source)
  ) {
    return value;
  }
  return recovered;
}

function numericValue(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function lockValue(value: any): StatusItem["lock"] | undefined {
  if (!value) return undefined;
  const owner = textValue(value.owner);
  return {
    owner,
    comment: textValue(value.comment),
    created: textValue(value.created),
  };
}

export function statusHash(items: readonly StatusItem[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        items.map(({ path: itemPath, itemStatus, propertyStatus, revision, size, isDirectory, treeConflicted, lock }) => ({
          path: itemPath,
          itemStatus,
          propertyStatus,
          revision,
          size,
          isDirectory,
          treeConflicted,
          lockOwner: lock?.owner,
        })),
      ),
    )
    .digest("hex");
}

export function parseInfoXml(xml: string, requestedScope: string): WorkingCopyInfo {
  assertSingleInfoXmlWithinLimits(xml);
  const document = parser.parse(xml) as Record<string, any>;
  const entry = document.info?.entry;
  const wcRoot = textValue(entry?.["wc-info"]?.["wcroot-abspath"]);
  if (!entry || !wcRoot) throw new Error("svn info did not return a working-copy root.");
  return {
    scopePath: path.resolve(requestedScope),
    workingCopyRoot: path.resolve(wcRoot),
    repositoryRoot: textValue(entry.repository?.root),
    repositoryUrl: textValue(entry.url),
    repositoryUuid: textValue(entry.repository?.uuid),
    revision: numericValue(entry.revision),
  };
}

export interface ParsedPathInfo {
  kind: string;
  url: string;
  repositoryRoot: string;
  repositoryUuid: string;
  revision: number;
  lock?: {
    token: string;
    owner: string;
    comment: string;
    created: string;
  };
}

export function parsePathInfoXml(xml: string): ParsedPathInfo {
  assertSingleInfoXmlWithinLimits(xml);
  const document = parser.parse(xml) as Record<string, any>;
  const entry = asArray(document.info?.entry)[0];
  if (!entry) throw new Error("svn info did not return an entry.");
  const lock = entry.lock
    ? {
        token: textValue(entry.lock.token),
        owner: textValue(entry.lock.owner),
        comment: textValue(entry.lock.comment),
        created: textValue(entry.lock.created),
      }
    : undefined;
  return {
    kind: String(entry.kind ?? "unknown"),
    url: textValue(entry.url),
    repositoryRoot: textValue(entry.repository?.root),
    repositoryUuid: textValue(entry.repository?.uuid),
    revision: numericValue(entry.revision),
    ...(lock ? { lock } : {}),
  };
}

export function parseRepositoryInfoXml(xml: string): Omit<ParsedPathInfo, "lock"> {
  const parsed = parsePathInfoXml(xml);
  return {
    kind: parsed.kind,
    url: parsed.url,
    repositoryRoot: parsed.repositoryRoot,
    repositoryUuid: parsed.repositoryUuid,
    revision: parsed.revision,
  };
}

export function parseStatusPathKindsXml(xml: string, info: WorkingCopyInfo): Map<string, boolean> {
  assertStatusXmlWithinLimits(xml, "SVN status path-kind XML");
  const document = parser.parse(xml) as Record<string, any>;
  const kinds = new Map<string, boolean>();
  for (const entry of asArray(document.info?.entry)) {
    const rawPath = textValue(entry?.path);
    const kind = String(entry?.kind ?? "unknown");
    if (!rawPath || (kind !== "dir" && kind !== "file")) continue;
    const absolutePath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(info.scopePath, rawPath);
    kinds.set(toRelativeDisplayPath(info.scopePath, absolutePath), kind === "dir");
    assertStatusResultWithinLimits(kinds.size, "SVN status path-kind result");
  }
  return kinds;
}

/**
 * Absolute paths of the file nodes in `svn info --xml` output, read against
 * the directory the command ran in when SVN prints them relative.
 */
export function parseInfoFilePathsXml(xml: string, cwd: string): string[] {
  assertStatusXmlWithinLimits(xml, "SVN info file-path XML");
  const document = parser.parse(xml) as Record<string, any>;
  const files: string[] = [];
  for (const entry of asArray(document.info?.entry)) {
    const rawPath = textValue(entry?.path);
    if (!rawPath || String(entry?.kind ?? "") !== "file") continue;
    files.push(path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath));
  }
  return files;
}

const CONFLICT_ARTIFACT_ELEMENTS = ["prev-base-file", "prev-wc-file", "cur-base-file", "prop-file"] as const;

/**
 * Conflict artifact files per victim from `svn info --xml`, as scope-relative
 * paths. Names come only from the XML; nothing is derived from a suffix. A
 * relative name is read against the victim's own directory, and an artifact
 * outside the status scope is dropped rather than guessed.
 */
export function parseConflictArtifactPathsXml(xml: string, info: WorkingCopyInfo): Map<string, string[]> {
  assertStatusXmlWithinLimits(xml, "SVN conflict artifact XML");
  const document = parser.parse(xml) as Record<string, any>;
  const artifactsByVictim = new Map<string, string[]>();
  for (const entry of asArray(document.info?.entry)) {
    const rawPath = textValue(entry?.path);
    if (!rawPath) continue;
    const victim = resolveStatusPath(rawPath, info);
    const victimDirectory = String(entry?.kind ?? "") === "dir" ? victim : path.dirname(victim);
    const artifacts = new Set<string>();
    for (const conflict of asArray(entry?.conflict)) {
      for (const element of CONFLICT_ARTIFACT_ELEMENTS) {
        const rawArtifact = textValue((conflict as Record<string, unknown> | undefined)?.[element]).trim();
        if (!rawArtifact) continue;
        const absolute = path.isAbsolute(rawArtifact) ? path.resolve(rawArtifact) : path.resolve(victimDirectory, rawArtifact);
        // Shared containment rule: a legitimate "..name" file stays inside.
        if (!isNativePathInside(info.scopePath, absolute) || path.relative(info.scopePath, absolute) === "") continue;
        artifacts.add(toRelativeDisplayPath(info.scopePath, absolute));
      }
    }
    if (artifacts.size > 0) artifactsByVictim.set(toRelativeDisplayPath(info.scopePath, victim), [...artifacts]);
  }
  return artifactsByVictim;
}

export function applyConflictArtifacts(snapshot: StatusSnapshot, artifactsByVictim: ReadonlyMap<string, string[]>): StatusSnapshot {
  if (artifactsByVictim.size === 0) return snapshot;
  const items = snapshot.items.map((item) => {
    const conflictArtifacts = artifactsByVictim.get(item.path);
    return conflictArtifacts ? { ...item, conflictArtifacts } : item;
  });
  return { ...snapshot, items };
}

export function applyStatusPathKinds(snapshot: StatusSnapshot, kinds: ReadonlyMap<string, boolean>): StatusSnapshot {
  let changed = false;
  const items = snapshot.items.map((item) => {
    const isDirectory = kinds.get(item.path);
    if (isDirectory === undefined || isDirectory === item.isDirectory) return item;
    changed = true;
    return { ...item, isDirectory };
  });
  return changed ? { ...snapshot, items, hash: statusHash(items) } : snapshot;
}

async function inspectPath(absolutePath: string): Promise<{ isDirectory: boolean; size?: number }> {
  try {
    const details = await stat(absolutePath);
    return details.isDirectory() ? { isDirectory: true } : { isDirectory: false, size: details.size };
  } catch {
    return { isDirectory: false };
  }
}

function resolveStatusPath(rawPath: string, info: WorkingCopyInfo): string {
  return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(info.scopePath, rawPath);
}

/**
 * Builds a stable fingerprint for the complete `svn status --xml --verbose`
 * structure. Raw XML is not suitable for approval tokens because SVN may
 * refresh non-semantic serialization details between otherwise identical
 * commands. This keeps the fields that affect working-copy identity and merge
 * or patch safety, including clean mixed-revision and switched entries.
 */
export function statusStructureFingerprint(
  xml: string,
  info: WorkingCopyInfo,
): { hash: string; hasSwitched: boolean } {
  assertStatusXmlWithinLimits(xml, "SVN status structure XML");
  const document = parser.parse(xml) as Record<string, any>;
  const entries = asArray(document.status?.target).flatMap((target) =>
    asArray(target?.entry).map((entry) => {
      const wcStatus = entry?.["wc-status"] ?? {};
      const repositoryStatus = entry?.["repos-status"] ?? {};
      const rawPath = textValue(entry?.path);
      const absolutePath = resolveStatusPath(rawPath, info);
      return {
        path: toRelativeDisplayPath(info.workingCopyRoot, absolutePath),
        item: String(wcStatus.item ?? "none"),
        properties: String(wcStatus.props ?? "none"),
        revision: wcStatus.revision === undefined ? undefined : numericValue(wcStatus.revision),
        switched: String(wcStatus.switched ?? "false") === "true",
        copied: String(wcStatus.copied ?? "false") === "true",
        treeConflicted: String(wcStatus["tree-conflicted"] ?? "false") === "true",
        workingCopyLocked: String(wcStatus["wc-locked"] ?? "false") === "true",
        commitRevision: wcStatus.commit?.revision === undefined
          ? undefined
          : numericValue(wcStatus.commit.revision),
        repositoryItem: String(repositoryStatus.item ?? "none"),
        repositoryProperties: String(repositoryStatus.props ?? "none"),
      };
    }),
  );
  entries.sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
  return {
    hash: createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
    hasSwitched: entries.some((entry) => entry.switched),
  };
}

function sameNativePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US")
    : normalizedLeft === normalizedRight;
}

function relevantStatus(item: string, props: string, treeConflicted: boolean): boolean {
  return (
    !["normal", "none", "ignored", "external"].includes(item) ||
    !["normal", "none"].includes(props) ||
    treeConflicted
  );
}

export async function parseStatusXml(xml: string, info: WorkingCopyInfo): Promise<StatusSnapshot> {
  assertStatusXmlWithinLimits(xml);
  const document = parser.parse(xml) as Record<string, any>;
  const targets = asArray(document.status?.target);
  // SVN writes `moved-from`/`moved-to` relative to the target the entry was
  // reported under (absolute only for a working-copy root target), so each
  // entry keeps its target as the anchor for those paths.
  const anchors = new Map<any, string>();
  const rawEntries = targets.flatMap((target) => {
    const anchor = resolveStatusPath(textValue(target?.path) || info.scopePath, info);
    return asArray(target?.entry).map((entry) => {
      if (entry && typeof entry === "object") anchors.set(entry, anchor);
      return entry;
    });
  });
  const changedEntries = rawEntries.filter((entry) => {
    const wcStatus = entry?.["wc-status"];
    if (!wcStatus) return false;
    const item = String(wcStatus.item ?? "none");
    const props = String(wcStatus.props ?? "none");
    const treeConflicted = String(wcStatus["tree-conflicted"] ?? "false") === "true";
    return relevantStatus(item, props, treeConflicted);
  });
  assertStatusResultWithinLimits(changedEntries.length);
  const items = await mapWithConcurrencyLimit(
    changedEntries,
    MAX_STATUS_STAT_CONCURRENCY,
    async (entry): Promise<StatusItem> => {
      const rawPath = textValue(entry.path);
      const absolutePath = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(info.scopePath, rawPath);
      const relativePath = toRelativeDisplayPath(info.scopePath, absolutePath);
      const details = await inspectPath(absolutePath);
      const wcStatus = entry["wc-status"];
      const treeConflicted = String(wcStatus["tree-conflicted"] ?? "false") === "true";
      const propertyStatus = String(wcStatus.props ?? "none");
      const rawItemStatus = String(wcStatus.item ?? "none");
      const itemStatus = treeConflicted || propertyStatus === "conflicted"
        ? "conflicted"
        : ["normal", "none"].includes(rawItemStatus) && propertyStatus !== "none"
          ? "modified"
          : rawItemStatus;
      const revision = wcStatus.revision === undefined ? undefined : numericValue(wcStatus.revision);
      const lock = lockValue(wcStatus.lock ?? entry?.["repos-status"]?.lock);
      const anchor = anchors.get(entry) ?? info.scopePath;
      const movedPath = (raw: string) => toRelativeDisplayPath(info.scopePath, path.resolve(anchor, raw));
      return {
        path: relativePath,
        absolutePath,
        name: path.basename(absolutePath),
        itemStatus,
        propertyStatus,
        contentModified: rawItemStatus === "modified",
        ...(revision === undefined ? {} : { revision }),
        isVersioned: rawItemStatus !== "unversioned" && rawItemStatus !== "ignored",
        isDirectory: details.isDirectory,
        treeConflicted,
        ...(String(wcStatus.copied ?? "false") === "true" ? { copied: true } : {}),
        ...(textValue(wcStatus["moved-from"]) ? { movedFrom: movedPath(textValue(wcStatus["moved-from"])) } : {}),
        ...(textValue(wcStatus["moved-to"]) ? { movedTo: movedPath(textValue(wcStatus["moved-to"])) } : {}),
        ...(lock ? { lock } : {}),
        ...(details.size === undefined ? {} : { size: details.size }),
      };
    },
  );
  items.sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
  const hash = statusHash(items);
  return { info, generatedAt: new Date().toISOString(), hash, items };
}

export interface ParsedConflictStatusEntry {
  absolutePath: string;
  itemStatus: string;
  propertyStatus: string;
  treeConflicted: boolean;
}

/**
 * Parses only the fields needed to inventory conflicts. Unlike `parseStatusXml`,
 * this does not stat paths before the service has canonically validated them.
 */
export function parseConflictStatusXml(
  xml: string,
  info: WorkingCopyInfo,
): ParsedConflictStatusEntry[] {
  assertStatusXmlWithinLimits(xml, "SVN conflict status XML");
  const document = parser.parse(xml) as Record<string, any>;
  const entries = asArray(document.status?.target).flatMap((target) => asArray(target?.entry));
  const conflicts: ParsedConflictStatusEntry[] = [];
  for (const entry of entries) {
    const wcStatus = entry?.["wc-status"];
    if (!wcStatus) continue;
    const itemStatus = String(wcStatus.item ?? "none");
    const propertyStatus = String(wcStatus.props ?? "none");
    const treeConflicted = String(wcStatus["tree-conflicted"] ?? "false") === "true";
    if (itemStatus !== "conflicted" && propertyStatus !== "conflicted" && !treeConflicted) continue;
    const rawPath = textValue(entry?.path);
    if (!rawPath) continue;
    conflicts.push({
      absolutePath: resolveStatusPath(rawPath, info),
      itemStatus,
      propertyStatus,
      treeConflicted,
    });
    assertStatusResultWithinLimits(conflicts.length, "SVN conflict status result");
  }
  return conflicts;
}

export async function parseRepositoryStatusXml(
  xml: string,
  info: WorkingCopyInfo,
  includeExternals: boolean,
  targetInfo: WorkingCopyInfo = info,
  resourceOptions: {
    maxResultItems?: number;
    resultSubject?: string;
    inspect?: (absolutePath: string) => Promise<{ isDirectory: boolean; size?: number }>;
  } = {},
): Promise<RepositoryStatusSnapshot> {
  const maxResultItems = resourceOptions.maxResultItems ?? MAX_STATUS_RESULT_ITEMS;
  const resultSubject = resourceOptions.resultSubject ?? "SVN repository status result";
  const inspect = resourceOptions.inspect ?? inspectPath;
  assertStatusXmlWithinLimits(xml, "SVN repository status XML");
  const document = parser.parse(xml) as Record<string, any>;
  const targets = asArray(document.status?.target);
  const plans: Array<{
    scopePath: string;
    kind: "working-copy" | "external";
    againstRevision?: number;
    candidateEntries: any[];
  }> = [];
  let resultItemCount = 0;
  for (const target of targets) {
    const rawTargetPath = textValue(target?.path) || info.scopePath;
    const scopePath = resolveStatusPath(rawTargetPath, info);
    const kind = sameNativePath(scopePath, info.scopePath) ? "working-copy" as const : "external" as const;
    if (kind === "external" && !includeExternals) continue;
    const againstValue = target?.against?.revision;
    const againstRevision = againstValue === undefined ? undefined : numericValue(againstValue);
    const candidateEntries = asArray(target?.entry).filter((entry) => {
      const wcStatus = entry?.["wc-status"];
      if (!wcStatus) return false;
      const rawItemStatus = String(wcStatus.item ?? "none");
      if (rawItemStatus === "ignored" || rawItemStatus === "external") return false;
      const propertyStatus = String(wcStatus.props ?? "none");
      const treeConflicted = String(wcStatus["tree-conflicted"] ?? "false") === "true";
      const reposStatus = entry?.["repos-status"];
      const repositoryItemStatus = String(reposStatus?.item ?? "none");
      const repositoryPropertyStatus = String(reposStatus?.props ?? "none");
      const outOfDate = !["normal", "none"].includes(repositoryItemStatus) ||
        !["normal", "none"].includes(repositoryPropertyStatus);
      return relevantStatus(rawItemStatus, propertyStatus, treeConflicted) || outOfDate || Boolean(reposStatus?.lock || wcStatus.lock);
    });
    resultItemCount += candidateEntries.length;
    assertStatusResultWithinLimits(resultItemCount, resultSubject, maxResultItems);
    plans.push({
      scopePath,
      kind,
      ...(againstRevision === undefined ? {} : { againstRevision }),
      candidateEntries,
    });
  }

  const groups: RepositoryStatusGroup[] = [];
  for (const plan of plans) {
    const { scopePath, kind, againstRevision, candidateEntries } = plan;
    const items = await mapWithConcurrencyLimit(
      candidateEntries,
      MAX_STATUS_STAT_CONCURRENCY,
      async (entry): Promise<RepositoryStatusItem> => {
        const wcStatus = entry["wc-status"];
        const rawItemStatus = String(wcStatus.item ?? "none");
        const propertyStatus = String(wcStatus.props ?? "none");
        const treeConflicted = String(wcStatus["tree-conflicted"] ?? "false") === "true";
        const reposStatus = entry?.["repos-status"];
        const repositoryItemStatus = String(reposStatus?.item ?? "none");
        const repositoryPropertyStatus = String(reposStatus?.props ?? "none");
        const outOfDate = !["normal", "none"].includes(repositoryItemStatus) ||
          !["normal", "none"].includes(repositoryPropertyStatus);
        const rawPath = textValue(entry.path);
        const absolutePath = resolveStatusPath(rawPath, info);
        const details = await inspect(absolutePath);
        const itemStatus = treeConflicted || propertyStatus === "conflicted"
          ? "conflicted"
          : ["normal", "none"].includes(rawItemStatus) && propertyStatus !== "none"
            ? "modified"
            : rawItemStatus;
        const revision = wcStatus.revision === undefined ? undefined : numericValue(wcStatus.revision);
        const repositoryRevision = reposStatus?.revision === undefined ? undefined : numericValue(reposStatus.revision);
        const repositoryLock = lockValue(reposStatus?.lock);
        const lock = lockValue(wcStatus.lock ?? reposStatus?.lock);
        return {
          path: toRelativeDisplayPath(info.scopePath, absolutePath),
          absolutePath,
          name: path.basename(absolutePath),
          itemStatus,
          propertyStatus,
          ...(revision === undefined ? {} : { revision }),
          isVersioned: rawItemStatus !== "unversioned",
          isDirectory: details.isDirectory,
          treeConflicted,
          ...(lock ? { lock } : {}),
          ...(details.size === undefined ? {} : { size: details.size }),
          repositoryItemStatus,
          repositoryPropertyStatus,
          ...(repositoryRevision === undefined ? {} : { repositoryRevision }),
          ...(repositoryLock ? { repositoryLock } : {}),
          outOfDate,
        };
      },
    );
    items.sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
    groups.push({
      kind,
      scopePath,
      path: sameNativePath(scopePath, info.scopePath) ? "." : toRelativeDisplayPath(info.scopePath, scopePath),
      target: { ...targetInfo, scopePath },
      ...(againstRevision === undefined ? {} : { againstRevision }),
      items,
    });
  }
  return {
    info,
    generatedAt: new Date().toISOString(),
    includeExternals,
    hasRemoteChanges: groups.some((group) => group.items.some((item) => item.outOfDate)),
    groups,
  };
}

export function parseExternalPathsXml(
  xml: string,
  info: WorkingCopyInfo,
  maxPaths = MAX_STATUS_RESULT_ITEMS,
): string[] {
  assertStatusXmlWithinLimits(xml, "SVN external status XML");
  const document = parser.parse(xml) as Record<string, any>;
  const externalPaths = new Set<string>();
  for (const target of asArray(document.status?.target)) {
    for (const entry of asArray(target?.entry)) {
      if (String(entry?.["wc-status"]?.item ?? "none") !== "external") continue;
      const rawPath = textValue(entry?.path);
      if (!rawPath) continue;
      externalPaths.add(resolveStatusPath(rawPath, info));
      assertStatusResultWithinLimits(externalPaths.size, "SVN external status result", maxPaths);
    }
  }
  return [...externalPaths].sort(compareText);
}

/**
 * Every property on one exact target, from `svn proplist --xml --verbose`.
 *
 * A property whose XML value is the base64 form is deliberately treated as
 * unrepresentable: recovery captures text property values, and a binary property
 * is reported as missing rather than silently round-tripped through a lossy
 * conversion. The `encoding` attribute is how Subversion marks those values.
 */
export function parsePropertyMapXml(xml: string): Record<string, string> {
  const document = parser.parse(xml) as Record<string, any>;
  const properties: Record<string, string> = {};
  for (const target of asArray(document.properties?.target)) {
    for (const property of asArray(target?.property)) {
      const name = String(property?.name ?? "");
      if (!name || property?.encoding !== undefined) continue;
      properties[name] = textValue(property);
    }
  }
  return properties;
}

/**
 * One property as `svn propget --xml` reports it, including whether SVN stores
 * it as non-textual bytes (`encoding="base64"`), which a text restore must not
 * write back.
 */
export function parsePropertyNodeXml(
  xml: string,
  propertyName: string,
): { value: string; binary: boolean } | undefined {
  const document = parser.parse(xml) as Record<string, any>;
  for (const target of asArray(document.properties?.target)) {
    for (const property of asArray(target?.property)) {
      if (String(property?.name ?? "") !== propertyName) continue;
      return { value: textValue(property), binary: property?.encoding !== undefined };
    }
  }
  return undefined;
}

export function parsePropertyValuesXml(xml: string, propertyName: string): string[] {  const document = parser.parse(xml) as Record<string, any>;
  return asArray(document.properties?.target)
    .flatMap((target) => [
      ...asArray(target?.property),
      ...asArray(target?.inherited_property),
    ])
    .filter((property) => String(property?.name ?? "") === propertyName)
    .map((property) => textValue(property));
}

function resolvedLogParseLimits(overrides: Partial<LogParseLimits>): LogParseLimits {
  const limits = {
    ...DEFAULT_LOG_PARSE_LIMITS,
    ...overrides,
  };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative safe integer.`);
    }
  }
  return limits;
}

function assertLogMessageWithinLimits(message: string, limits: LogParseLimits): void {
  if (Buffer.byteLength(message, "utf8") > limits.maxMessageUtf8Bytes) {
    throw logSafetyLimitError(
      "SVN log message UTF-8 size",
      `${limits.maxMessageUtf8Bytes} bytes`,
    );
  }
  let characterCount = 0;
  for (const _character of message) {
    characterCount += 1;
    if (characterCount > limits.maxMessageCharacters) {
      throw logSafetyLimitError(
        "SVN log message character count",
        `${limits.maxMessageCharacters} Unicode characters`,
      );
    }
  }
}

export function parseLogXml(
  xml: string,
  limitOverrides: Partial<LogParseLimits> = {},
): LogEntry[] {
  const limits = resolvedLogParseLimits(limitOverrides);
  if (Buffer.byteLength(xml, "utf8") > limits.maxXmlBytes) {
    throw logSafetyLimitError("SVN log XML", `${limits.maxXmlBytes} UTF-8 bytes`);
  }
  const document = parser.parse(xml) as Record<string, any>;
  const entries = asArray(document.log?.logentry);
  if (entries.length > limits.maxEntries) {
    throw logSafetyLimitError("SVN log entry count", `${limits.maxEntries} entries`);
  }
  let changedPathCount = 0;
  const messages: string[] = [];
  for (const entry of entries) {
    const rawMessage = textValue(entry.msg);
    assertLogMessageWithinLimits(rawMessage, limits);
    const message = recoverLegacyChineseLogMessage(rawMessage);
    assertLogMessageWithinLimits(message, limits);
    messages.push(message);
    changedPathCount += asArray(entry.paths?.path).length;
    if (changedPathCount > limits.maxChangedPaths) {
      throw logSafetyLimitError(
        "SVN log changed-path count",
        `${limits.maxChangedPaths} paths`,
      );
    }
  }
  return entries.map((entry, index): LogEntry => {
    const changedPaths = asArray(entry.paths?.path).map((changed): ChangedPath => ({
      path: textValue(changed),
      action: String(changed.action ?? "?"),
      kind: String(changed.kind ?? "unknown"),
      textModified: String(changed["text-mods"] ?? "false") === "true",
      propertiesModified: String(changed["prop-mods"] ?? "false") === "true",
    }));
    return {
      revision: numericValue(entry.revision),
      author: textValue(entry.author),
      date: textValue(entry.date),
      message: messages[index]!,
      changedPaths,
    };
  });
}
