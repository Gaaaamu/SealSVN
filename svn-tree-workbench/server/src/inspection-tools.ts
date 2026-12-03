import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import {
  decodeTextBytes,
  detectTextEol,
  hasBinaryControlCharacters,
  hasUnpairedSurrogate,
  type TextDecodeIssue,
  type TextEncoding,
  type TextEol,
} from "./content-inspection.js";
import type { SvnCredentials } from "./credentials.js";
import { canonicalizePath, isNativePathInside, toSvnPathArgument } from "./path-security.js";
import { SvnCommandError, SvnRunner, type RunSvnOptions, type SvnRunResult } from "./svn-runner.js";
import { nativeTextEncoding } from "./windows-encoding.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BLAME_TEXT_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_BLAME_XML_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_BLAME_LINES = 100_000;
const DEFAULT_MAX_PROPERTY_XML_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PROPERTY_VALUE_BYTES = 1024 * 1024;
const DEFAULT_MAX_PATCH_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_PATCH_OUTPUT_BYTES = 2 * 1024 * 1024;
const STDERR_HEADROOM_BYTES = 64 * 1024;
const MAX_PATCH_TARGETS = 256;
const MAX_EXPORT_TARGETS = 256;
const MAX_EXPORT_ARGUMENT_CHARACTERS = 16_000;

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseAttributeValue: false,
  trimValues: false,
});

export type InspectionRevision = "BASE" | "HEAD" | number;
export type BlameTextEncoding = TextEncoding;

