import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  invalidateLocalStatusScans,
  localStatusArgs,
  runLocalStatusScan,
} from "../../server/src/local-status-scan.js";
import { LOCAL_STATUS_TIMEOUT_MS } from "../../server/src/status-limits.js";
import type { RunSvnOptions, SvnRunResult, SvnRunnerClient } from "../../server/src/svn-runner.js";

interface PendingRun {
  args: readonly string[];
  options: RunSvnOptions;
  resolve: (result: SvnRunResult) => void;
  reject: (error: unknown) => void;
}

function deferredRunner() {
  const runs: PendingRun[] = [];
  const runner: SvnRunnerClient = {
    executable: "svn",
    run(args, options = {}) {
      return new Promise<SvnRunResult>((resolve, reject) => {
        runs.push({ args, options, resolve, reject });
      });
    },
  };
  return { runner, runs };
}

const scope = path.resolve("wc-root");
const result = (stdout: string): SvnRunResult => ({ stdout, stderr: "", exitCode: 0 });

describe("shared local status scan", () => {
  it("runs one plain local status for concurrent requests of the same scope", async () => {
    const { runner, runs } = deferredRunner();
    const first = runLocalStatusScan(runner, scope, { cwd: scope });
    const second = runLocalStatusScan(runner, scope, { cwd: path.dirname(scope) });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.args).toEqual(localStatusArgs(scope));
    expect(runs[0]!.args).toEqual(["status", "--xml", "--ignore-externals", "--non-interactive", "--", scope]);
    expect(runs[0]!.options.timeoutMs).toBe(LOCAL_STATUS_TIMEOUT_MS);
    expect(runs[0]!.options.credentials).toBeUndefined();
    runs[0]!.resolve(result("<status/>"));
    await expect(first).resolves.toEqual(result("<status/>"));
    await expect(second).resolves.toEqual(result("<status/>"));
  });

  it("starts a new scan once the previous one has settled", async () => {
    const { runner, runs } = deferredRunner();
    const first = runLocalStatusScan(runner, scope, { cwd: scope });
    runs[0]!.resolve(result("one"));
    await first;
    const second = runLocalStatusScan(runner, scope, { cwd: scope });
    expect(runs).toHaveLength(2);
    runs[1]!.resolve(result("two"));
    await expect(second).resolves.toEqual(result("two"));
  });

  it("never shares a scan that started before a write or job", async () => {
    const { runner, runs } = deferredRunner();
    const before = runLocalStatusScan(runner, scope, { cwd: scope });
    invalidateLocalStatusScans();
    const after = runLocalStatusScan(runner, scope, { cwd: scope });
    expect(runs).toHaveLength(2);
    runs[0]!.resolve(result("before"));
    runs[1]!.resolve(result("after"));
    await expect(before).resolves.toEqual(result("before"));
    await expect(after).resolves.toEqual(result("after"));
  });

  it("keeps scans of different scopes and runners apart", () => {
    const { runner, runs } = deferredRunner();
    const other = deferredRunner();
    void runLocalStatusScan(runner, scope, { cwd: scope });
    void runLocalStatusScan(runner, path.join(scope, "child"), { cwd: scope });
    void runLocalStatusScan(other.runner, scope, { cwd: scope });
    expect(runs).toHaveLength(2);
    expect(other.runs).toHaveLength(1);
  });

  it("stops the shared process only after every waiting caller has cancelled", async () => {
    const { runner, runs } = deferredRunner();
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = runLocalStatusScan(runner, scope, { cwd: scope, signal: firstController.signal });
    const second = runLocalStatusScan(runner, scope, { cwd: scope, signal: secondController.signal });
    const processSignal = runs[0]!.options.signal!;

    firstController.abort();
    await expect(first).rejects.toThrow(/cancelled/);
    expect(processSignal.aborted).toBe(false);

    secondController.abort();
    await expect(second).rejects.toThrow(/cancelled/);
    expect(processSignal.aborted).toBe(true);

    // A cancelled scan is never joined: the next request starts its own.
    void runLocalStatusScan(runner, scope, { cwd: scope });
    expect(runs).toHaveLength(2);
  });

  it("passes one failure to every waiting caller and does not keep it", async () => {
    const { runner, runs } = deferredRunner();
    const first = runLocalStatusScan(runner, scope, { cwd: scope });
    const second = runLocalStatusScan(runner, scope, { cwd: scope });
    runs[0]!.reject(new Error("E155007"));
    await expect(first).rejects.toThrow("E155007");
    await expect(second).rejects.toThrow("E155007");
    void runLocalStatusScan(runner, scope, { cwd: scope });
    expect(runs).toHaveLength(2);
  });

  it("rejects an already cancelled request without starting SVN", async () => {
    const { runner, runs } = deferredRunner();
    const controller = new AbortController();
    controller.abort();
    await expect(runLocalStatusScan(runner, scope, { cwd: scope, signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(runs).toHaveLength(0);
  });
});
