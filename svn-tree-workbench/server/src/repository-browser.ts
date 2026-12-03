import { createHash } from "node:crypto";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import type { SvnCredentials } from "./credentials.js";
import {
  normalizeRepositoryRootUrl,
  repositoryUrlsEqual,
  repositoryUrlIsWithinRoot,
} from "./repository-url.js";
import {
  decodeTextBytes,
  detectTextEol,
  hasBinaryControlCharacters,
  type TextEncoding,
  type TextEol,
} from "./content-inspection.js";
import { SvnCommandError, SvnRunner, type RunSvnOptions, type SvnRunResult } from "./svn-runner.js";
import { nativeTextEncoding } from "./windows-encoding.js";
import { compareCaseInsensitiveText } from "./text-sort.js";

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_LIST_OUTPUT_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseAttributeValue: false,
  trimValues: false,
});

export type RepositoryRevisionSpec = "HEAD" | number;

export interface RepositoryBrowserIdentity {
  repositoryRoot: string;
  repositoryUuid: string;
}

export interface RepositoryBrowseRequest {
  path?: string;
  revision?: string | number;
  pegRevision?: string | number;
}

export interface RepositoryBrowseExecution {
  signal?: AbortSignal;
  credentials?: SvnCredentials;
}

export interface RepositoryLock {
  token: string;
  owner: string;
  comment: string;
  created: string;
  expires?: string;
}

export interface RepositoryEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  url: string;
  resolvedUrl: string;
  size?: number;
  lastChangedRevision: number;
  author: string;
  date: string;
  lock?: RepositoryLock;
}

export interface RepositoryListing {
  repositoryRoot: string;
  repositoryUuid: string;
  path: string;
  url: string;
  resolvedUrl: string;
  revision: number;
  pegRevision: number;
  parentPath?: string;
  entries: RepositoryEntry[];
}

export type RepositoryContentKind = "text" | "binary" | "unknown";
export type RepositoryTextEncoding = TextEncoding;

export interface RepositoryFilePreview {
  repositoryRoot: string;
  repositoryUuid: string;
  path: string;
  url: string;
  resolvedUrl: string;
  revision: number;
  pegRevision: number;
  size?: number;
  mimeType?: string;
  contentKind: RepositoryContentKind;
  binary: boolean;
  tooLarge: boolean;
  text?: string;
  encoding?: RepositoryTextEncoding;
  eol?: TextEol;
  sha256?: string;
}

export interface RepositoryBrowserOptions {
  maxFileBytes?: number;
  maxListOutputBytes?: number;
  timeoutMs?: number;
}

export interface RepositorySvnRunner {
  readonly executable: string;
  run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult>;
}

export interface ParsedRepositoryInfo {
  kind: "file" | "dir";
  url: string;
  repositoryRoot: string;
  repositoryUuid: string;
  revision: number;
  size?: number;
}

export interface ParsedListEntry {
  name: string;
  kind: "file" | "dir";
  size?: number;
  lastChangedRevision: number;
  author: string;
  date: string;
  lock?: RepositoryLock;
}

