import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isNativePathInside, resolvePathWithin } from "./path-security.js";
import type { WorkingCopyInfo } from "./types.js";
import { windowsSystemRoot } from "./windows-powershell.js";

export interface ExplorerTarget {
  path: string;
  select: boolean;
  usedParent: boolean;
}

/** Resolve only local nodes in this session. Missing entries reveal an existing parent. */
export async function resolveExplorerTarget(info: WorkingCopyInfo, reference: string): Promise<ExplorerTarget> {
  const requested = await resolvePathWithin(reference, info.scopePath, info.workingCopyRoot);
  const segments = path.relative(info.scopePath, requested).split(/[\\/]/);
  if (segments.some((segment) => segment.toLowerCase().replace(/[. ]+$/u, "") === ".svn" || segment.includes(":"))) {
    throw new Error("This local path cannot be opened in File Explorer.");
  }
  let target = requested;
  while (true) {
    const details = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (details) {
      const canonical = await realpath(target);
      if (path.relative(await realpath(info.workingCopyRoot), canonical).split(/[\\/]/).some((segment) => segment.toLowerCase() === ".svn")) {
        throw new Error("SVN administration paths cannot be opened here.");
      }
      // Recheck immediately before returning the native target, including junctions.
      await resolvePathWithin(target, info.scopePath, info.workingCopyRoot);
      return { path: target, select: !details.isDirectory(), usedParent: target !== requested };
    }
    const parent = path.dirname(target);
    if (parent === target || !isNativePathInside(info.scopePath, parent)) {
      throw new Error("No existing parent remains in the active working-copy scope.");
    }
    target = parent;
  }
}

export interface ExplorerLaunch {
  file: string;
  args: string[];
  options: { shell: false; windowsHide: false; windowsVerbatimArguments: true; stdio: "ignore"; detached: true };
}

/**
 * Explorer's window inherits the launching process's STARTUPINFO show state.
 * A helper started with windowsHide (SW_HIDE) creates an invisible Explorer
 * window, so Explorer itself is started with the default show state. It is a
 * GUI-subsystem process, therefore no console window appears.
 */
export function explorerLaunch(target: ExplorerTarget, environment: Readonly<Record<string, string | undefined>> = process.env): ExplorerLaunch {
  const native = path.win32.normalize(target.path);
  // Quotes and control characters cannot occur in a Windows file name; reject
  // them so the single verbatim argument cannot be split or re-interpreted.
  if (!path.win32.isAbsolute(native) || !/^(?:[A-Za-z]:\\|\\\\(?![?.]\\)[^\\]+\\[^\\]+)/u.test(native) || /["\u0000-\u001f]/u.test(native)) {
    throw new Error("File Explorer target must be an absolute local path.");
  }
  // A trailing backslash before the closing quote would escape it.
  const quoted = native.endsWith("\\") ? (/^[A-Za-z]:\\$/u.test(native) ? native : `"${native.replace(/\\+$/u, "")}"`) : `"${native}"`;
  return {
    file: path.win32.join(windowsSystemRoot(environment), "explorer.exe"),
    args: [target.select ? `/select,${quoted}` : quoted],
    options: { shell: false, windowsHide: false, windowsVerbatimArguments: true, stdio: "ignore", detached: true },
  };
}

/** Fixed native operation; the validated path is the only argument, never shell command text. */
export function openInFileExplorer(target: ExplorerTarget): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("File Explorer is unavailable on this platform."));
  let launch: ExplorerLaunch;
  try { launch = explorerLaunch(target); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const child = spawn(launch.file, launch.args, launch.options);
    // explorer.exe reports a non-zero exit code even after opening the window;
    // only a failed process start is an error.
    child.once("error", () => reject(new Error("Unable to open File Explorer.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}
