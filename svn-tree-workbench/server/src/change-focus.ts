import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isNativePathInside } from "./path-security.js";
import { workingCopyRegistryId } from "./working-copy-registry.js";

/**
 * Folders the user chose not to follow in the Changes view, per working copy.
 * A local view setting only: it never touches SVN, is never shared with the
 * team, and is not applied to operations or Agent tools, which keep seeing the
 * full status. Paths are stored relative to the working-copy root with `/`.
 */

const MAX_UNFOLLOWED_PATHS = 200;

export function defaultChangeFocusDirectory(): string {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  if (stateOverride) return path.join(path.resolve(stateOverride), "change-focus");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "SVN Tree Workbench", "change-focus");
}

function normalizeStoredPath(value: string): string | undefined {
  const normalized = value.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "");
  if (!normalized || /[\0\r\n]/u.test(normalized)) return undefined;
  if (normalized.split("/").some((part) => !part || part === "." || part === "..")) return undefined;
  return normalized;
}

function pathKey(value: string): string {
  return process.platform === "win32" ? value.toLocaleLowerCase("en-US") : value;
}

function parsePaths(value: unknown): string[] {
  const candidates = value && typeof value === "object" && Array.isArray((value as { unfollowed?: unknown }).unfollowed)
    ? (value as { unfollowed: unknown[] }).unfollowed
    : [];
  const unique = new Map<string, string>();
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const normalized = normalizeStoredPath(candidate);
    if (normalized && !unique.has(pathKey(normalized))) unique.set(pathKey(normalized), normalized);
  }
  return [...unique.values()].slice(0, MAX_UNFOLLOWED_PATHS);
}

export class ChangeFocusStore {
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly directory = defaultChangeFocusDirectory()) {}

  /** Root-relative unfollowed folders of one working copy, sorted. */
  async unfollowed(workingCopyRoot: string): Promise<string[]> {
    await this.pendingWrite;
    try {
      return parsePaths(JSON.parse(await readFile(this.filePath(workingCopyRoot), "utf8")) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return [];
      throw error;
    }
  }

  /** Absolute forms, for filtering status and skipping the unversioned walk. */
  async unfollowedAbsolutePaths(workingCopyRoot: string): Promise<string[]> {
    return (await this.unfollowed(workingCopyRoot)).map((relative) => path.join(workingCopyRoot, ...relative.split("/")));
  }

  /** Stops following `absolutePath`, which must lie strictly inside the root. */
  async unfollow(workingCopyRoot: string, absolutePath: string): Promise<string[]> {
    const resolved = path.resolve(absolutePath);
    if (!isNativePathInside(workingCopyRoot, resolved) || pathKey(path.resolve(workingCopyRoot)) === pathKey(resolved)) {
      throw new Error("Only a folder inside the working copy can be left out of the Changes view.");
    }
    const relative = normalizeStoredPath(path.relative(workingCopyRoot, resolved));
    if (!relative) throw new Error("Folder path is invalid.");
    return this.update(workingCopyRoot, (current) => {
      if (current.some((existing) => pathKey(existing) === pathKey(relative))) return current;
      if (current.length >= MAX_UNFOLLOWED_PATHS) throw new Error(`At most ${MAX_UNFOLLOWED_PATHS} folders can be left out.`);
      return [...current, relative];
    });
  }

  async follow(workingCopyRoot: string, relativePath: string): Promise<string[]> {
    const relative = normalizeStoredPath(relativePath);
    if (!relative) throw new Error("Folder path is invalid.");
    return this.update(workingCopyRoot, (current) => current.filter((existing) => pathKey(existing) !== pathKey(relative)));
  }

  private filePath(workingCopyRoot: string): string {
    return path.join(this.directory, `${workingCopyRegistryId(workingCopyRoot)}.json`);
  }

  private update(workingCopyRoot: string, change: (current: string[]) => string[]): Promise<string[]> {
    const run = this.pendingWrite.then(async () => {
      let current: string[] = [];
      try {
        current = parsePaths(JSON.parse(await readFile(this.filePath(workingCopyRoot), "utf8")) as unknown);
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      const next = change(current).sort((left, right) => left.localeCompare(right, "en-US", { sensitivity: "base" }));
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const target = this.filePath(workingCopyRoot);
      const temporary = path.join(this.directory, `.${path.basename(target)}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, `${JSON.stringify({ unfollowed: next }, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
        await rename(temporary, target);
      } catch (error) {
        await unlink(temporary).catch(() => undefined);
        throw error;
      }
      return next;
    });
    this.pendingWrite = run.then(() => undefined, () => undefined);
    return run;
  }
}