interface ResolvedTarget {
  identity: RepositoryBrowserIdentity;
  path: string;
  targetUrl: string;
  revision: number;
  pegRevision: number;
  info: ParsedRepositoryInfo;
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

function numericValue(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${label} is invalid.`);
  return parsed;
}

function optionalSize(value: unknown): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function repositoryRootsEqual(left: string, right: string): boolean {
  return repositoryUrlsEqual(left, right);
}

export {
  normalizeRepositoryRootUrl,
  repositoryUrlIsWithinRoot,
} from "./repository-url.js";

export function normalizeRepositoryPath(valueInput = "/"): string {
  if (!valueInput || !valueInput.startsWith("/") || /[\\\0\r\n]/u.test(valueInput)) {
    throw new Error("Repository path must be an absolute repository-root-relative path.");
  }
  if (valueInput === "/") return valueInput;
  if (valueInput.includes("//")) throw new Error("Repository path contains an empty segment.");
  const withoutTrailingSlash = valueInput.endsWith("/") ? valueInput.slice(0, -1) : valueInput;
  const segments = withoutTrailingSlash.slice(1).split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[\u0000-\u001f\u007f]/u.test(segment)) {
      throw new Error("Repository path contains an unsafe segment.");
    }
    try {
      encodeURIComponent(segment);
    } catch {
      throw new Error("Repository path contains invalid Unicode.");
    }
  }
  return `/${segments.join("/")}`;
}

function encodeRepositorySegment(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/gu, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildRepositoryUrl(repositoryRootInput: string, repositoryPathInput: string): string {
  const repositoryRoot = normalizeRepositoryRootUrl(repositoryRootInput);
  const repositoryPath = normalizeRepositoryPath(repositoryPathInput);
  if (repositoryPath === "/") return repositoryRoot;
  const encodedPath = repositoryPath.slice(1).split("/").map(encodeRepositorySegment).join("/");
  return `${repositoryRoot.endsWith("/") ? repositoryRoot : `${repositoryRoot}/`}${encodedPath}`;
}

export function joinRepositoryPath(parentInput: string, name: string): string {
  const parent = normalizeRepositoryPath(parentInput);
  if (!name || name === "." || name === ".." || /[\\/\0\r\n]/u.test(name)) {
    throw new Error("Repository entry name is unsafe.");
  }
  return normalizeRepositoryPath(parent === "/" ? `/${name}` : `${parent}/${name}`);
}

export function parseRepositoryRevision(value: string | number | undefined, fallback: RepositoryRevisionSpec = "HEAD"): RepositoryRevisionSpec {
  if (value === undefined) return fallback;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Repository revision must be HEAD or a non-negative integer.");
    return value;
  }
  const normalized = value.trim().toUpperCase();
  if (normalized === "HEAD") return normalized;
  if (!/^\d+$/u.test(normalized)) throw new Error("Repository revision must be HEAD or a non-negative integer.");
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Repository revision must be HEAD or a non-negative integer.");
  return parsed;
}

function parseLock(value: any): RepositoryLock | undefined {
  if (!value) return undefined;
  const expires = textValue(value.expires);
  return {
    token: textValue(value.token),
    owner: textValue(value.owner),
    comment: textValue(value.comment),
    created: textValue(value.created),
    ...(expires ? { expires } : {}),
  };
}

export function parseRepositoryBrowserInfoXml(xml: string): ParsedRepositoryInfo {
  const document = parser.parse(xml) as Record<string, any>;
  const entry = asArray(document.info?.entry)[0];
  if (!entry) throw new Error("svn info did not return a repository entry.");
  const kind = String(entry.kind ?? "");
  if (kind !== "file" && kind !== "dir") throw new Error("svn info returned an unsupported repository node kind.");
  const url = textValue(entry.url);
  const repositoryRoot = textValue(entry.repository?.root);
  const repositoryUuid = textValue(entry.repository?.uuid);
  if (!url || !repositoryRoot || !repositoryUuid) throw new Error("svn info returned incomplete repository identity.");
  const size = optionalSize(entry.size);
  return {
    kind,
    url,
    repositoryRoot,
    repositoryUuid,
    revision: numericValue(entry.revision, "Repository revision"),
    ...(size === undefined ? {} : { size }),
  };
}

export function parseRepositoryListXml(xml: string): ParsedListEntry[] {
  const document = parser.parse(xml) as Record<string, any>;
  const list = asArray(document.lists?.list)[0];
  if (!list) throw new Error("svn list did not return a repository listing.");
  return asArray(list.entry).map((entry): ParsedListEntry => {
    const kind = String(entry?.kind ?? "");
    if (kind !== "file" && kind !== "dir") throw new Error("svn list returned an unsupported repository node kind.");
    const name = textValue(entry.name);
    if (!name) throw new Error("svn list returned an entry without a name.");
    const size = optionalSize(entry.size);
    const lock = parseLock(entry.lock);
    return {
      name,
      kind,
      ...(size === undefined ? {} : { size }),
      lastChangedRevision: numericValue(entry.commit?.revision, "Last changed revision"),
      author: textValue(entry.commit?.author),
      date: textValue(entry.commit?.date),
      ...(lock ? { lock } : {}),
    };
  });
}

export function parseRepositoryMimeTypeXml(xml: string): string | undefined {
  const document = parser.parse(xml) as Record<string, any>;
  for (const target of asArray(document.properties?.target)) {
    for (const property of asArray(target?.property)) {
      if (String(property?.name ?? "") === "svn:mime-type") {
        const value = textValue(property).trim();
        return value || undefined;
      }
    }
  }
  return undefined;
}

function formatPegTarget(url: string, revision: number | "HEAD"): string {
  return `${url}@${revision}`;
}

function runOptions(
  execution: RepositoryBrowseExecution,
  timeoutMs: number,
  maxOutputBytes: number,
): RunSvnOptions {
  return {
    timeoutMs,
    maxOutputBytes,
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
  };
}

function validateIdentity(identityInput: RepositoryBrowserIdentity): RepositoryBrowserIdentity {
  const repositoryRoot = normalizeRepositoryRootUrl(identityInput.repositoryRoot);
  const repositoryUuid = identityInput.repositoryUuid.trim();
  if (!repositoryUuid || /[\0\r\n]/u.test(repositoryUuid)) throw new Error("Repository UUID is invalid.");
  return { repositoryRoot, repositoryUuid };
}

function assertCredentialScope(identity: RepositoryBrowserIdentity, credentials: SvnCredentials | undefined): void {
  if (credentials?.repositoryRoot && !repositoryRootsEqual(credentials.repositoryRoot, identity.repositoryRoot)) {
    throw new Error("SVN credentials are scoped to a different repository root.");
  }
}

function verifyInfoIdentity(identity: RepositoryBrowserIdentity, info: ParsedRepositoryInfo): void {
  if (info.repositoryUuid !== identity.repositoryUuid) throw new Error("Repository UUID changed while browsing.");
  if (!repositoryRootsEqual(info.repositoryRoot, identity.repositoryRoot)) {
    throw new Error("Repository root changed while browsing.");
  }
  if (!repositoryUrlIsWithinRoot(identity.repositoryRoot, info.url)) {
    throw new Error("Repository target resolved outside the active repository root.");
  }
}

function parentRepositoryPath(repositoryPath: string): string | undefined {
  if (repositoryPath === "/") return undefined;
  const parent = path.posix.dirname(repositoryPath);
  return parent === "." ? "/" : parent;
}

function appendResolvedUrl(parentUrl: string, name: string): string {
  return `${parentUrl.replace(/\/+$/u, "")}/${encodeRepositorySegment(name)}`;
}

function isTextualMimeType(mimeType: string | undefined): boolean | undefined {
  if (!mimeType) return undefined;
  const normalized = mimeType.split(";", 1)[0]!.trim().toLocaleLowerCase("en-US");
  if (normalized.startsWith("text/")) return true;
  if (/^(?:application\/(?:json|ld\+json|xml|[^/]+\+xml|javascript|x-javascript|yaml|x-yaml|toml|sql|graphql))$/u.test(normalized)) {
    return true;
  }
  return false;
}

function decodedRepositoryText(
  text: string,
  encoding: RepositoryTextEncoding,
): { kind: "text"; text: string; encoding: RepositoryTextEncoding } | { kind: "binary" } {
  return hasBinaryControlCharacters(text) ? { kind: "binary" } : { kind: "text", text, encoding };
}

function decodeRepositoryText(
  value: Buffer,
  textualMime: boolean | undefined,
): { kind: "text"; text: string; encoding: RepositoryTextEncoding } | { kind: "binary" } {
  const decoded = decodeTextBytes(value, {
    ...(textualMime === true ? { nativeEncoding: nativeTextEncoding() } : {}),
  });
  return decoded.kind === "decoded"
    ? decodedRepositoryText(decoded.text, decoded.encoding)
    : { kind: "binary" };
}

export class RepositoryBrowser {
  readonly runner: RepositorySvnRunner;
  private readonly maxFileBytes: number;
  private readonly maxListOutputBytes: number;
  private readonly timeoutMs: number;

  constructor(runner: RepositorySvnRunner = new SvnRunner(), options: RepositoryBrowserOptions = {}) {
    this.runner = runner;
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxListOutputBytes = Math.max(1024, options.maxListOutputBytes ?? DEFAULT_MAX_LIST_OUTPUT_BYTES);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  async list(
    identityInput: RepositoryBrowserIdentity,
    request: RepositoryBrowseRequest = {},
    execution: RepositoryBrowseExecution = {},
  ): Promise<RepositoryListing> {
    const target = await this.resolveTarget(identityInput, request, execution);
    if (target.info.kind !== "dir") throw new Error("Repository browser list target must be a directory.");
    const result = await this.runner.run(
      [
        "list",
        "--xml",
        "--depth",
        "immediates",
        "--revision",
        String(target.revision),
        "--non-interactive",
        "--",
        formatPegTarget(target.targetUrl, target.pegRevision),
      ],
      runOptions(execution, this.timeoutMs, this.maxListOutputBytes),
    );
    const entries = parseRepositoryListXml(result.stdout).map((entry): RepositoryEntry => {
      const entryPath = joinRepositoryPath(target.path, entry.name);
      const url = buildRepositoryUrl(target.identity.repositoryRoot, entryPath);
      const resolvedUrl = appendResolvedUrl(target.info.url, entry.name);
      if (!repositoryUrlIsWithinRoot(target.identity.repositoryRoot, resolvedUrl)) {
        throw new Error("Repository listing returned an entry outside the active repository root.");
      }
      return { ...entry, path: entryPath, url, resolvedUrl };
    });
    entries.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === "dir" ? -1 : 1;
      return compareCaseInsensitiveText(left.name, right.name);
    });
    const parentPath = parentRepositoryPath(target.path);
    return {
      repositoryRoot: target.identity.repositoryRoot,
      repositoryUuid: target.identity.repositoryUuid,
      path: target.path,
      url: target.targetUrl,
      resolvedUrl: target.info.url,
      revision: target.revision,
      pegRevision: target.pegRevision,
      ...(parentPath === undefined ? {} : { parentPath }),
      entries,
    };
  }

  async file(
    identityInput: RepositoryBrowserIdentity,
    request: RepositoryBrowseRequest,
    execution: RepositoryBrowseExecution = {},
  ): Promise<RepositoryFilePreview> {
    const target = await this.resolveTarget(identityInput, request, execution);
    if (target.info.kind !== "file") throw new Error("Repository browser file target must be a file.");
    const propertyResult = await this.runner.run(
      [
        "proplist",
        "--xml",
        "--verbose",
        "--revision",
        String(target.revision),
        "--non-interactive",
        "--",
        formatPegTarget(target.targetUrl, target.pegRevision),
      ],
      runOptions(execution, this.timeoutMs, 4 * 1024 * 1024),
    );
    const mimeType = parseRepositoryMimeTypeXml(propertyResult.stdout);
    const textualMime = isTextualMimeType(mimeType);
    const metadata = {
      repositoryRoot: target.identity.repositoryRoot,
      repositoryUuid: target.identity.repositoryUuid,
      path: target.path,
      url: target.targetUrl,
      resolvedUrl: target.info.url,
      revision: target.revision,
      pegRevision: target.pegRevision,
      ...(target.info.size === undefined ? {} : { size: target.info.size }),
      ...(mimeType ? { mimeType } : {}),
    };
    if (textualMime === false) {
      return { ...metadata, contentKind: "binary", binary: true, tooLarge: false };
    }
    if (target.info.size !== undefined && target.info.size > this.maxFileBytes) {
      return {
        ...metadata,
        contentKind: textualMime === true ? "text" : "unknown",
        binary: false,
        tooLarge: true,
      };
    }
    let content: Buffer;
    try {
      const contentResult = await this.runner.run(
        [
          "cat",
          "--ignore-keywords",
          "--revision",
          String(target.revision),
          "--non-interactive",
          "--",
          formatPegTarget(target.targetUrl, target.pegRevision),
        ],
        { ...runOptions(execution, this.timeoutMs, this.maxFileBytes), outputEncoding: "buffer" },
      );
      if (!contentResult.stdoutBuffer) throw new SvnCommandError("SVN cat did not return raw output.", null, contentResult.stderr);
      content = contentResult.stdoutBuffer;
    } catch (error) {
      if (error instanceof SvnCommandError && /output exceeded the safety limit/iu.test(error.message)) {
        return { ...metadata, contentKind: textualMime === true ? "text" : "unknown", binary: false, tooLarge: true };
      }
      throw error;
    }
    const decoded = decodeRepositoryText(content, textualMime);
    const size = target.info.size ?? content.length;
    if (decoded.kind === "binary") {
      return {
        ...metadata,
        size,
        contentKind: "binary",
        binary: true,
        tooLarge: false,
        sha256: createHash("sha256").update(content).digest("hex"),
      };
    }
    return {
      ...metadata,
      size,
      contentKind: "text",
      binary: false,
      tooLarge: false,
      text: decoded.text,
      encoding: decoded.encoding,
      eol: detectTextEol(decoded.text),
      sha256: createHash("sha256").update(content).digest("hex"),
    };
  }

  private async resolveTarget(
    identityInput: RepositoryBrowserIdentity,
    request: RepositoryBrowseRequest,
    execution: RepositoryBrowseExecution,
  ): Promise<ResolvedTarget> {
    const identity = validateIdentity(identityInput);
    assertCredentialScope(identity, execution.credentials);
    const repositoryPath = normalizeRepositoryPath(request.path ?? "/");
    const requestedRevision = parseRepositoryRevision(request.revision);
    const requestedPegRevision = parseRepositoryRevision(request.pegRevision, requestedRevision);
    let headRevision: number | undefined;
    if (requestedRevision === "HEAD" || requestedPegRevision === "HEAD") {
      const rootResult = await this.runner.run(
        [
          "info",
          "--xml",
          "--revision",
          "HEAD",
          "--non-interactive",
          "--",
          formatPegTarget(identity.repositoryRoot, "HEAD"),
        ],
        runOptions(execution, this.timeoutMs, 4 * 1024 * 1024),
      );
      const rootInfo = parseRepositoryBrowserInfoXml(rootResult.stdout);
      verifyInfoIdentity(identity, rootInfo);
      headRevision = rootInfo.revision;
    }
    const revision = requestedRevision === "HEAD" ? headRevision! : requestedRevision;
    const pegRevision = requestedPegRevision === "HEAD" ? headRevision! : requestedPegRevision;
    const targetUrl = buildRepositoryUrl(identity.repositoryRoot, repositoryPath);
    const infoResult = await this.runner.run(
      [
        "info",
        "--xml",
        "--revision",
        String(revision),
        "--non-interactive",
        "--",
        formatPegTarget(targetUrl, pegRevision),
      ],
      runOptions(execution, this.timeoutMs, 4 * 1024 * 1024),
    );
    const info = parseRepositoryBrowserInfoXml(infoResult.stdout);
    verifyInfoIdentity(identity, info);
    return { identity, path: repositoryPath, targetUrl, revision, pegRevision, info };
  }
}
