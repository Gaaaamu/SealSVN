import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import iconv from "iconv-lite";
import { XMLParser } from "fast-xml-parser";
import {
  decodeTextBytes,
  detectTextEol,
  hasBinaryControlCharacters,
  hasUnpairedSurrogate,
  type TextDecodeIssue,
  type TextEncoding,
} from "./content-inspection.js";
import { nativeTextEncoding } from "./windows-encoding.js";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseAttributeValue: false,
  trimValues: false,
});

export const DEFAULT_CONFLICT_TEXT_LIMIT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CONFLICT_DOCUMENT_LIMIT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_CONFLICT_ARTIFACT_LIMIT = 8;

export type ConflictAspect = "text" | "property" | "tree";
export type ConflictClassification = ConflictAspect | "combined";
export type ConflictArtifactRole = "working" | "base" | "mine" | "incoming" | "property-reject";
export type ConflictTextEncoding = TextEncoding;
export type ConflictEol = "none" | "lf" | "crlf" | "mixed";
export type ConflictMarkerChoice = "mine" | "incoming" | "both";

export interface ConflictVersion {
  side: string;
  kind: string;
  repositoryUrl: string;
  pathInRepository: string;
  revision?: number;
}

export interface TextConflictMetadata {
  operation: string;
  versions: ConflictVersion[];
  previousBasePath?: string;
  previousWorkingPath?: string;
  currentBasePath?: string;
}

export interface PropertyConflictMetadata {
  operation: string;
  versions: ConflictVersion[];
  rejectPath?: string;
}

export interface TreeConflictMetadata {
  operation: string;
  action: string;
  reason: string;
  kind: string;
  victim: string;
  versions: ConflictVersion[];
}

export interface ParsedConflictMetadata {
  victimPath: string;
  entryPath: string;
  nodeKind: string;
  workingCopyRoot?: string;
  aspects: ConflictAspect[];
  classification: ConflictClassification;
  textConflicts: TextConflictMetadata[];
  propertyConflicts: PropertyConflictMetadata[];
  treeConflicts: TreeConflictMetadata[];
}

export interface ConflictArtifactReference {
  role: ConflictArtifactRole;
  path: string;
}

export type ConflictBufferInspection =
  | {
      kind: "text";
      byteLength: number;
      encoding: ConflictTextEncoding;
      eol: ConflictEol;
      text: string;
      reason?: string;
    }
  | {
      kind: "binary";
      byteLength: number;
      reason: string;
    }
  | {
      kind: "too-large";
      byteLength: number;
      reason: string;
    };

export interface ConflictReadOptions {
  maxTextBytes?: number;
  maxDocumentTextBytes?: number;
  maxArtifacts?: number;
  nativeEncoding?: string;
}

export interface ConflictArtifactSnapshot {
  role: ConflictArtifactRole;
  path: string;
  relativePath: string;
  state: "text" | "binary" | "too-large" | "missing";
  byteLength: number;
  sha256?: string;
  encoding?: ConflictTextEncoding;
  eol?: ConflictEol;
  text?: string;
  reason?: string;
}

export interface ConflictDocumentSnapshot {
  metadata: ParsedConflictMetadata;
  artifacts: ConflictArtifactSnapshot[];
  stateToken: string;
}

export interface ConflictMarkerHunk {
  start: number;
  end: number;
  mine: string;
  base?: string;
  incoming: string;
  labels: {
    mine: string;
    base?: string;
    incoming: string;
  };
}

interface XmlRecord {
  [key: string]: any;
}

interface ScannedLine {
  start: number;
  contentEnd: number;
  end: number;
  content: string;
}

export class ConflictArtifactSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictArtifactSecurityError";
  }
}

export class ConflictMarkerParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictMarkerParseError";
  }
}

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

function optionalPath(value: unknown, victimPath: string): string | undefined {
  const rawPath = textValue(value).trim();
  if (!rawPath) return undefined;
  return path.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(path.dirname(victimPath), rawPath));
}

function optionalRevision(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const revision = Number(value);
  return Number.isFinite(revision) ? revision : undefined;
}

