import path from "node:path";
import { compareCaseInsensitiveText } from "./text-sort.js";
import type { StatusItem, StatusSnapshot } from "./types.js";

// The agent-facing status result. The GUI keeps the full snapshot and tree;
// an agent gets counts, a one-level folder breakdown and one page of items,
// so a working copy with tens of thousands of changes stays readable.

export const DEFAULT_AGENT_STATUS_LIMIT = 100;
export const MAX_AGENT_STATUS_LIMIT = 1_000;
export const MAX_AGENT_STATUS_DIRECTORIES = 100;

export interface AgentStatusOptions {
  /** Scope-relative (or absolute, inside the scope) directory or file. Empty or "." means the whole scope. */
  under?: string | undefined;
  /** Keep only items whose status is one of these (e.g. "modified", "unversioned"). */
  statuses?: readonly string[] | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface AgentStatusItem {
  path: string;
  status: string;
  propertyStatus?: string;
  propertiesOnly?: true;
  isDirectory?: true;
  treeConflicted?: true;
  copied?: true;
  movedFrom?: string;
  movedTo?: string;
  conflictArtifacts?: string[];
  lock?: StatusItem["lock"];
}

export interface AgentStatusResult {
  info: StatusSnapshot["info"];
  generatedAt: string;
  hash: string;
  totalCount: number;
  filter: { under: string; statuses?: string[] };
  matchedCount: number;
  counts: Record<string, number>;
  directories: Array<{ path: string; count: number }>;
  directoryCount: number;
  directItemCount: number;
  offset: number;
  limit: number;
  items: AgentStatusItem[];
  nextOffset?: number;
  unversionedExpansionIssues?: StatusSnapshot["unversionedExpansionIssues"];
}

function normalizeUnder(scopePath: string, under: string | undefined): string {
  const raw = (under ?? "").trim();
  if (raw === "" || raw === ".") return "";
  let relative = raw;
  if (path.isAbsolute(raw)) {
    relative = path.relative(scopePath, raw);
    if (relative === "") return "";
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`under must be inside the scope ${scopePath}: ${raw}`);
    }
  }
  const parts = relative.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) throw new Error(`under must be inside the scope: ${raw}`);
  return parts.join("/");
}

function compactItem(item: StatusItem): AgentStatusItem {
  return {
    path: item.path,
    status: item.itemStatus,
    ...(item.propertyStatus !== "none" && item.propertyStatus !== "normal" ? { propertyStatus: item.propertyStatus } : {}),
    ...(item.itemStatus === "modified" && item.contentModified === false ? { propertiesOnly: true as const } : {}),
    ...(item.isDirectory ? { isDirectory: true as const } : {}),
    ...(item.treeConflicted ? { treeConflicted: true as const } : {}),
    ...(item.copied ? { copied: true as const } : {}),
    ...(item.movedFrom ? { movedFrom: item.movedFrom } : {}),
    ...(item.movedTo ? { movedTo: item.movedTo } : {}),
    ...(item.conflictArtifacts?.length ? { conflictArtifacts: item.conflictArtifacts } : {}),
    ...(item.lock ? { lock: item.lock } : {}),
  };
}

export function summarizeStatusForAgent(snapshot: StatusSnapshot, options: AgentStatusOptions = {}): AgentStatusResult {
  const under = normalizeUnder(snapshot.info.scopePath, options.under);
  const underKey = under.toLocaleLowerCase("en-US");
  const statuses = options.statuses?.length ? [...new Set(options.statuses)] : undefined;
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(MAX_AGENT_STATUS_LIMIT, Math.max(0, Math.trunc(options.limit ?? DEFAULT_AGENT_STATUS_LIMIT)));

  const counts: Record<string, number> = {};
  const directories = new Map<string, { path: string; count: number }>();
  let directItemCount = 0;
  const matched: StatusItem[] = [];
  for (const item of snapshot.items) {
    let remainder: string;
    if (under === "") {
      remainder = item.path === "." ? "" : item.path;
    } else {
      const key = item.path.toLocaleLowerCase("en-US");
      if (key === underKey) remainder = "";
      else if (key.startsWith(`${underKey}/`)) remainder = item.path.slice(under.length + 1);
      else continue;
    }
    if (statuses && !statuses.includes(item.itemStatus)) continue;
    matched.push(item);
    counts[item.itemStatus] = (counts[item.itemStatus] ?? 0) + 1;
    const slash = remainder.indexOf("/");
    if (remainder === "" || (slash < 0 && !item.isDirectory)) {
      directItemCount += 1;
      continue;
    }
    const segment = slash < 0 ? remainder : remainder.slice(0, slash);
    const directoryPath = item.path.slice(0, item.path.length - remainder.length + segment.length);
    const directoryKey = directoryPath.toLocaleLowerCase("en-US");
    const directory = directories.get(directoryKey);
    if (directory) directory.count += 1;
    else directories.set(directoryKey, { path: directoryPath, count: 1 });
  }

  const rankedDirectories = [...directories.values()]
    .sort((left, right) => right.count - left.count || compareCaseInsensitiveText(left.path, right.path));
  const page = matched.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const issues = snapshot.unversionedExpansionIssues;
  return {
    info: snapshot.info,
    generatedAt: snapshot.generatedAt,
    hash: snapshot.hash,
    totalCount: snapshot.items.length,
    filter: { under: under === "" ? "." : under, ...(statuses ? { statuses } : {}) },
    matchedCount: matched.length,
    counts,
    directories: rankedDirectories.slice(0, MAX_AGENT_STATUS_DIRECTORIES),
    directoryCount: rankedDirectories.length,
    directItemCount,
    offset,
    limit,
    items: page.map(compactItem),
    ...(nextOffset < matched.length ? { nextOffset } : {}),
    ...(issues?.length ? { unversionedExpansionIssues: issues } : {}),
  };
}
