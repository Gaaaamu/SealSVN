import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isNativePathInside, toRelativeDisplayPath } from "./path-security.js";
import type { WorkingCopyInfo } from "./types.js";

/**
 * find a file that is not in the change list.
 *
 * A clean versioned file never appears in `svn status`, so the only way to
 * select one for Lock, Move, or Rename used to be typing its path from memory.
 * This is a scope-bound browser over the working copy: one directory level per
 * request, so it is on-demand rather than a whole-disk scan.
 *
 * Two boundaries hold it shut. The requested directory is resolved inside the
 * session's scope *and* inside the real working-copy root, and it is re-checked
 * canonically so a symlink or junction cannot walk out. Selecting an entry here
 * grants nothing: every write still resolves and re-validates its own exact
 * paths server-side.
 */

export interface LocalPathEntry {
  /** Scope-relative POSIX path. */
  path: string;
  name: string;
  kind: "file" | "directory";
  isDirectory: boolean;
  /** True for a symbolic link or reparse point, which the picker never enters. */
  isLink: boolean;
  /** Bytes for a regular file; omitted for directories and links. */
  size?: number;
  /** Whether SVN administers this path. */
  versioned: boolean;
  /** True when status reports a pending local change for this path. */
  changed: boolean;
  /** True when SVN ignores this path; no versioned operation can target it. */
  ignored?: boolean;
}

export interface LocalPathListing {
  /** Scope-relative POSIX path of the directory that was listed (`.` at the root). */
  path: string;
  /** True when the listing could not read everything it found. */
  incomplete: boolean;
  /** Entries the listing deliberately left out, with the reason. */
  skipped: Array<{ name: string; reason: "administration" | "unreadable" }>;
  entries: LocalPathEntry[];
}

/** Directories the picker never shows: SVN's own administration. */
const HIDDEN_DIRECTORY_NAMES = new Set([".svn"]);

/**
 * Names that cannot be addressed safely by a relative path. They are reported as
 * skipped rather than silently dropped, so the interface never implies that a
 * directory's contents are complete when they are not.
 */
function unusableNameReason(name: string): "administration" | "unreadable" | undefined {
  if (HIDDEN_DIRECTORY_NAMES.has(name)) return "administration";
  if (name.includes("\0") || name.includes("\r") || name.includes("\n")) return "unreadable";
  return undefined;
}

/**
 * Resolves one picker target inside the scope and the working-copy root.
 *
 * The canonical re-check is what makes this safe to expose: a lexical check
 * alone would accept a path that a junction redirects outside the copy.
 */
export async function resolvePickerDirectory(args: {
  info: WorkingCopyInfo;
  /** Scope-relative POSIX path, or `.` for the scope itself. */
  relativePath: string;
}): Promise<{ absolutePath: string; relativePath: string }> {
  const requested = args.relativePath.trim() === "" ? "." : args.relativePath.trim();
  if (requested.includes("\0") || requested.includes("\r") || requested.includes("\n")) {
    throw new Error("The requested directory contains unsupported control characters.");
  }
  const candidate = path.resolve(args.info.scopePath, requested.replaceAll("/", path.sep));
  if (!isNativePathInside(args.info.scopePath, candidate) || !isNativePathInside(args.info.workingCopyRoot, candidate)) {
    throw new Error(`The requested directory is outside the active working-copy scope: ${requested}`);
  }

  const stats = await lstat(candidate).catch(() => undefined);
  if (!stats) throw new Error(`The requested directory does not exist: ${requested}`);
  // A link is listed as an entry but never entered: its target may be anywhere.
  if (stats.isSymbolicLink()) throw new Error(`The requested path is a link and cannot be browsed: ${requested}`);
  if (!stats.isDirectory()) throw new Error(`The requested path is not a directory: ${requested}`);

  return {
    absolutePath: candidate,
    relativePath: toRelativeDisplayPath(args.info.scopePath, candidate),
  };
}

/**
 * Lists one directory level.
 *
 * `unversionedPaths` and `changedPaths` come from SVN itself: status reports
 * every unversioned and every changed path, so anything else under the scope is
 * versioned and clean — which is exactly the state no other surface can show.
 * `ignoredPaths` is the one group that is neither: SVN administers it by
 * ignoring it, so a lock or a move would fail and the picker says so.
 */
export async function listLocalDirectory(args: {
  info: WorkingCopyInfo;
  relativePath: string;
  unversionedPaths: ReadonlySet<string>;
  changedPaths: ReadonlySet<string>;
  ignoredPaths?: ReadonlySet<string>;
}): Promise<LocalPathListing> {
  const { absolutePath, relativePath } = await resolvePickerDirectory(args);
  let names: string[];
  try {
    names = await readdir(absolutePath);
  } catch {
    throw new Error(`The directory could not be read: ${relativePath}`);
  }

  const entries: LocalPathEntry[] = [];
  const skipped: LocalPathListing["skipped"] = [];
  // Directories first, then names in the locale's order: that is the reading
  // order of every file list the rest of the workbench shows.
  for (const name of names.sort((left, right) => left.localeCompare(right, "en-US"))) {
    const reason = unusableNameReason(name);
    if (reason) {
      skipped.push({ name, reason });
      continue;
    }
    const childPath = path.join(absolutePath, name);
    let stats;
    try {
      stats = await lstat(childPath);
    } catch {
      skipped.push({ name, reason: "unreadable" });
      continue;
    }
    const isLink = stats.isSymbolicLink();
    const isDirectory = !isLink && stats.isDirectory();
    const entryPath = toRelativeDisplayPath(args.info.scopePath, childPath);
    const ignored = args.ignoredPaths?.has(entryPath) === true;
    entries.push({
      path: entryPath,
      name,
      kind: isDirectory ? "directory" : "file",
      isDirectory,
      isLink,
      ...(isLink || !stats.isFile() ? {} : { size: stats.size }),
      // SVN reports what is unversioned and what changed; anything it does not
      // report is versioned and matches BASE.
      versioned: !ignored && !args.unversionedPaths.has(entryPath),
      changed: args.changedPaths.has(entryPath),
      ...(ignored ? { ignored: true } : {}),
    });
  }

  entries.sort((left, right) => (
    left.isDirectory === right.isDirectory
      ? left.name.localeCompare(right.name, "en-US")
      : left.isDirectory ? -1 : 1
  ));

  return {
    path: relativePath,
    // Only unreadable or unusable names make a listing incomplete; a hidden
    // administration directory is a deliberate omission, not a failure.
    incomplete: skipped.some((entry) => entry.reason === "unreadable"),
    skipped,
    entries,
  };
}