function parseVersions(value: unknown): ConflictVersion[] {
  return asArray(value as XmlRecord | XmlRecord[] | undefined).map((version) => {
    const revision = optionalRevision(version?.revision);
    return {
      side: String(version?.side ?? ""),
      kind: String(version?.kind ?? "unknown"),
      repositoryUrl: String(version?.["repos-url"] ?? ""),
      pathInRepository: String(version?.["path-in-repos"] ?? ""),
      ...(revision === undefined ? {} : { revision }),
    };
  });
}

function sameNativePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US")
    : normalizedLeft === normalizedRight;
}

function selectEntry(entries: XmlRecord[], victimPath: string): XmlRecord | undefined {
  if (entries.length <= 1) return entries[0];
  const requested = path.resolve(victimPath);
  return entries.find((entry) => {
    const rawEntryPath = textValue(entry?.path);
    if (!rawEntryPath) return false;
    if (path.isAbsolute(rawEntryPath) && sameNativePath(rawEntryPath, requested)) return true;
    const wcRoot = textValue(entry?.["wc-info"]?.["wcroot-abspath"]);
    if (wcRoot && sameNativePath(path.resolve(wcRoot, rawEntryPath), requested)) return true;
    return rawEntryPath.replaceAll("\\", "/") === path.basename(requested).replaceAll("\\", "/");
  });
}

function uniqueByJson<T>(values: T[]): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Parses conflict metadata emitted by `svn info --xml --depth empty`.
 * Artifact filenames are accepted only from the XML; this function never
 * derives `.mine`, `.rN`, or `.prej` names from the victim filename.
 */
export function parseConflictInfoXml(xml: string, victimPath: string): ParsedConflictMetadata {
  const document = xmlParser.parse(xml) as XmlRecord;
  const entries = asArray(document.info?.entry as XmlRecord | XmlRecord[] | undefined);
  const entry = selectEntry(entries, victimPath);
  if (!entry) throw new Error("svn info did not return the requested conflict entry.");

  const resolvedVictim = path.resolve(victimPath);
  const conflictNodes = asArray(entry.conflict as XmlRecord | XmlRecord[] | undefined);
  const textConflicts = uniqueByJson(
    conflictNodes
      .filter((conflict) => String(conflict?.type ?? "") === "text" || conflict?.["prev-base-file"] !== undefined)
      .map((conflict): TextConflictMetadata => {
        const previousBasePath = optionalPath(conflict?.["prev-base-file"], resolvedVictim);
        const previousWorkingPath = optionalPath(conflict?.["prev-wc-file"], resolvedVictim);
        const currentBasePath = optionalPath(conflict?.["cur-base-file"], resolvedVictim);
        return {
          operation: String(conflict?.operation ?? "unknown"),
          versions: parseVersions(conflict?.version),
          ...(previousBasePath ? { previousBasePath } : {}),
          ...(previousWorkingPath ? { previousWorkingPath } : {}),
          ...(currentBasePath ? { currentBasePath } : {}),
        };
      }),
  );
  const propertyConflicts = uniqueByJson(
    conflictNodes
      .filter((conflict) => String(conflict?.type ?? "") === "property" || conflict?.["prop-file"] !== undefined)
      .map((conflict): PropertyConflictMetadata => {
        const rejectPath = optionalPath(conflict?.["prop-file"], resolvedVictim);
        return {
          operation: String(conflict?.operation ?? "unknown"),
          versions: parseVersions(conflict?.version),
          ...(rejectPath ? { rejectPath } : {}),
        };
      }),
  );
  const treeConflicts = uniqueByJson(
    asArray(entry["tree-conflict"] as XmlRecord | XmlRecord[] | undefined)
      .map((conflict): TreeConflictMetadata => ({
        operation: String(conflict?.operation ?? "unknown"),
        action: String(conflict?.action ?? "unknown"),
        reason: String(conflict?.reason ?? "unknown"),
        kind: String(conflict?.kind ?? "unknown"),
        victim: String(conflict?.victim ?? textValue(entry.path)),
        versions: parseVersions(conflict?.version),
      })),
  );

  const aspects: ConflictAspect[] = [];
  if (textConflicts.length) aspects.push("text");
  if (propertyConflicts.length) aspects.push("property");
  if (treeConflicts.length) aspects.push("tree");
  if (!aspects.length) throw new Error("svn info did not return conflict metadata for the requested path.");
  const classification: ConflictClassification = aspects.length === 1 ? aspects[0]! : "combined";
  const workingCopyRoot = textValue(entry?.["wc-info"]?.["wcroot-abspath"]).trim();

  return {
    victimPath: resolvedVictim,
    entryPath: textValue(entry.path),
    nodeKind: String(entry.kind ?? "unknown"),
    ...(workingCopyRoot ? { workingCopyRoot: path.resolve(workingCopyRoot) } : {}),
    aspects,
    classification,
    textConflicts,
    propertyConflicts,
    treeConflicts,
  };
}