export interface InspectionExecution {
  cwd?: string;
  signal?: AbortSignal;
  credentials?: SvnCredentials;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface InspectionSvnRunner {
  readonly executable: string;
  run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult>;
}

export interface BlameRequest {
  startRevision?: InspectionRevision;
  endRevision?: InspectionRevision;
}

export interface BlameMetadataEntry {
  lineNumber: number;
  revision?: number;
  author?: string;
  date?: string;
}

export interface BlameLine extends BlameMetadataEntry {
  text: string;
}

export interface BlameResult {
  target: string;
  startRevision: InspectionRevision;
  endRevision: InspectionRevision;
  encoding: BlameTextEncoding;
  byteLength: number;
  sha256: string;
  eol: TextEol;
  endsWithNewline: boolean;
  lines: BlameLine[];
}

export interface SvnPropertyValue {
  name: string;
  encoding: "utf8" | "base64";
  value: string;
  byteLength: number;
  empty: boolean;
}

export interface SvnPropertyTarget {
  target: string;
  properties: SvnPropertyValue[];
}

export interface PatchPath {
  source: string;
  path: string;
  absolutePath?: string;
}

export interface ParsedPatch {
  byteLength: number;
  sha256: string;
  strip: number;
  paths: PatchPath[];
}

export interface PatchExportResult {
  patch: string;
  patchBase64: string;
  byteLength: number;
  sha256: string;
  targets: string[];
}

export interface PatchApplyRequest {
  patch: string | Buffer;
  workingCopyRoot: string;
  strip?: number;
  dryRun?: boolean;
}

export interface PatchApplyResult extends ParsedPatch {
  dryRun: boolean;
  output: string;
  conflicted: boolean;
  failed: boolean;
  issues: string[];
}

export interface InspectionToolsOptions {
  timeoutMs?: number;
  maxBlameTextBytes?: number;
  maxBlameXmlBytes?: number;
  maxBlameLines?: number;
  maxPropertyXmlBytes?: number;
  maxPropertyValueBytes?: number;
  maxPatchBytes?: number;
  maxPatchOutputBytes?: number;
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

function validateXml(xml: string, label: string, maxBytes: number): void {
  if (Buffer.byteLength(xml, "utf8") > maxBytes) throw new Error(`${label} exceeded the safety limit.`);
  const validation = XMLValidator.validate(xml);
  if (validation !== true) throw new Error(`${label} is malformed.`);
}

function parseRevision(value: InspectionRevision | undefined, fallback: InspectionRevision): InspectionRevision {
  if (value === undefined) return fallback;
  if (value === "BASE" || value === "HEAD") return value;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("SVN revision must be BASE, HEAD, or a non-negative integer.");
  }
  return value;
}

function validateTarget(targetInput: string): string {
  const target = targetInput.trim();
  if (!target || /[\0\r\n]/u.test(target)) throw new Error("SVN target is invalid.");
  return target;
}

function validatePropertyName(nameInput: string): string {
  const name = nameInput.trim();
  if (!name || name.length > 1024 || /[\0\r\n]/u.test(name)) throw new Error("SVN property name is invalid.");
  return name;
}

function runOptions(
  execution: InspectionExecution,
  timeoutMs: number,
  maxOutputBytes: number,
  outputEncoding?: "utf8" | "native" | "buffer",
  streamOutput = false,
): RunSvnOptions {
  return {
    timeoutMs,
    maxOutputBytes,
    ...(outputEncoding ? { outputEncoding } : {}),
    ...(execution.cwd ? { cwd: execution.cwd } : {}),
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
    ...(streamOutput && execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(streamOutput && execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
  };
}

function safeLimit(value: number | undefined, fallback: number, minimum = 1): number {
  return Math.max(minimum, value ?? fallback);
}

export function parseBlameXml(xml: string, maxLines = DEFAULT_MAX_BLAME_LINES, maxBytes = DEFAULT_MAX_BLAME_XML_BYTES): BlameMetadataEntry[] {
  validateXml(xml, "svn blame XML", maxBytes);
  const document = xmlParser.parse(xml) as Record<string, any>;
  const targets = asArray(document.blame?.target);
  if (targets.length !== 1) throw new Error("svn blame must return exactly one target.");
  const entries = asArray(targets[0]?.entry);
  if (entries.length > maxLines) throw new Error("svn blame line count exceeded the safety limit.");
  const parsed = entries.map((entry, index): BlameMetadataEntry => {
    const lineNumber = Number(entry?.["line-number"]);
    if (!Number.isSafeInteger(lineNumber) || lineNumber !== index + 1) {
      throw new Error("svn blame returned non-contiguous line numbers.");
    }
    const revisionValue = entry?.commit?.revision;
    const revision = Number(revisionValue);
    const hasRevision = revisionValue !== undefined && Number.isSafeInteger(revision) && revision >= 0;
    const author = textValue(entry?.commit?.author);
    const date = textValue(entry?.commit?.date);
    return {
      lineNumber,
      ...(hasRevision ? { revision } : {}),
      ...(author ? { author } : {}),
      ...(date ? { date } : {}),
    };
  });
  return parsed;
}

function decodedText(text: string, encoding: BlameTextEncoding): { text: string; encoding: BlameTextEncoding } {
  if (hasBinaryControlCharacters(text)) throw new Error("SVN blame does not support binary content.");
  return { text, encoding };
}

export function decodeBlameText(value: Buffer, maxBytes = DEFAULT_MAX_BLAME_TEXT_BYTES): { text: string; encoding: BlameTextEncoding } {
  if (value.length > maxBytes) throw new Error("SVN blame file content exceeded the safety limit.");
  const decoded = decodeTextBytes(value, { nativeEncoding: nativeTextEncoding() });
  if (decoded.kind === "decoded") return decodedText(decoded.text, decoded.encoding);

  const errors: Record<TextDecodeIssue, string> = {
    "known-binary-signature": "SVN blame does not support binary content.",
    "utf32-bom": "SVN blame does not support binary content.",
    "invalid-utf8-bom": "SVN blame file has invalid UTF-8 content.",
    "incomplete-utf16le": "SVN blame file has invalid UTF-16LE content.",
    "lossy-utf16le": "SVN blame file has invalid UTF-16LE content.",
    "incomplete-utf16be": "SVN blame file has invalid UTF-16BE content.",
    "lossy-utf16be": "SVN blame file has invalid UTF-16BE content.",
    "nul-byte": "SVN blame does not support binary content.",
    "unsupported-text-encoding": "SVN blame file text encoding is unsupported.",
  };
  throw new Error(errors[decoded.issue]);
}

function splitTextLines(text: string, maxLines: number): { lines: string[]; endsWithNewline: boolean } {
  if (!text) return { lines: [], endsWithNewline: false };
  const endsWithNewline = /(?:\r\n|\r|\n)$/u.test(text);
  let lineCount = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n") index += 1;
      lineCount += 1;
    } else if (text[index] === "\n") {
      lineCount += 1;
    }
    const logicalCount = lineCount - (endsWithNewline ? 1 : 0);
    if (logicalCount > maxLines) throw new Error("SVN blame line count exceeded the safety limit.");
  }
  const lines = text.split(/\r\n|\r|\n/u);
  if (endsWithNewline) lines.pop();
  return { lines, endsWithNewline };
}

export function mapBlameLines(
  metadata: readonly BlameMetadataEntry[],
  content: Buffer,
  options: { maxBytes?: number; maxLines?: number } = {},
): Pick<BlameResult, "encoding" | "byteLength" | "sha256" | "eol" | "endsWithNewline" | "lines"> {
  const maxBytes = safeLimit(options.maxBytes, DEFAULT_MAX_BLAME_TEXT_BYTES);
  const maxLines = safeLimit(options.maxLines, DEFAULT_MAX_BLAME_LINES);
  const decoded = decodeBlameText(content, maxBytes);
  const split = splitTextLines(decoded.text, maxLines);
  if (metadata.length !== split.lines.length) {
    throw new Error("svn blame metadata does not match the repository file content.");
  }
  return {
    encoding: decoded.encoding,
    byteLength: content.length,
    sha256: createHash("sha256").update(content).digest("hex"),
    eol: detectTextEol(decoded.text),
    endsWithNewline: split.endsWithNewline,
    lines: metadata.map((entry, index) => ({ ...entry, text: split.lines[index]! })),
  };
}

function decodeStrictBase64(valueInput: string): Buffer {
  const value = valueInput.replace(/[\t\r\n ]/gu, "");
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new Error("SVN property contains invalid base64 data.");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) throw new Error("SVN property contains non-canonical base64 data.");
  return decoded;
}

