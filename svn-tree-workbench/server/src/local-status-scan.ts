import path from "node:path";
import { toSvnPathArgument } from "./path-security.js";
import { LOCAL_STATUS_TIMEOUT_MS, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "./status-limits.js";
import { SvnCommandError, type SvnRunResult, type SvnRunnerClient } from "./svn-runner.js";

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
