import { randomUUID } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";

export const REMOTE_QA_STALE_TTL_MS = 24 * 60 * 60 * 1_000;
export const REMOTE_QA_REAP_LIMIT = 20;

const REMOTE_QA_NAMESPACE_PATTERN =
  /^svn-tree-workbench-qa-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-([0-9a-f]{8})$/u;

const listParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: true,
});

export interface RemoteQaListEntry {
  kind: string;
  name: string;
  committedAt: string;
}

export interface RemoteQaCommandResult {
  stdout: string;
}

export type RemoteQaCommandRunner = (args: string[]) => Promise<RemoteQaCommandResult>;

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

function compactUtcTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new Error("Remote QA namespace timestamp is invalid.");
  return date.toISOString().replace(/[^0-9]/gu, "").slice(0, 14);
}

function namespaceCreatedAt(name: string): number | undefined {
  const match = REMOTE_QA_NAMESPACE_PATTERN.exec(name);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  const isoTimestamp = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const timestamp = Date.parse(isoTimestamp);
  if (!Number.isFinite(timestamp) || compactUtcTimestamp(new Date(timestamp)) !== `${year}${month}${day}${hour}${minute}${second}`) {
    return undefined;
  }
  return timestamp;
}

function svnCommittedAt(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/u.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, fraction = ""] = match;
  const timestamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(fraction.padEnd(3, "0").slice(0, 3)),
  );
  const parsed = new Date(timestamp);
  if (
    parsed.getUTCFullYear() !== Number(year)
    || parsed.getUTCMonth() + 1 !== Number(month)
    || parsed.getUTCDate() !== Number(day)
    || parsed.getUTCHours() !== Number(hour)
    || parsed.getUTCMinutes() !== Number(minute)
    || parsed.getUTCSeconds() !== Number(second)
  ) {
    return undefined;
  }
  return timestamp;
}

function normalizedRemoteRoot(remoteRoot: string): string {
  if (remoteRoot !== remoteRoot.trim()) throw new Error("Remote QA root must not contain surrounding whitespace.");
  const normalized = remoteRoot.replace(/\/+$/u, "");
  if (!normalized) throw new Error("Remote QA root is required.");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("Remote QA root must be an absolute URL.");
  }
  if (parsed.search || parsed.hash) throw new Error("Remote QA root must not contain a query or fragment.");
  return normalized;
}

export function createRemoteQaNamespaceName(
  now = new Date(),
  entropy = randomUUID().slice(0, 8),
): string {
  if (!/^[0-9a-f]{8}$/u.test(entropy)) {
    throw new Error("Remote QA namespace entropy must contain exactly eight lowercase hexadecimal characters.");
  }
  return `svn-tree-workbench-qa-${compactUtcTimestamp(now)}-${entropy}`;
}

export function parseRemoteQaListXml(xml: string): RemoteQaListEntry[] {
  if (XMLValidator.validate(xml) !== true) throw new Error("Remote QA namespace listing returned malformed XML.");
  const document = listParser.parse(xml) as Record<string, any>;
  const list = document.lists?.list;
  if (!list || (Array.isArray(list) && list.length !== 1)) {
    throw new Error("Remote QA namespace listing did not contain exactly one root.");
  }
  const rootList = Array.isArray(list) ? list[0] : list;
  const entries = asArray(rootList?.entry).map((entry) => ({
    kind: textValue(entry?.kind),
    name: textValue(entry?.name),
    committedAt: textValue(entry?.commit?.date),
  }));
  const names = new Set<string>();
  for (const entry of entries) {
    if (names.has(entry.name)) throw new Error("Remote QA namespace listing contained a duplicate entry.");
    names.add(entry.name);
  }
  return entries;
}

export function selectStaleRemoteQaNamespaces(
  entries: readonly RemoteQaListEntry[],
  nowMs: number,
): string[] {
  if (!Number.isFinite(nowMs)) throw new Error("Remote QA reaper clock is invalid.");
  const cutoff = nowMs - REMOTE_QA_STALE_TTL_MS;
  return entries
    .filter((entry) => {
      if (entry.kind !== "dir") return false;
      const createdAt = namespaceCreatedAt(entry.name);
      const committedAt = svnCommittedAt(entry.committedAt);
      return createdAt !== undefined
        && createdAt <= cutoff
        && committedAt !== undefined
        && committedAt <= cutoff;
    })
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

async function listRemoteQaEntries(
  remoteRoot: string,
  run: RemoteQaCommandRunner,
): Promise<RemoteQaListEntry[]> {
  const result = await run([
    "list",
    "--xml",
    "--depth",
    "immediates",
    "--revision",
    "HEAD",
    "--non-interactive",
    "--",
    remoteRoot,
  ]);
  return parseRemoteQaListXml(result.stdout);
}

export async function reapStaleRemoteQaNamespaces(options: {
  remoteRoot: string;
  run: RemoteQaCommandRunner;
  nowMs?: number;
}): Promise<string[]> {
  const remoteRoot = normalizedRemoteRoot(options.remoteRoot);
  const exactUrl = (await options.run([
    "info",
    "--show-item",
    "url",
    "--non-interactive",
    "--",
    remoteRoot,
  ])).stdout.trim().replace(/\/+$/u, "");
  if (exactUrl !== remoteRoot) throw new Error("Remote QA root resolved to an unexpected target.");

  const staleNamespaces = selectStaleRemoteQaNamespaces(
    await listRemoteQaEntries(remoteRoot, options.run),
    options.nowMs ?? Date.now(),
  );
  if (staleNamespaces.length > REMOTE_QA_REAP_LIMIT) {
    throw new Error(`Remote QA reaper found more than ${REMOTE_QA_REAP_LIMIT} stale namespaces; no deletion was attempted.`);
  }

  for (const namespace of staleNamespaces) {
    const namespaceUrl = `${remoteRoot}/${namespace}`;
    try {
      await options.run([
        "delete",
        "-m",
        `SVN Tree Workbench stale remote QA cleanup: ${namespace}`,
        "--non-interactive",
        "--",
        namespaceUrl,
      ]);
    } catch (error) {
      const remaining = await listRemoteQaEntries(remoteRoot, options.run);
      if (remaining.some((entry) => entry.name === namespace)) throw error;
    }
  }
  return staleNamespaces;
}