export function parseVerboseProplistXml(
  xml: string,
  maxValueBytes = DEFAULT_MAX_PROPERTY_VALUE_BYTES,
  maxXmlBytes = DEFAULT_MAX_PROPERTY_XML_BYTES,
): SvnPropertyTarget[] {
  validateXml(xml, "svn proplist XML", maxXmlBytes);
  const document = xmlParser.parse(xml) as Record<string, any>;
  return asArray(document.properties?.target).map((target): SvnPropertyTarget => {
    const targetPath = String(target?.path ?? "");
    if (!targetPath) throw new Error("svn proplist returned a target without a path.");
    const properties = asArray(target?.property).map((property): SvnPropertyValue => {
      const name = validatePropertyName(String(property?.name ?? ""));
      const encoding = String(property?.encoding ?? "");
      const rawValue = textValue(property);
      if (encoding && encoding !== "base64") throw new Error("SVN property uses an unsupported XML encoding.");
      if (encoding === "base64") {
        const bytes = decodeStrictBase64(rawValue);
        if (bytes.length > maxValueBytes) throw new Error("SVN property value exceeded the safety limit.");
        const value = bytes.toString("base64");
        return { name, encoding: "base64", value, byteLength: bytes.length, empty: bytes.length === 0 };
      }
      const byteLength = Buffer.byteLength(rawValue, "utf8");
      if (byteLength > maxValueBytes) throw new Error("SVN property value exceeded the safety limit.");
      return { name, encoding: "utf8", value: rawValue, byteLength, empty: byteLength === 0 };
    });
    properties.sort((left, right) => left.name.localeCompare(right.name));
    return { target: targetPath, properties };
  });
}

export function buildPropertyListArgs(targetInput: string): string[] {
  const target = validateTarget(targetInput);
  return ["proplist", "--xml", "--verbose", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(target)];
}

export function buildPropertySetArgs(targetInput: string, propertyNameInput: string, value: string): string[] {
  const target = validateTarget(targetInput);
  const propertyName = validatePropertyName(propertyNameInput);
  if (value.includes("\0")) throw new Error("SVN property text cannot contain NUL in a command argument.");
  return ["propset", "--depth", "empty", "--non-interactive", propertyName, value, "--", toSvnPathArgument(target)];
}

export function buildPropertySetFileArgs(targetInput: string, propertyNameInput: string, valueFileInput: string): string[] {
  const target = validateTarget(targetInput);
  const propertyName = validatePropertyName(propertyNameInput);
  const valueFile = validateTarget(valueFileInput);
  return ["propset", "--depth", "empty", "--file", valueFile, "--non-interactive", propertyName, "--", toSvnPathArgument(target)];
}

export function buildPropertyDeleteArgs(targetInput: string, propertyNameInput: string): string[] {
  const target = validateTarget(targetInput);
  const propertyName = validatePropertyName(propertyNameInput);
  return ["propdel", "--depth", "empty", "--non-interactive", propertyName, "--", toSvnPathArgument(target)];
}

function validatePatchStrip(value: number | undefined): number {
  const strip = value ?? 0;
  if (!Number.isSafeInteger(strip) || strip < 0 || strip > 100) {
    throw new Error("Patch strip count must be an integer between 0 and 100.");
  }
  return strip;
}

function patchBuffer(input: string | Buffer, maxBytes: number): { buffer: Buffer; text: string; encoding: "utf8" | "native" } {
  let buffer: Buffer;
  if (typeof input === "string") {
    if (hasUnpairedSurrogate(input)) throw new Error("Patch input contains invalid Unicode.");
    buffer = Buffer.from(input, "utf8");
  } else {
    buffer = Buffer.from(input);
  }
  if (!buffer.length) throw new Error("Patch input is empty.");
  if (buffer.length > maxBytes) throw new Error("Patch input exceeded the safety limit.");
  if (buffer.includes(0)) throw new Error("Patch input contains NUL bytes.");
  const body = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
    ? buffer.subarray(3)
    : buffer;
  try {
    return { buffer, text: new TextDecoder("utf-8", { fatal: true }).decode(body), encoding: "utf8" };
  } catch {
    try {
      const text = decodePatchExport(body);
      if (hasBinaryControlCharacters(text)) throw new Error("Patch contains binary control characters.");
      return { buffer, text, encoding: "native" };
    } catch {
      throw new Error("Patch input must be valid UTF-8 or native SVN patch text.");
    }
  }
}

