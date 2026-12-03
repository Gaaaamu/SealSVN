import { readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { toRelativeDisplayPath } from "./path-security.js";
import { compareCaseInsensitiveText } from "./text-sort.js";
import type { StatusItem, WorkingCopyInfo } from "./types.js";

const DEFAULT_GLOBAL_IGNORES = [
  "*.o",
  "*.lo",
  "*.la",
  "*.al",
  ".libs",
  "*.so",
  "*.so.[0-9]*",
  "*.a",
  "*.pyc",
  "*.pyo",
  "__pycache__",
];

function tokenizeConfigValue(value: string): string[] {
  return value
    .match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s]+/gu)
    ?.map((token) => {
      const quoted = (token.startsWith('"') && token.endsWith('"'))
        || (token.startsWith("'") && token.endsWith("'"));
      return quoted ? token.slice(1, -1) : token;
    })
    .filter(Boolean) ?? [];
}

export function parseSvnGlobalIgnoresConfig(text: string): string[] {
  let section = "";
  let found = false;
  let value = "";
  let collecting = false;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(trimmed);
    if (sectionMatch) {
      section = sectionMatch[1]!.trim().toLocaleLowerCase("en-US");
      collecting = false;
      continue;
    }
    if (section !== "miscellany") continue;
    const assignment = /^([^=]+)=(.*)$/u.exec(line);
    if (assignment) {
      collecting = assignment[1]!.trim().toLocaleLowerCase("en-US") === "global-ignores";
      if (collecting) {
        found = true;
        value = assignment[2]!.trim();
      }
      continue;
    }
    if (collecting && /^\s/u.test(line)) value = `${value} ${trimmed}`.trim();
  }
  return found ? tokenizeConfigValue(value) : [...DEFAULT_GLOBAL_IGNORES];
}

export async function readSvnClientGlobalIgnores(
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const appData = environment.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  try {
    return parseSvnGlobalIgnoresConfig(await readFile(path.join(appData, "Subversion", "config"), "utf8"));
  } catch {
    return [...DEFAULT_GLOBAL_IGNORES];
  }
}

export function splitSvnGlobalIgnoreProperties(values: readonly string[]): string[] {
  return values.flatMap((value) => value.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean));
}

function globToRegularExpression(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*") {
      source += ".*";
      continue;
    }
    if (character === "?") {
      source += ".";
      continue;
    }
    if (character === "[") {
      const closing = pattern.indexOf("]", index + 1);
      if (closing > index + 1) {
        const body = pattern.slice(index + 1, closing);
        const negated = body.startsWith("!") || body.startsWith("^");
        const content = (negated ? body.slice(1) : body).replaceAll("\\", "\\\\");
        source += `[${negated ? "^" : ""}${content}]`;
        index = closing;
        continue;
      }
    }
    source += character.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
  }
  return new RegExp(`${source}$`, process.platform === "win32" ? "iu" : "u");
}

export function matchesSvnGlobalIgnore(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    try {
      return globToRegularExpression(pattern).test(name);
    } catch {
      return name === pattern;
    }
  });
}

function unversionedItem(
  info: WorkingCopyInfo,
  absolutePath: string,
  name: string,
  isDirectory: boolean,
): StatusItem {
  return {
    path: toRelativeDisplayPath(info.scopePath, absolutePath),
    absolutePath,
    name,
    itemStatus: "unversioned",
    propertyStatus: "none",
    isVersioned: false,
    isDirectory,
    treeConflicted: false,
  };
}

export class UnversionedExpansionLimitError extends Error {
  constructor(readonly maximumItems: number) {
    super(`Unversioned directory expansion exceeded the safety limit (${maximumItems} items).`);
    this.name = "UnversionedExpansionLimitError";
  }
}

