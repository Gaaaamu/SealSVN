import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * deterministic contracts and wall-clock benchmarks stay apart.
 *
 * The checklist gate is that timing results must not replace real counters, and
 * that a suggested feedback target must never be written up as a measured one.
 * This test defends both halves: it fails if a timing assertion appears in the
 * ordinary suite, and it fails if the benchmark document stops claiming the
 * split the code relies on.
 */
async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

/** Every test file the ordinary suite runs. */
async function suiteFiles(): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const roots = ["tests", "ui/tests"];
  const files: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "support" || entry.name === "setup") continue;
        await walk(full);
      } else if (/\.test\.(ts|tsx|mjs)$/u.test(entry.name)) {
        files.push(full);
      }
    }
  };
  for (const root of roots) await walk(root);
  return files;
}

describe("deterministic metrics stay separate from timing benchmarks", () => {
  it("keeps wall-clock assertions out of the ordinary suite", async () => {
    const files = await suiteFiles();
    expect(files.length).toBeGreaterThan(150);

    // The one exception is a lifecycle envelope, not a performance budget; it
    // is recorded here by name so a second one cannot be added quietly.
    const allowed = new Set(["tests/unit/automation-runner.test.ts"]);
    const timingAssertions: string[] = [];
    for (const file of files) {
      const relative = file.split(path.sep).join("/");
      const text = await source(file);
      // A timing assertion compares an elapsed duration. Byte counts, indices,
      // item counts and memory footprints are deterministic and stay allowed.
      if (/expect\(Date\.now\(\)\s*-\s*\w+\)\.toBeLessThan/u.test(text) && !allowed.has(relative)) {
        timingAssertions.push(relative);
      }
      if (/expect\(performance\.now\(\)\s*-\s*\w+\)/u.test(text) && !allowed.has(relative)) {
        timingAssertions.push(relative);
      }
    }
    expect(timingAssertions).toEqual([]);
  });

  it("keeps the lifecycle envelope that is allowed documented as one", async () => {
    const runner = await source("tests/unit/automation-runner.test.ts");

    // The 6 s envelope exists to absorb a cold PowerShell launch while proving
    // the runner settles on script-host exit; the copy says so.
    expect(runner).toMatch(/expect\(Date\.now\(\) - startedAt\)\.toBeLessThan\(6_000\)/u);
    expect(runner).toContain("the runner settles on the script-host exit, not child EOF");
  });

  it("keeps the benchmark entry honest about its own contracts", async () => {
    const [entry, virtual] = await Promise.all([
      source("scripts/run-release-benchmarks.mjs"),
      source("scripts/run-incoming-virtual-benchmark.mjs"),
    ]);

    // The display-fixture benchmark refuses contract drift instead of only
    // reporting numbers, which is what makes its counters load-bearing.
    expect(virtual).toContain("maxMountedRows");
    expect(entry).toContain("runIncomingVirtualBenchmark");
    // The clock results are written to a machine-readable artifact and to a JSON
    // output, never asserted inside the ordinary suite.
    expect(entry).toContain("schemaVersion: 2");
    expect(entry).toContain("environment:");
  });
});