function decodeQuotedPath(value: string): { value: string; consumed: number } {
  if (!value.startsWith("\"")) throw new Error("Quoted patch path is invalid.");
  const bytes: number[] = [];
  let index = 1;
  while (index < value.length) {
    const character = value[index]!;
    if (character === "\"") {
      const encoded = Buffer.from(bytes);
      try {
        return { value: new TextDecoder("utf-8", { fatal: true }).decode(encoded), consumed: index + 1 };
      } catch {
        const nativeEncoding = nativeTextEncoding();
        const decoded = iconv.decode(encoded, nativeEncoding);
        if (!iconv.encode(decoded, nativeEncoding).equals(encoded)) {
          throw new Error("Quoted patch path uses an unsupported text encoding.");
        }
        return { value: decoded, consumed: index + 1 };
      }
    }
    if (character !== "\\") {
      const codePoint = value.codePointAt(index)!;
      bytes.push(...Buffer.from(String.fromCodePoint(codePoint), "utf8"));
      index += codePoint > 0xffff ? 2 : 1;
      continue;
    }
    const escaped = value[index + 1];
    if (escaped === undefined) throw new Error("Quoted patch path has an incomplete escape.");
    const simple: Record<string, number> = {
      "\\": 0x5c,
      "\"": 0x22,
      n: 0x0a,
      r: 0x0d,
      t: 0x09,
      b: 0x08,
      f: 0x0c,
      v: 0x0b,
    };
    if (simple[escaped] !== undefined) {
      bytes.push(simple[escaped]);
      index += 2;
      continue;
    }
    if (/[0-7]/u.test(escaped)) {
      const octal = /^([0-7]{1,3})/u.exec(value.slice(index + 1))?.[1];
      if (!octal) throw new Error("Quoted patch path has an invalid octal escape.");
      const byte = Number.parseInt(octal, 8);
      if (byte > 0xff) throw new Error("Quoted patch path octal escape exceeds one byte.");
      bytes.push(byte);
      index += 1 + octal.length;
      continue;
    }
    throw new Error("Quoted patch path uses an unsupported escape.");
  }
  throw new Error("Quoted patch path is unterminated.");
}

function tokenizeGitHeader(value: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < value.length) {
    while (/\s/u.test(value[index] ?? "")) index += 1;
    if (index >= value.length) break;
    if (value[index] === "\"") {
      const parsed = decodeQuotedPath(value.slice(index));
      tokens.push(parsed.value);
      index += parsed.consumed;
      if (index < value.length && !/\s/u.test(value[index]!)) throw new Error("Git patch header is ambiguous.");
      continue;
    }
    let end = index;
    while (end < value.length && !/\s/u.test(value[end]!)) end += 1;
    tokens.push(value.slice(index, end));
    index = end;
  }
  return tokens;
}

function unifiedHeaderPath(valueInput: string): string {
  const value = valueInput.trimStart();
  if (!value) throw new Error("Patch file header has an empty path.");
  if (value.startsWith("\"")) {
    const parsed = decodeQuotedPath(value);
    const remainder = value.slice(parsed.consumed);
    if (remainder && !/^(?:\t| \((?:revision|working copy|nonexistent))/u.test(remainder)) {
      throw new Error("Patch file header is ambiguous.");
    }
    return parsed.value;
  }
  const tab = value.indexOf("\t");
  if (tab >= 0) return value.slice(0, tab);
  return value.replace(/ \((?:revision [^)]+|working copy|nonexistent)\)$/u, "");
}

interface PatchHunkState {
  oldRemaining: number;
  newRemaining: number;
}

function parsePatchHunkHeader(line: string): PatchHunkState {
  const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/u.exec(line);
  if (!match) throw new Error("Patch contains an unsupported or malformed hunk header.");
  const oldRemaining = match[1] === undefined ? 1 : Number(match[1]);
  const newRemaining = match[2] === undefined ? 1 : Number(match[2]);
  if (!Number.isSafeInteger(oldRemaining) || !Number.isSafeInteger(newRemaining)) {
    throw new Error("Patch hunk line count is invalid.");
  }
  return { oldRemaining, newRemaining };
}

function hunkComplete(hunk: PatchHunkState): boolean {
  return hunk.oldRemaining === 0 && hunk.newRemaining === 0;
}

function consumePatchHunkLine(hunk: PatchHunkState, line: string): void {
  if (line.startsWith("\\ No newline at end of file")) return;
  const marker = line[0];
  if (marker === " ") {
    hunk.oldRemaining -= 1;
    hunk.newRemaining -= 1;
  } else if (marker === "-") {
    hunk.oldRemaining -= 1;
  } else if (marker === "+") {
    hunk.newRemaining -= 1;
  } else {
    throw new Error("Patch hunk contains an invalid line marker.");
  }
  if (hunk.oldRemaining < 0 || hunk.newRemaining < 0) throw new Error("Patch hunk contains too many lines.");
}

