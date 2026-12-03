import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build, stop as stopEsbuild } from "esbuild";
import {
  createIsolatedSvnBenchmarkFixture,
  RELEASE_BENCHMARK_FIXTURE,
} from "./release-benchmark-fixtures.mjs";
import { runBenchmarkCli, summarizeSamples } from "./benchmark-utils.mjs";
import { runIncomingVirtualBenchmark } from "./run-incoming-virtual-benchmark.mjs";

export { summarizeSamples } from "./benchmark-utils.mjs";

const execFileAsync = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptPath), "..");
const DEFAULT_RUNS = 3;

async function run(command, args, cwd) {
  await execFileAsync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
    shell: false,
  });
}

async function commandOutput(command, args) {
  const result = await execFileAsync(command, args, {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
    shell: false,
  });
  return result.stdout.trim();
}

async function resolveExecutable(command) {
  if (path.isAbsolute(command)) return command;
  const lookupCommand = process.platform === "win32" ? "where.exe" : "which";
  const resolved = (await commandOutput(lookupCommand, [command]))
    .split(/\r?\n/u)
    .map((candidate) => candidate.trim())
    .find(Boolean);
  if (!resolved || !path.isAbsolute(resolved)) {
    throw new Error(`Unable to resolve ${command} to an absolute executable path.`);
  }
  return resolved;
}

async function measure(name, runs, operation) {
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    const startedAt = performance.now();
    await operation();
    samples.push(performance.now() - startedAt);
  }
  return [name, summarizeSamples(samples)];
}

async function loadRefreshOverviewBenchmarkRuntime() {
  const outputDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-refresh-overview-benchmark-"));
  const outputFile = path.join(outputDirectory, "runtime.mjs");
  await build({
    entryPoints: [path.join(root, "scripts", "refresh-overview-benchmark-runtime.ts")],
    outfile: outputFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    legalComments: "none",
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
  });
  return {
    runtime: await import(`${pathToFileURL(outputFile).href}?cacheBust=${Date.now()}`),
    cleanup: async () => {
      // The runtime is already loaded; stop the esbuild service so its child
      // process does not outlive the run.
      await stopEsbuild();
      await rm(outputDirectory, { recursive: true, force: true });
    },
  };
}

async function measureRefreshOverviewTopology(name, runs, runtime, svn, fixture, includeExternals) {
  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    samples.push(await runtime.measureRefreshOverview(svn, fixture.workingCopy, includeExternals));
  }
  const processCounts = samples.map((sample) => sample.childProcessCount);
  const infoProcessCounts = samples.map((sample) => sample.infoProcessCount);
  const statusProcessCounts = samples.map((sample) => sample.statusProcessCount);
  const ownerCounts = samples.map((sample) => sample.ownerCount);
  if (new Set(processCounts).size !== 1 || new Set(infoProcessCounts).size !== 1 || new Set(statusProcessCounts).size !== 1 || new Set(ownerCounts).size !== 1) {
    throw new Error(`${name} did not produce stable refresh process counts.`);
  }
  return [name, {
    wallClock: summarizeSamples(samples.map((sample) => sample.wallClockMs)),
    cumulativeChildProcess: summarizeSamples(samples.map((sample) => sample.childProcessMs)),
    childProcessCount: processCounts[0],
    infoProcessCount: infoProcessCounts[0],
    statusProcessCount: statusProcessCounts[0],
    ownerCount: ownerCounts[0],
  }];
}

function parseArguments(argv) {
  let outputPath;
  let runs = DEFAULT_RUNS;
  let enforceContracts = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--output") {
      outputPath = argv[++index];
      if (!outputPath) throw new Error("--output requires a JSON file path.");
      continue;
    }
    if (argument === "--runs") {
      const rawRuns = argv[++index];
      if (!/^\d+$/u.test(rawRuns ?? "")) throw new Error("--runs must be a positive integer.");
      runs = Number(rawRuns);
      if (!Number.isSafeInteger(runs) || runs < 1 || runs > 20) {
        throw new Error("--runs must be between 1 and 20.");
      }
      continue;
    }
    if (argument === "--enforce") {
      enforceContracts = true;
      continue;
    }
    throw new Error(`Unknown benchmark argument: ${argument}`);
  }
  return { outputPath, runs, enforceContracts };
}

