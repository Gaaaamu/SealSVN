import { lstat } from "node:fs/promises";
import path from "node:path";
import { chunkCommandPaths, nativePathKey, nativePathsEqual } from "./operations/shared.js";
import { isNativePathInside, toSvnPathArgument } from "./path-security.js";
import { LOCAL_STATUS_TIMEOUT_MS, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "./status-limits.js";
import { SvnCommandError, type SvnRunResult, type SvnRunnerClient } from "./svn-runner.js";
import type { WorkingCopyInfo } from "./types.js";

/**
 * The plain local scan `svn status --xml --ignore-externals` of one scope.
 *
 * On a large working copy this one command is the whole cost of opening or
 * refreshing: SVN has to stat every versioned file, which takes seconds with a
 * warm file cache and minutes with a cold one. Opening, Refresh, the conflict
 * inventory and the postflight check all ask for exactly this scan, often at
 * the same moment, so concurrent requests for the same scope share one SVN
 * process instead of walking the disk several times in parallel.
 *
 * Sharing never hands out a result older than the request that receives it in
 * any way this server can know about: every write and every operation job
 * calls `invalidateLocalStatusScans()` when it starts and when it ends, and a
 * scan started before that point is never joined afterwards.
 *
 * The scan is local only, so its timeout is a guard against a hung process,
 * not a budget: callers cancel through their signal. The shared process is
 * stopped once every caller waiting on it has cancelled.
 */

interface SharedScan {
  readonly epoch: number;
  readonly controller: AbortController;
  readonly promise: Promise<SvnRunResult>;
  waiters: number;
  settled: boolean;
}

let epoch = 0;
const scansByRunner = new WeakMap<SvnRunnerClient, Map<string, SharedScan>>();

/** A write or job may have changed the working copy: later requests start a new scan. */
export function invalidateLocalStatusScans(): void {
  epoch += 1;
}

function scopeKey(scopePath: string): string {
  const resolved = path.resolve(scopePath);
  return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

function cancelledError(): SvnCommandError {
  return new SvnCommandError("SVN command was cancelled.", null, "");
}

export function localStatusArgs(scopePath: string): string[] {
  return ["status", "--xml", "--ignore-externals", "--non-interactive", "--", toSvnPathArgument(scopePath)];
}

export function runLocalStatusScan(
  runner: SvnRunnerClient,
  scopePath: string,
  options: { cwd: string; signal?: AbortSignal },
): Promise<SvnRunResult> {
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(cancelledError());
  let scans = scansByRunner.get(runner);
  if (!scans) {
    scans = new Map();
    scansByRunner.set(runner, scans);
  }
  const key = scopeKey(scopePath);
  let scan = scans.get(key);
  if (!scan || scan.settled || scan.epoch !== epoch || scan.controller.signal.aborted) {
    const controller = new AbortController();
    const created: SharedScan = {
      epoch,
      controller,
      promise: runner.run(localStatusArgs(scopePath), {
        cwd: options.cwd,
        timeoutMs: LOCAL_STATUS_TIMEOUT_MS,
        maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
        signal: controller.signal,
      }),
      waiters: 0,
      settled: false,
    };
    const owner = scans;
    const forget = () => {
      created.settled = true;
      if (owner.get(key) === created) owner.delete(key);
    };
    created.promise.then(forget, forget);
    scans.set(key, created);
    scan = created;
  }
  const shared = scan;
  const owner = scans;
  shared.waiters += 1;
  return new Promise<SvnRunResult>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      shared.waiters -= 1;
      if (shared.waiters === 0 && !shared.settled) {
        if (owner.get(key) === shared) owner.delete(key);
        shared.controller.abort();
      }
      reject(cancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    shared.promise.then(
      (result) => {
        if (done) return;
        done = true;
        shared.waiters -= 1;
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        if (done) return;
        done = true;
        shared.waiters -= 1;
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Past this many targets one scope scan is cheaper than the narrow commands. */
export const MAX_TARGETED_STATUS_PATHS = 512;

/**
 * Whether a directory between `target` and the working-copy root (the root
 * itself excluded) holds its own `.svn`: an external or a nested checkout.
 * The scope scan never enters those, while a status naming a path inside one
 * would read that other working copy.
 */
async function crossesNestedWorkingCopy(
  workingCopyRoot: string,
  target: string,
  known: Map<string, boolean>,
): Promise<boolean> {
  for (
    let current = path.resolve(target);
    isNativePathInside(workingCopyRoot, current) && !nativePathsEqual(current, workingCopyRoot);
    current = path.dirname(current)
  ) {
    const key = nativePathKey(current);
    let nested = known.get(key);
    if (nested === undefined) {
      nested = await lstat(path.join(current, ".svn")).then(() => true, () => false);
      known.set(key, nested);
    }
    if (nested) return true;
  }
  return false;
}

/**
 * The local status of exact targets, for a caller that reads nothing else of
 * the scope: one operation on a few files must not wait for SVN to stat every
 * file of a large working copy.
 *
 * Each target is read at `depth` (omitted: SVN's own default, the whole
 * subtree, as the scope scan reads it) and every directory from its parent up
 * to the scope at depth empty, so an added, deleted or unversioned ancestor is
 * reported exactly as the scope scan would report it. A path inside an
 * unversioned directory is not reported by SVN at all; its unversioned
 * ancestor is, as in the scope scan.
 *
 * Returns one `svn status --xml` document per command, or `undefined` when the
 * narrow commands cannot stand in for the scope scan (a default-depth target
 * that is the scope itself, a path in an external or nested checkout, a path
 * SVN refuses, too many targets); the caller then runs the scope scan.
 */
export async function runTargetedStatusScan(
  runner: SvnRunnerClient,
  info: WorkingCopyInfo,
  absoluteTargets: readonly string[],
  options: { signal?: AbortSignal; depth?: "empty" | "immediates" } = {},
): Promise<string[] | undefined> {
  const { signal, depth } = options;
  if (!absoluteTargets.length || absoluteTargets.length > MAX_TARGETED_STATUS_PATHS) return undefined;
  const targets = new Map<string, string>();
  for (const target of absoluteTargets) {
    const resolved = path.resolve(target);
    if (!isNativePathInside(info.scopePath, resolved)) return undefined;
    if (!depth && nativePathsEqual(resolved, info.scopePath)) return undefined;
    targets.set(nativePathKey(resolved), resolved);
  }
  const known = new Map<string, boolean>();
  const ancestors = new Map<string, string>();
  for (const target of targets.values()) {
    if (await crossesNestedWorkingCopy(info.workingCopyRoot, target, known)) return undefined;
    for (
      let parent = path.dirname(target);
      isNativePathInside(info.scopePath, parent);
      parent = path.dirname(parent)
    ) {
      const key = nativePathKey(parent);
      if (!targets.has(key)) ancestors.set(key, parent);
      if (nativePathsEqual(parent, info.scopePath)) break;
    }
  }

  const commands = [
    ...chunkCommandPaths([...targets.values()]).map((chunk) => ({ depth, chunk })),
    ...chunkCommandPaths([...ancestors.values()]).map((chunk) => ({ depth: "empty" as const, chunk })),
  ];
  const outputs: string[] = [];
  try {
    for (const command of commands) {
      const result = await runner.run(
        [
          "status",
          "--xml",
          "--ignore-externals",
          ...(command.depth ? ["--depth", command.depth] : []),
          "--non-interactive",
          "--",
          ...command.chunk.map(toSvnPathArgument),
        ],
        {
          cwd: info.scopePath,
          timeoutMs: LOCAL_STATUS_TIMEOUT_MS,
          maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
          ...(signal ? { signal } : {}),
        },
      );
      outputs.push(result.stdout);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
  return outputs;
}