function collectPatchHeaderPaths(text: string): string[] {
  const paths: string[] = [];
  let hunk: PatchHunkState | undefined;
  for (const line of text.split(/\r\n|\r|\n/u)) {
    if (hunk && hunkComplete(hunk)) hunk = undefined;
    if (line.startsWith("@@ ")) {
      if (hunk) throw new Error("Patch starts a new hunk before the previous hunk is complete.");
      hunk = parsePatchHunkHeader(line);
      continue;
    }
    if (hunk) {
      consumePatchHunkLine(hunk, line);
      continue;
    }
    if (line.startsWith("Index: ")) {
      paths.push(line.slice("Index: ".length));
    } else if (line.startsWith("diff --git ")) {
      const tokens = tokenizeGitHeader(line.slice("diff --git ".length));
      if (tokens.length !== 2) throw new Error("Git patch header must contain exactly two paths.");
      paths.push(tokens[0]!, tokens[1]!);
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      paths.push(unifiedHeaderPath(line.slice(4)));
    } else if (line.startsWith("rename from ")) {
      paths.push(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      paths.push(line.slice("rename to ".length));
    } else if (line.startsWith("copy from ")) {
      paths.push(line.slice("copy from ".length));
    } else if (line.startsWith("copy to ")) {
      paths.push(line.slice("copy to ".length));
    } else if (line.startsWith("Property changes on: ")) {
      paths.push(line.slice("Property changes on: ".length));
    } else if (/^(?:GIT binary patch|Binary files .* differ|Cannot display: .*binary)/u.test(line)) {
      throw new Error("Binary patches are not supported.");
    }
    if (paths.length > MAX_PATCH_TARGETS * 8) throw new Error("Patch header count exceeded the safety limit.");
  }
  if (hunk && !hunkComplete(hunk)) throw new Error("Patch hunk ended before all declared lines were provided.");
  return paths;
}

function patchHeaderLine(line: string): boolean {
  return /^(?:Index: |diff --git |--- |\+\+\+ |rename from |rename to |copy from |copy to |Property changes on: )/u.test(line);
}

function patchLines(text: string): Array<{ line: string; eol: string; header: boolean }> {
  const output: Array<{ line: string; eol: string; header: boolean }> = [];
  let cursor = 0;
  let hunk: PatchHunkState | undefined;
  while (cursor < text.length) {
    const match = /\r\n|\r|\n/u.exec(text.slice(cursor));
    const end = match ? cursor + match.index : text.length;
    const line = text.slice(cursor, end);
    const eol = match?.[0] ?? "";
    if (hunk && hunkComplete(hunk)) hunk = undefined;
    const header = !hunk && patchHeaderLine(line);
    output.push({ line, eol, header });
    if (line.startsWith("@@ ")) {
      if (hunk) throw new Error("Patch starts a new hunk before the previous hunk is complete.");
      hunk = parsePatchHunkHeader(line);
    } else if (hunk) {
      consumePatchHunkLine(hunk, line);
    }
    cursor = end + eol.length;
  }
  if (hunk && !hunkComplete(hunk)) throw new Error("Patch hunk ended before all declared lines were provided.");
  return output;
}

function encodePatchTextForSvn(text: string): Buffer {
  const nativeEncoding = nativeTextEncoding();
  return Buffer.concat(patchLines(text).flatMap(({ line, eol, header }) => {
    const encoded = header ? iconv.encode(line, nativeEncoding) : Buffer.from(line, "utf8");
    if (header && iconv.decode(encoded, nativeEncoding) !== line) {
      encoded.fill(0);
      throw new Error("Patch header path cannot be represented by the native SVN client encoding; use raw patch bytes.");
    }
    return [encoded, Buffer.from(eol, "ascii")];
  }));
}

function splitRawPatchLines(value: Buffer): Array<{ line: Buffer; eol: Buffer }> {
  const lines: Array<{ line: Buffer; eol: Buffer }> = [];
  let cursor = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== 0x0a) continue;
    const hasCr = index > cursor && value[index - 1] === 0x0d;
    lines.push({
      line: value.subarray(cursor, hasCr ? index - 1 : index),
      eol: value.subarray(hasCr ? index - 1 : index, index + 1),
    });
    cursor = index + 1;
  }
  if (cursor < value.length) lines.push({ line: value.subarray(cursor), eol: Buffer.alloc(0) });
  return lines;
}

function decodePatchExport(value: Buffer): string {
  const nativeEncoding = nativeTextEncoding();
  let hunk: PatchHunkState | undefined;
  const output: string[] = [];
  for (const { line, eol } of splitRawPatchLines(value)) {
    const asciiPrefix = line.subarray(0, Math.min(line.length, 24)).toString("ascii");
    if (hunk && hunkComplete(hunk)) hunk = undefined;
    const header = !hunk && patchHeaderLine(asciiPrefix);
    let decoded: string;
    if (header) {
      decoded = iconv.decode(line, nativeEncoding);
    } else {
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(line);
      } catch {
        decoded = iconv.decode(line, nativeEncoding);
      }
    }
    output.push(decoded, eol.toString("ascii"));
    if (decoded.startsWith("@@ ")) {
      if (hunk) throw new Error("svn diff started a new hunk before the previous hunk was complete.");
      hunk = parsePatchHunkHeader(decoded);
    } else if (hunk) {
      consumePatchHunkLine(hunk, decoded);
    }
  }
  if (hunk && !hunkComplete(hunk)) throw new Error("svn diff returned an incomplete hunk.");
  return output.join("");
}

function normalizedPatchSelectionPath(value: string): string {
  const normalized = value.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
  return normalized || ".";
}