export async function enumerateUnversionedDescendants(
  root: StatusItem,
  info: WorkingCopyInfo,
  globalIgnorePatterns: readonly string[],
  maximumItems: number,
  isUnfollowed: (absolutePath: string) => boolean = () => false,
): Promise<StatusItem[]> {
  if (!root.isDirectory || root.itemStatus !== "unversioned") return [];
  const descendants: StatusItem[] = [];
  const addItem = (item: StatusItem) => {
    descendants.push(item);
    if (descendants.length > maximumItems) {
      throw new UnversionedExpansionLimitError(maximumItems);
    }
  };
  const visitDirectory = async (absoluteDirectory: string, includeDirectory: boolean) => {
    const entries = await readdir(absoluteDirectory, { withFileTypes: true });
    if (entries.some((entry) => entry.name.toLocaleLowerCase("en-US") === ".svn")) return;
    if (includeDirectory) {
      addItem(unversionedItem(info, absoluteDirectory, path.basename(absoluteDirectory), true));
    }
    entries.sort((left, right) => compareCaseInsensitiveText(left.name, right.name));
    for (const entry of entries) {
      if (entry.name.toLocaleLowerCase("en-US") === ".svn") continue;
      if (matchesSvnGlobalIgnore(entry.name, globalIgnorePatterns)) continue;
      if (entry.isSymbolicLink()) continue;
      const absolutePath = path.join(absoluteDirectory, entry.name);
      if (isUnfollowed(absolutePath)) continue;
      if (entry.isDirectory()) await visitDirectory(absolutePath, true);
      else if (entry.isFile()) addItem(unversionedItem(info, absolutePath, entry.name, false));
    }
  };
  await visitDirectory(root.absolutePath, false);
  return descendants;
}

function pathDepth(itemPath: string): number {
  return itemPath.replaceAll("\\", "/").split("/").filter(Boolean).length;
}

function isSameOrDescendant(candidate: string, directory: string): boolean {
  const normalizedCandidate = candidate.replaceAll("\\", "/");
  const normalizedDirectory = directory.replaceAll("\\", "/").replace(/\/+$/u, "");
  const left = process.platform === "win32" ? normalizedCandidate.toLocaleLowerCase("en-US") : normalizedCandidate;
  const right = process.platform === "win32" ? normalizedDirectory.toLocaleLowerCase("en-US") : normalizedDirectory;
  return left === right || left.startsWith(`${right}/`);
}

export function effectiveUnversionedAddItems(
  items: readonly StatusItem[],
  selectedPaths: readonly string[],
): StatusItem[] {
  const byPath = new Map(items.map((item) => [item.path, item]));
  const selected = selectedPaths.map((selectedPath) => {
    const item = byPath.get(selectedPath);
    if (!item) throw new Error(`Selected path is no longer present in SVN status: ${selectedPath}`);
    if (item.itemStatus !== "unversioned") throw new Error(`Only unversioned paths can be added: ${selectedPath}`);
    return item;
  });
  const explicitDirectories = selected.filter((item) => item.isDirectory);
  const included = new Map<string, StatusItem>();
  for (const item of items) {
    if (item.itemStatus !== "unversioned") continue;
    if (selected.some((candidate) => candidate.path === item.path)
      || explicitDirectories.some((directory) => isSameOrDescendant(item.path, directory.path))) {
      included.set(item.path, item);
    }
  }
  for (const item of [...included.values()]) {
    let parentPath = item.path.replaceAll("\\", "/");
    while (parentPath.includes("/")) {
      parentPath = parentPath.slice(0, parentPath.lastIndexOf("/"));
      const parent = byPath.get(parentPath);
      if (parent?.itemStatus === "unversioned" && parent.isDirectory) included.set(parent.path, parent);
    }
  }
  return [...included.values()].sort((left, right) => {
    const depth = pathDepth(left.path) - pathDepth(right.path);
    if (depth !== 0) return depth;
    if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
    return compareCaseInsensitiveText(left.path, right.path);
  });
}

export function groupUnversionedAddItemsByDepth(items: readonly StatusItem[]): StatusItem[][] {
  const groups = new Map<number, StatusItem[]>();
  for (const item of items) {
    const depth = pathDepth(item.path);
    const group = groups.get(depth) ?? [];
    group.push(item);
    groups.set(depth, group);
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, group]) => group.sort((left, right) => {
      if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
      return compareCaseInsensitiveText(left.path, right.path);
    }));
}