export async function runReleaseBenchmarks({
  svn = process.env.SVN_TREE_WORKBENCH_SVN ?? "svn",
  svnadmin = process.env.SVN_TREE_WORKBENCH_SVNADMIN ?? "svnadmin",
  runs = DEFAULT_RUNS,
  enforceContracts = false,
} = {}) {
  const serviceSvn = await resolveExecutable(svn);
  const fixture = await createIsolatedSvnBenchmarkFixture({ svn, svnadmin });
  let nestedFixture;
  let runtime;
  try {
    nestedFixture = await createIsolatedSvnBenchmarkFixture({
      svn,
      svnadmin,
      topLevelExternalCount: 1,
      nestedExternalCount: 1,
    });
    runtime = await loadRefreshOverviewBenchmarkRuntime();
    const samples = Object.fromEntries(await Promise.all([
      measure("localStatus", runs, () => run(svn, ["status", "--xml", "--verbose", "--ignore-externals", fixture.workingCopy], fixture.workingCopy)),
      measure("remoteStatus", runs, () => run(svn, ["status", "--xml", "--show-updates", "--ignore-externals", fixture.workingCopy], fixture.workingCopy)),
      measure("externalStatus", runs, async () => {
        for (let index = 0; index < RELEASE_BENCHMARK_FIXTURE.topLevelExternalCount; index += 1) {
          await run(svn, ["status", "--xml", "--verbose", "--ignore-externals", path.join(fixture.workingCopy, `external-${index}`)], fixture.workingCopy);
        }
      }),
      measure("incomingFixtureProjection", runs, () => {
        const projection = fixture.incomingRecords
          .filter((record) => record.revision % 2 === 0)
          .sort((left, right) => left.path.localeCompare(right.path));
        if (projection.length !== RELEASE_BENCHMARK_FIXTURE.incomingRecordCount / 2) {
          throw new Error("Incoming-record fixture projection is incomplete.");
        }
      }),
    ]));
    const incomingVirtual = await runIncomingVirtualBenchmark({ runs, enforceContracts });
    const refreshOverview = Object.fromEntries(await Promise.all([
      measureRefreshOverviewTopology("noExternals", runs, runtime.runtime, serviceSvn, fixture, false),
      measureRefreshOverviewTopology("fiveExternals", runs, runtime.runtime, serviceSvn, fixture, true),
      measureRefreshOverviewTopology("nestedExternal", runs, runtime.runtime, serviceSvn, nestedFixture, true),
    ]));
    return {
      schemaVersion: 2,
      runs,
      fixture: {
        ...RELEASE_BENCHMARK_FIXTURE,
        externalCandidateCount: fixture.externalCandidates.length,
      },
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        svn: await commandOutput(svn, ["--version", "--quiet"]),
      },
      samples,
      incomingVirtual,
      refreshOverview,
    };
  } finally {
    // Every cleanup runs even if an earlier one fails, so a failed run never
    // leaves a fixture or the esbuild service behind.
    await runtime?.cleanup().catch(() => undefined);
    await nestedFixture?.cleanup().catch(() => undefined);
    await fixture.cleanup();
  }
}

if (path.resolve(process.argv[1] ?? "") === scriptPath) {
  await runBenchmarkCli("Release benchmark", async () => {
    const { outputPath, runs, enforceContracts } = parseArguments(process.argv.slice(2));
    const result = await runReleaseBenchmarks({ runs, enforceContracts });
    const serialized = `${JSON.stringify(result, null, 2)}
`;
    if (outputPath) {
      const resolvedOutputPath = path.resolve(root, outputPath);
      await mkdir(path.dirname(resolvedOutputPath), { recursive: true });
      await writeFile(resolvedOutputPath, serialized, "utf8");
    }
    return serialized;
  });
}