function filterPatchExport(value: Buffer, targetInputs: readonly string[]): Buffer {
  const targets = targetInputs.map(normalizedPatchSelectionPath);
  if (targets.includes(".")) return value;
  const nativeEncoding = nativeTextEncoding();
  const blockStarts: Array<{ offset: number; path: string }> = [];
  let offset = 0;
  while (offset < value.length) {
    const newline = value.indexOf(0x0a, offset);
    const end = newline >= 0 ? newline : value.length;
    const contentEnd = end > offset && value[end - 1] === 0x0d ? end - 1 : end;
    const line = value.subarray(offset, contentEnd);
    if (line.subarray(0, 7).equals(Buffer.from("Index: ", "ascii"))) {
      blockStarts.push({ offset, path: normalizedPatchSelectionPath(iconv.decode(line.subarray(7), nativeEncoding)) });
    }
    if (newline < 0) break;
    offset = newline + 1;
  }
  if (!blockStarts.length) throw new Error("svn diff output cannot be safely filtered by target path.");
  const selected: Buffer[] = [];
  for (let index = 0; index < blockStarts.length; index += 1) {
    const block = blockStarts[index]!;
    const matches = targets.some((target) => block.path === target || block.path.startsWith(`${target}/`));
    if (!matches) continue;
    const end = blockStarts[index + 1]?.offset ?? value.length;
    selected.push(value.subarray(block.offset, end));
  }
  return Buffer.concat(selected);
}

function normalizePatchPath(sourceInput: string, strip: number): string | undefined {
  const source = sourceInput.trim();
  if (!source) throw new Error("Patch contains an empty target path.");
  if (source === "/dev/null") return undefined;
  if (/[\0\r\n\u0001-\u001f\u007f]/u.test(source)) throw new Error("Patch target path contains control characters.");
  if (source.includes("\\")) throw new Error("Patch target path contains an unsafe separator.");
  if (
    source.startsWith("/") ||
    source.startsWith("//") ||
    /^[A-Za-z]:\//u.test(source) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(source)
  ) {
    throw new Error("Patch target path must be relative.");
  }
  const segments = source.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Patch target path contains traversal or an empty segment.");
  }
  const stripped = segments.slice(strip);
  if (!stripped.length) throw new Error("Patch strip count removes the complete target path.");
  if (stripped.some((segment) => segment === "." || segment === ".." || !segment)) {
    throw new Error("Patch target path is unsafe after stripping.");
  }
  return stripped.join("/");
}

export function parsePatchInput(
  input: string | Buffer,
  options: { strip?: number; workingCopyRoot?: string; maxBytes?: number } = {},
): ParsedPatch {
  const maxBytes = safeLimit(options.maxBytes, DEFAULT_MAX_PATCH_BYTES);
  const strip = validatePatchStrip(options.strip);
  const parsed = patchBuffer(input, maxBytes);
  const collected = collectPatchHeaderPaths(parsed.text);
  if (!collected.length) throw new Error("Patch does not contain a supported file header.");
  const paths = new Map<string, PatchPath>();
  for (const source of collected) {
    const normalized = normalizePatchPath(source, strip);
    if (!normalized) continue;
    const absolutePath = options.workingCopyRoot
      ? path.resolve(options.workingCopyRoot, ...normalized.split("/"))
      : undefined;
    if (absolutePath && !isNativePathInside(options.workingCopyRoot!, absolutePath)) {
      throw new Error("Patch target resolves outside the working-copy root.");
    }
    const key = process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
    if (!paths.has(key)) paths.set(key, { source, path: normalized, ...(absolutePath ? { absolutePath } : {}) });
    if (paths.size > MAX_PATCH_TARGETS) throw new Error("Patch target count exceeded the safety limit.");
  }
  if (!paths.size) throw new Error("Patch does not contain a usable target path.");
  return {
    byteLength: parsed.buffer.length,
    sha256: createHash("sha256").update(parsed.buffer).digest("hex"),
    strip,
    paths: [...paths.values()].sort((left, right) => left.path.localeCompare(right.path)),
  };
}

export function buildPatchExportArgs(targetInputs: readonly string[]): string[] {
  if (!targetInputs.length || targetInputs.length > MAX_EXPORT_TARGETS) {
    throw new Error("Patch export requires a bounded, non-empty target list.");
  }
  const targets = targetInputs.map(validateTarget);
  if (targets.reduce((total, target) => total + target.length + 1, 0) > MAX_EXPORT_ARGUMENT_CHARACTERS) {
    throw new Error("Patch export target arguments exceeded the Windows command-line safety limit.");
  }
  return ["diff", "--depth", "infinity", "--non-interactive", "--", ...targets.map(toSvnPathArgument)];
}

export function buildPatchApplyArgs(
  patchFileInput: string,
  workingCopyRootInput: string,
  options: { strip?: number; dryRun?: boolean } = {},
): string[] {
  const patchFile = validateTarget(patchFileInput);
  const workingCopyRoot = validateTarget(workingCopyRootInput);
  const strip = validatePatchStrip(options.strip);
  return [
    "patch",
    ...(options.dryRun ? ["--dry-run"] : []),
    ...(strip ? ["--strip", String(strip)] : []),
    "--non-interactive",
    "--",
    patchFile,
    workingCopyRoot,
  ];
}