export function collectConflictArtifactReferences(metadata: ParsedConflictMetadata): ConflictArtifactReference[] {
  const references: ConflictArtifactReference[] = metadata.nodeKind === "dir"
    ? []
    : [{ role: "working", path: metadata.victimPath }];
  for (const conflict of metadata.textConflicts) {
    if (conflict.previousBasePath) references.push({ role: "base", path: conflict.previousBasePath });
    if (conflict.previousWorkingPath) references.push({ role: "mine", path: conflict.previousWorkingPath });
    if (conflict.currentBasePath) references.push({ role: "incoming", path: conflict.currentBasePath });
  }
  for (const conflict of metadata.propertyConflicts) {
    if (conflict.rejectPath) references.push({ role: "property-reject", path: conflict.rejectPath });
  }

  const seen = new Set<string>();
  return references.filter((reference) => {
    const normalizedPath = path.resolve(reference.path);
    const pathKey = process.platform === "win32" ? normalizedPath.toLocaleLowerCase("en-US") : normalizedPath;
    const key = `${reference.role}\0${pathKey}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function textInspection(
  bytes: Buffer,
  text: string,
  encoding: ConflictTextEncoding,
): ConflictBufferInspection {
  if (hasBinaryControlCharacters(text, { rejectAnyNul: true })) {
    return { kind: "binary", byteLength: bytes.length, reason: "The file contains binary control characters." };
  }
  const detectedEol = detectTextEol(text);
  const eol: ConflictEol = detectedEol === "cr" ? "mixed" : detectedEol;
  if (eol === "mixed") {
    return {
      kind: "text",
      byteLength: bytes.length,
      encoding,
      eol,
      text,
      reason: detectedEol === "cr"
        ? "CR-only line endings cannot be edited safely in the built-in browser editor; use an external merge editor."
        : "Mixed line endings cannot be edited safely in the built-in browser editor; use an external merge editor.",
    };
  }
  return { kind: "text", byteLength: bytes.length, encoding, eol, text };
}

function conflictTextLimit(options: ConflictReadOptions): number {
  const maxTextBytes = options.maxTextBytes ?? DEFAULT_CONFLICT_TEXT_LIMIT_BYTES;
  if (!Number.isSafeInteger(maxTextBytes) || maxTextBytes < 1) throw new Error("maxTextBytes must be a positive integer.");
  return maxTextBytes;
}

export function inspectConflictBuffer(
  value: Buffer,
  options: ConflictReadOptions = {},
): ConflictBufferInspection {
  const maxTextBytes = conflictTextLimit(options);
  if (value.length > maxTextBytes) {
    return { kind: "too-large", byteLength: value.length, reason: `The file exceeds the ${maxTextBytes}-byte editor limit.` };
  }
  const decoded = decodeTextBytes(value, {
    nativeEncoding: options.nativeEncoding ?? nativeTextEncoding(),
  });
  if (decoded.kind === "decoded") {
    return textInspection(value, decoded.text, decoded.encoding);
  }

  const reasons: Record<TextDecodeIssue, string> = {
    "known-binary-signature": "The file appears to contain binary data.",
    "utf32-bom": "UTF-32 conflict files are not supported.",
    "invalid-utf8-bom": "The UTF-8 BOM is followed by invalid UTF-8 data.",
    "incomplete-utf16le": "The UTF-16LE conflict file has an incomplete code unit.",
    "lossy-utf16le": "The UTF-16LE conflict file cannot be decoded losslessly.",
    "incomplete-utf16be": "The UTF-16BE conflict file has an incomplete code unit.",
    "lossy-utf16be": "The UTF-16BE conflict file cannot be decoded losslessly.",
    "nul-byte": "The file appears to contain binary data.",
    "unsupported-text-encoding": "The file is neither valid UTF-8 nor lossless native text.",
  };
  return { kind: "binary", byteLength: value.length, reason: reasons[decoded.issue] };
}

export function encodeConflictText(value: string, encoding: ConflictTextEncoding, nativeEncoding?: string): Buffer {
  if (hasUnpairedSurrogate(value)) {
    throw new Error("The edited text cannot be represented losslessly because it contains an unpaired Unicode surrogate.");
  }
  const requireRoundTrip = (encoded: Buffer, selectedEncoding: string, offset = 0): Buffer => {
    const body = offset ? encoded.subarray(offset) : encoded;
    let decoded: string;
    if (selectedEncoding === "utf8") {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(body);
    } else {
      decoded = iconv.decode(body, selectedEncoding);
    }
    if (decoded !== value) {
      encoded.fill(0);
      throw new Error(`The edited text cannot be represented losslessly as ${selectedEncoding}.`);
    }
    return encoded;
  };
  switch (encoding) {
    case "utf8":
      return requireRoundTrip(Buffer.from(value, "utf8"), "utf8");
    case "utf8-bom":
      return requireRoundTrip(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(value, "utf8")]),
        "utf8",
        3,
      );
    case "utf16le":
      return requireRoundTrip(
        Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(value, "utf16le")]),
        "utf16le",
        2,
      );
    case "utf16be":
      return requireRoundTrip(
        Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode(value, "utf16-be")]),
        "utf16-be",
        2,
      );
    case "native": {
      const selectedEncoding = nativeEncoding ?? nativeTextEncoding();
      if (!iconv.encodingExists(selectedEncoding)) throw new Error(`Unsupported native encoding: ${selectedEncoding}`);
      const encoded = iconv.encode(value, selectedEncoding);
      if (iconv.decode(encoded, selectedEncoding) !== value) {
        encoded.fill(0);
        throw new Error(`The edited text cannot be represented losslessly as ${selectedEncoding}.`);
      }
      return encoded;
    }
  }
}

/** Preserve a uniform working-file EOL when textarea input normalizes line breaks. */
export function normalizeConflictResultEol(value: string, eol: ConflictEol): string {
  if (eol === "crlf") return value.replace(/\r\n|\r|\n/gu, "\n").replaceAll("\n", "\r\n");
  if (eol === "lf") return value.replace(/\r\n|\r/gu, "\n");
  if (eol === "mixed") {
    throw new Error("Mixed or CR-only line endings require an external merge editor to avoid silent normalization.");
  }
  return value;
}

function isPathWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function displayRelativePath(root: string, candidate: string): string {
  const relative = path.relative(root, candidate);
  return relative ? relative.replaceAll(path.sep, "/") : ".";
}

async function assertNoLinkedAncestors(root: string, candidate: string): Promise<void> {
  let current = path.dirname(candidate);
  while (!sameNativePath(current, root)) {
    if (!isPathWithin(root, current)) {
      throw new ConflictArtifactSecurityError(`Conflict artifact escapes the working-copy root: ${candidate}`);
    }
    const details = await lstat(current);
    if (details.isSymbolicLink()) {
      throw new ConflictArtifactSecurityError(`Conflict artifact uses a symbolic-link or reparse-point ancestor: ${candidate}`);
    }
    const parent = path.dirname(current);
    if (sameNativePath(parent, current)) break;
    current = parent;
  }
}

interface LoadedArtifactBase {
  path: string;
  relativePath: string;
  state: "text" | "binary" | "too-large" | "missing";
  byteLength: number;
  sha256?: string;
  encoding?: ConflictTextEncoding;
  eol?: ConflictEol;
  text?: string;
  reason?: string;
}

async function readSafeArtifact(
  artifactPath: string,
  workingCopyRoot: string,
  realWorkingCopyRoot: string,
  options: ConflictReadOptions,
  maxReadableBytes: number,
): Promise<LoadedArtifactBase> {
  const candidate = path.resolve(artifactPath);
  if (!isPathWithin(workingCopyRoot, candidate)) {
    throw new ConflictArtifactSecurityError(`Conflict artifact is outside the working-copy root: ${candidate}`);
  }

  await assertNoLinkedAncestors(workingCopyRoot, candidate);
  let before;
  try {
    before = await lstat(candidate, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        path: candidate,
        relativePath: displayRelativePath(workingCopyRoot, candidate),
        state: "missing",
        byteLength: 0,
        reason: "The SVN conflict artifact no longer exists.",
      };
    }
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new ConflictArtifactSecurityError(`Conflict artifact is not a regular non-link file: ${candidate}`);
  }
  const realCandidate = await realpath(candidate);
  if (!isPathWithin(realWorkingCopyRoot, realCandidate)) {
    throw new ConflictArtifactSecurityError(`Conflict artifact resolves outside the working-copy root: ${candidate}`);
  }

  const maxTextBytes = conflictTextLimit(options);
  let bytes: Buffer | undefined;
  let sha256: string | undefined;
  const readableLimit = Math.min(maxTextBytes, Math.max(0, maxReadableBytes));
  if (before.size <= BigInt(readableLimit)) {
    bytes = await readFile(candidate);
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  const after = await lstat(candidate, { bigint: true });
  if (
    after.isSymbolicLink() || !after.isFile() ||
    before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
  ) {
    throw new Error(`Conflict artifact changed while it was being read: ${candidate}`);
  }

  const base = {
    path: candidate,
    relativePath: displayRelativePath(workingCopyRoot, candidate),
    byteLength: Number(before.size),
    ...(sha256 ? { sha256 } : {}),
  };
  if (!bytes) {
    return {
      ...base,
      state: "too-large",
      reason: before.size > BigInt(maxTextBytes)
        ? `The file exceeds the ${maxTextBytes}-byte editor limit.`
        : "The conflict document exceeds its aggregate text safety limit.",
    };
  }
  const inspection = inspectConflictBuffer(bytes, options);
  if (inspection.kind === "text") {
    return {
      ...base,
      state: "text",
      encoding: inspection.encoding,
      eol: inspection.eol,
      text: inspection.text,
      ...(inspection.reason ? { reason: inspection.reason } : {}),
    };
  }
  return { ...base, state: inspection.kind, reason: inspection.reason };
}

function metadataTokenValue(metadata: ParsedConflictMetadata): object {
  return {
    victimPath: path.resolve(metadata.victimPath),
    entryPath: metadata.entryPath,
    nodeKind: metadata.nodeKind,
    workingCopyRoot: metadata.workingCopyRoot ?? "",
    aspects: metadata.aspects,
    classification: metadata.classification,
    textConflicts: metadata.textConflicts,
    propertyConflicts: metadata.propertyConflicts,
    treeConflicts: metadata.treeConflicts,
  };
}

/** Creates an optimistic-concurrency token bound to metadata and every artifact byte hash. */
function createConflictStateToken(
  metadata: ParsedConflictMetadata,
  artifacts: readonly ConflictArtifactSnapshot[],
): string {
  const artifactValues = artifacts
    .map((artifact) => ({
      role: artifact.role,
      path: path.resolve(artifact.path),
      state: artifact.state,
      byteLength: artifact.byteLength,
      sha256: artifact.sha256 ?? "missing",
    }))
    .sort((left, right) => `${left.role}\0${left.path}`.localeCompare(`${right.role}\0${right.path}`));
  return createHash("sha256")
    .update("svn-tree-workbench-conflict-state-v1\0", "utf8")
    .update(JSON.stringify(metadataTokenValue(metadata)), "utf8")
    .update("\0", "utf8")
    .update(JSON.stringify(artifactValues), "utf8")
    .digest("hex");
}

async function loadConflictDocument(
  metadata: ParsedConflictMetadata,
  workingCopyRoot: string,
  options: ConflictReadOptions = {},
): Promise<ConflictDocumentSnapshot> {
  const root = path.resolve(workingCopyRoot);
  const rootDetails = await stat(root);
  if (!rootDetails.isDirectory()) throw new ConflictArtifactSecurityError("The working-copy root is not a directory.");
  const realRoot = await realpath(root);
  if (!isPathWithin(root, path.resolve(metadata.victimPath))) {
    throw new ConflictArtifactSecurityError("The conflicted victim is outside the working-copy root.");
  }
  if (metadata.workingCopyRoot) {
    const metadataRealRoot = await realpath(metadata.workingCopyRoot);
    if (!sameNativePath(metadataRealRoot, realRoot)) {
      throw new ConflictArtifactSecurityError("The supplied working-copy root does not match svn info metadata.");
    }
  }
  conflictTextLimit(options);
  const references = collectConflictArtifactReferences(metadata);
  const maxArtifacts = options.maxArtifacts ?? DEFAULT_CONFLICT_ARTIFACT_LIMIT;
  if (!Number.isSafeInteger(maxArtifacts) || maxArtifacts < 1) throw new Error("maxArtifacts must be a positive integer.");
  if (references.length > maxArtifacts) {
    throw new Error(`SVN reported more than ${maxArtifacts} conflict artifacts for one path.`);
  }
  const maxDocumentTextBytes = options.maxDocumentTextBytes ?? DEFAULT_CONFLICT_DOCUMENT_LIMIT_BYTES;
  if (!Number.isSafeInteger(maxDocumentTextBytes) || maxDocumentTextBytes < 1) {
    throw new Error("maxDocumentTextBytes must be a positive integer.");
  }
  let remainingDocumentBytes = maxDocumentTextBytes;
  const loadedByPath = new Map<string, LoadedArtifactBase>();
  const artifacts: ConflictArtifactSnapshot[] = [];

  for (const reference of references) {
    const normalizedPath = path.resolve(reference.path);
    const cacheKey = process.platform === "win32" ? normalizedPath.toLocaleLowerCase("en-US") : normalizedPath;
    let loaded = loadedByPath.get(cacheKey);
    if (!loaded) {
      loaded = await readSafeArtifact(normalizedPath, root, realRoot, options, remainingDocumentBytes);
      loadedByPath.set(cacheKey, loaded);
      if (loaded.state === "text") remainingDocumentBytes -= loaded.byteLength;
    }
    artifacts.push({ role: reference.role, ...loaded });
  }
  return { metadata, artifacts, stateToken: createConflictStateToken(metadata, artifacts) };
}

export async function loadConflictDocumentFromInfoXml(
  xml: string,
  victimPath: string,
  workingCopyRoot: string,
  options: ConflictReadOptions = {},
): Promise<ConflictDocumentSnapshot> {
  return loadConflictDocument(parseConflictInfoXml(xml, victimPath), workingCopyRoot, options);
}

function scanLines(value: string): ScannedLine[] {
  const lines: ScannedLine[] = [];
  let offset = 0;
  while (offset < value.length) {
    let contentEnd = offset;
    while (contentEnd < value.length && value[contentEnd] !== "\r" && value[contentEnd] !== "\n") contentEnd += 1;
    let end = contentEnd;
    if (value[end] === "\r" && value[end + 1] === "\n") end += 2;
    else if (value[end] === "\r" || value[end] === "\n") end += 1;
    lines.push({ start: offset, contentEnd, end, content: value.slice(offset, contentEnd) });
    offset = end;
  }
  return lines;
}

function markerLabel(line: ScannedLine, marker: "<<<<<<<" | "|||||||" | "=======" | ">>>>>>>"): string | undefined {
  const expression = marker === "<<<<<<<"
    ? /^<{7}(?!<)(?:[ \t]+(.*))?$/
    : marker === "|||||||"
      ? /^\|{7}(?!\|)(?:[ \t]+(.*))?$/
      : marker === "======="
        ? /^={7}(?!=)(?:[ \t]+(.*))?$/
        : /^>{7}(?!>)(?:[ \t]+(.*))?$/;
  const match = expression.exec(line.content);
  return match ? (match[1] ?? "") : undefined;
}

function findMarker(
  lines: ScannedLine[],
  startIndex: number,
  markers: readonly ("<<<<<<<" | "|||||||" | "=======" | ">>>>>>>")[],
): { index: number; marker: "<<<<<<<" | "|||||||" | "=======" | ">>>>>>>"; label: string } | undefined {
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index]!;
    for (const marker of markers) {
      const label = markerLabel(line, marker);
      if (label !== undefined) return { index, marker, label };
    }
  }
  return undefined;
}

/** Parses standard Subversion conflict-marker hunks without interpreting artifact labels. */
export function parseConflictMarkerHunks(value: string): ConflictMarkerHunk[] {
  const lines = scanLines(value);
  const everyMarker = ["<<<<<<<", "|||||||", "=======", ">>>>>>>"] as const;
  const hunks: ConflictMarkerHunk[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const start = findMarker(lines, cursor, ["<<<<<<<"]);
    if (!start) break;
    const startLine = lines[start.index]!;
    const middle = findMarker(lines, start.index + 1, everyMarker);
    if (!middle || middle.marker === "<<<<<<<" || middle.marker === ">>>>>>>") {
      throw new ConflictMarkerParseError(`Malformed conflict marker at character ${startLine.start}: missing separator.`);
    }

    let base: string | undefined;
    let baseLabel: string | undefined;
    let separator = middle;
    if (middle.marker === "|||||||") {
      const separatorResult = findMarker(lines, middle.index + 1, everyMarker);
      if (!separatorResult || separatorResult.marker !== "=======") {
        throw new ConflictMarkerParseError(`Malformed conflict marker at character ${startLine.start}: missing incoming separator.`);
      }
      separator = separatorResult;
      base = value.slice(lines[middle.index]!.end, lines[separator.index]!.start);
      baseLabel = middle.label;
    }
    const closing = findMarker(lines, separator.index + 1, everyMarker);
    if (!closing || closing.marker !== ">>>>>>>") {
      throw new ConflictMarkerParseError(`Malformed conflict marker at character ${startLine.start}: missing closing marker.`);
    }
    const middleLine = lines[middle.index]!;
    const separatorLine = lines[separator.index]!;
    const closingLine = lines[closing.index]!;
    const mineEnd = middle.marker === "|||||||" ? middleLine.start : separatorLine.start;
    const hunk: ConflictMarkerHunk = {
      start: startLine.start,
      end: closingLine.end,
      mine: value.slice(startLine.end, mineEnd),
      ...(base === undefined ? {} : { base }),
      incoming: value.slice(separatorLine.end, closingLine.start),
      labels: {
        mine: start.label,
        ...(baseLabel === undefined ? {} : { base: baseLabel }),
        incoming: closing.label,
      },
    };
    hunks.push(hunk);
    cursor = closing.index + 1;
  }
  return hunks;
}

export function applyConflictMarkerResolution(
  value: string,
  hunks: readonly ConflictMarkerHunk[],
  choice: ConflictMarkerChoice,
): string {
  let resolved = value;
  let previousStart = value.length;
  for (const hunk of [...hunks].sort((left, right) => right.start - left.start)) {
    if (hunk.start < 0 || hunk.end < hunk.start || hunk.end > value.length || hunk.end > previousStart) {
      throw new Error("Conflict marker hunks overlap or fall outside the source text.");
    }
    const replacement = choice === "mine" ? hunk.mine : choice === "incoming" ? hunk.incoming : hunk.mine + hunk.incoming;
    resolved = resolved.slice(0, hunk.start) + replacement + resolved.slice(hunk.end);
    previousStart = hunk.start;
  }
  return resolved;
}

export function resolveConflictMarkers(value: string, choice: ConflictMarkerChoice): string {
  return applyConflictMarkerResolution(value, parseConflictMarkerHunks(value), choice);
}
