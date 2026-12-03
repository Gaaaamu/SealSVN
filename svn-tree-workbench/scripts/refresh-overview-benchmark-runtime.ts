import { performance } from "node:perf_hooks";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../server/src/svn-runner.js";
import { SvnService } from "../server/src/svn-service.js";

class InstrumentedSvnRunner extends SvnRunner {
  readonly calls: Array<{ command: string; durationMs: number }> = [];

  override async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    const startedAt = performance.now();
    try {
      return await super.run(args, options);
    } finally {
      this.calls.push({ command: args[0] ?? "unknown", durationMs: performance.now() - startedAt });
    }
  }
}

export interface RefreshOverviewBenchmarkSample {
  wallClockMs: number;
  childProcessCount: number;
  childProcessMs: number;
  infoProcessCount: number;
  statusProcessCount: number;
  ownerCount: number;
}

export async function measureRefreshOverview(
  svn: string,
  scopePath: string,
  includeExternals: boolean,
): Promise<RefreshOverviewBenchmarkSample> {
  const runner = new InstrumentedSvnRunner(svn);
  const service = new SvnService(runner);
  const startedAt = performance.now();
  const overview = await service.refreshOverview(scopePath, { includeExternals });
  const wallClockMs = performance.now() - startedAt;
  const infoProcessCount = runner.calls.filter((call) => call.command === "info").length;
  const statusProcessCount = runner.calls.filter((call) => call.command === "status").length;
  return {
    wallClockMs,
    childProcessCount: runner.calls.length,
    childProcessMs: runner.calls.reduce((total, call) => total + call.durationMs, 0),
    infoProcessCount,
    statusProcessCount,
    ownerCount: overview.repository.snapshot?.groups.length ?? 0,
  };
}