export function inspectPatchApplyOutput(output: string): Pick<PatchApplyResult, "conflicted" | "failed" | "issues"> {
  const lines = output.split(/\r\n|\r|\n/u);
  const issues = lines
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:Skipped\b|Summary of conflicts:)/iu.test(line) ||
      /(?:rejected hunk|hunk .*FAILED|could not apply|conflict(?:ed)?\b)/iu.test(line),
    );
  const conflicted = lines.some((line) =>
    /^C\s+/u.test(line) ||
    /(?:Summary of conflicts:|conflict(?:ed)?\b)/iu.test(line),
  );
  const failed = conflicted || lines.some((line) =>
    /^(?:Skipped\b)/iu.test(line.trim()) ||
    /(?:rejected hunk|hunk .*FAILED|could not apply)/iu.test(line),
  );
  return { conflicted, failed, issues };
}

export class SvnInspectionTools {
  readonly runner: InspectionSvnRunner;
  private readonly timeoutMs: number;
  private readonly maxBlameTextBytes: number;
  private readonly maxBlameXmlBytes: number;
  private readonly maxBlameLines: number;
  private readonly maxPropertyXmlBytes: number;
  private readonly maxPropertyValueBytes: number;
  private readonly maxPatchBytes: number;
  private readonly maxPatchOutputBytes: number;

  constructor(runner: InspectionSvnRunner = new SvnRunner(), options: InspectionToolsOptions = {}) {
    this.runner = runner;
    this.timeoutMs = safeLimit(options.timeoutMs, DEFAULT_TIMEOUT_MS);
    this.maxBlameTextBytes = safeLimit(options.maxBlameTextBytes, DEFAULT_MAX_BLAME_TEXT_BYTES);
    this.maxBlameXmlBytes = safeLimit(options.maxBlameXmlBytes, DEFAULT_MAX_BLAME_XML_BYTES, 1024);
    this.maxBlameLines = safeLimit(options.maxBlameLines, DEFAULT_MAX_BLAME_LINES);
    this.maxPropertyXmlBytes = safeLimit(options.maxPropertyXmlBytes, DEFAULT_MAX_PROPERTY_XML_BYTES, 1024);
    this.maxPropertyValueBytes = safeLimit(options.maxPropertyValueBytes, DEFAULT_MAX_PROPERTY_VALUE_BYTES);
    this.maxPatchBytes = safeLimit(options.maxPatchBytes, DEFAULT_MAX_PATCH_BYTES);
    this.maxPatchOutputBytes = safeLimit(options.maxPatchOutputBytes, DEFAULT_MAX_PATCH_OUTPUT_BYTES, 1024);
  }

  async blame(targetInput: string, request: BlameRequest = {}, execution: InspectionExecution = {}): Promise<BlameResult> {
    const target = validateTarget(targetInput);
    const startRevision = parseRevision(request.startRevision, 1);
    const endRevision = parseRevision(request.endRevision, "BASE");
    const range = `${startRevision}:${endRevision}`;
    const svnTarget = toSvnPathArgument(target);
    const xmlResult = await this.runner.run(
      ["blame", "--xml", "--revision", range, "--non-interactive", "--", svnTarget],
      runOptions(execution, this.timeoutMs, this.maxBlameXmlBytes + STDERR_HEADROOM_BYTES),
    );
    const metadata = parseBlameXml(xmlResult.stdout, this.maxBlameLines, this.maxBlameXmlBytes);
    const catResult = await this.runner.run(
      ["cat", "--ignore-keywords", "--revision", String(endRevision), "--non-interactive", "--", svnTarget],
      runOptions(execution, this.timeoutMs, this.maxBlameTextBytes + STDERR_HEADROOM_BYTES, "buffer"),
    );
    if (!catResult.stdoutBuffer) throw new Error("svn cat did not return raw file content.");
    return {
      target,
      startRevision,
      endRevision,
      ...mapBlameLines(metadata, catResult.stdoutBuffer, {
        maxBytes: this.maxBlameTextBytes,
        maxLines: this.maxBlameLines,
      }),
    };
  }

  async listProperties(targetInput: string, execution: InspectionExecution = {}): Promise<SvnPropertyTarget[]> {
    const result = await this.runner.run(
      buildPropertyListArgs(targetInput),
      runOptions(execution, this.timeoutMs, this.maxPropertyXmlBytes + STDERR_HEADROOM_BYTES),
    );
    return parseVerboseProplistXml(result.stdout, this.maxPropertyValueBytes, this.maxPropertyXmlBytes);
  }

  async setProperty(
    targetInput: string,
    propertyNameInput: string,
    valueInput: string | Buffer,
    execution: InspectionExecution = {},
  ): Promise<void> {
    const value = typeof valueInput === "string" ? Buffer.from(valueInput, "utf8") : Buffer.from(valueInput);
    if (value.length > this.maxPropertyValueBytes) throw new Error("SVN property value exceeded the safety limit.");
    if (execution.signal?.aborted) throw new SvnCommandError("SVN command was cancelled.", null, "");
    let temporaryRoot: string | undefined;
    try {
      temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-property-"));
      const valueFile = path.join(temporaryRoot, "property-value.bin");
      await writeFile(valueFile, value, { flag: "wx", mode: 0o600 });
      await this.runner.run(
        buildPropertySetFileArgs(targetInput, propertyNameInput, valueFile),
        runOptions(execution, this.timeoutMs, this.maxPatchOutputBytes, "native", true),
      );
    } finally {
      value.fill(0);
      if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    }
  }

  async deleteProperty(targetInput: string, propertyNameInput: string, execution: InspectionExecution = {}): Promise<void> {
    await this.runner.run(
      buildPropertyDeleteArgs(targetInput, propertyNameInput),
      runOptions(execution, this.timeoutMs, this.maxPatchOutputBytes, "native", true),
    );
  }

  async exportPatch(targetInputs: readonly string[], execution: InspectionExecution = {}): Promise<PatchExportResult> {
    const targets = targetInputs.map(validateTarget);
    const needsScopeFallback = targets.some((target) => target.includes("@"));
    if (needsScopeFallback && !execution.cwd) {
      throw new Error("Patch export needs a working-copy scope when a selected path contains an at-sign.");
    }
    const result = await this.runner.run(
      buildPatchExportArgs(needsScopeFallback ? ["."] : targets),
      runOptions(execution, this.timeoutMs, this.maxPatchBytes + STDERR_HEADROOM_BYTES, "buffer"),
    );
    if (!result.stdoutBuffer) throw new Error("svn diff did not return raw patch content.");
    const output = result.stdoutBuffer.length && needsScopeFallback
      ? filterPatchExport(result.stdoutBuffer, targets)
      : result.stdoutBuffer;
    if (!output.length) {
      return {
        patch: "",
        patchBase64: "",
        byteLength: 0,
        sha256: createHash("sha256").update(output).digest("hex"),
        targets,
      };
    }
    if (output.length > this.maxPatchBytes) throw new Error("Patch input exceeded the safety limit.");
    const patch = decodePatchExport(output);
    return {
      patch,
      patchBase64: output.toString("base64"),
      byteLength: output.length,
      sha256: createHash("sha256").update(output).digest("hex"),
      targets,
    };
  }

  inspectPatch(input: string | Buffer, options: { strip?: number; workingCopyRoot?: string } = {}): ParsedPatch {
    return parsePatchInput(input, { ...options, maxBytes: this.maxPatchBytes });
  }

  async applyPatch(request: PatchApplyRequest, execution: InspectionExecution = {}): Promise<PatchApplyResult> {
    if (execution.signal?.aborted) throw new SvnCommandError("SVN command was cancelled.", null, "");
    if (!path.isAbsolute(request.workingCopyRoot)) throw new Error("Patch working-copy root must be an absolute path.");
    const rootDetails = await stat(request.workingCopyRoot);
    if (!rootDetails.isDirectory()) throw new Error("Patch working-copy root must be a directory.");
    const canonicalRoot = await realpath(request.workingCopyRoot);
    const parsedInput = patchBuffer(request.patch, this.maxPatchBytes);
    let svnPatchBuffer: Buffer | undefined;
    let temporaryRoot: string | undefined;
    try {
      svnPatchBuffer = typeof request.patch === "string" || parsedInput.encoding === "utf8"
        ? encodePatchTextForSvn(parsedInput.text)
        : parsedInput.buffer;
      if (svnPatchBuffer.length > this.maxPatchBytes) throw new Error("Encoded patch input exceeded the safety limit.");
      const parsed = parsePatchInput(parsedInput.buffer, {
        ...(request.strip === undefined ? {} : { strip: request.strip }),
        workingCopyRoot: canonicalRoot,
        maxBytes: this.maxPatchBytes,
      });
      for (const patchPath of parsed.paths) {
        const canonicalTarget = await canonicalizePath(patchPath.absolutePath!);
        if (!isNativePathInside(canonicalRoot, canonicalTarget)) {
          throw new Error(`Patch target resolves outside the working-copy root: ${patchPath.path}`);
        }
      }
      temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-patch-"));
      const patchFile = path.join(temporaryRoot, "input.patch");
      await writeFile(patchFile, svnPatchBuffer, { flag: "wx", mode: 0o600 });
      const result = await this.runner.run(
        buildPatchApplyArgs(patchFile, canonicalRoot, {
          strip: parsed.strip,
          ...(request.dryRun === undefined ? {} : { dryRun: request.dryRun }),
        }),
        runOptions(
          { ...execution, cwd: canonicalRoot },
          this.timeoutMs,
          this.maxPatchOutputBytes,
          "native",
          request.dryRun !== true,
        ),
      );
      const output = result.stderr.trim()
        ? `${result.stdout}${result.stdout && !result.stdout.endsWith("\n") ? os.EOL : ""}${result.stderr}`
        : result.stdout;
      return {
        ...parsed,
        dryRun: request.dryRun ?? false,
        output,
        ...inspectPatchApplyOutput(output),
      };
    } finally {
      if (svnPatchBuffer && svnPatchBuffer !== parsedInput.buffer) svnPatchBuffer.fill(0);
      parsedInput.buffer.fill(0);
      if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    }
  }
}
