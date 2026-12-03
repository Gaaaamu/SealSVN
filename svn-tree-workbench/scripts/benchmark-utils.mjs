import process from "node:process";

export function percentile(samples, percentileValue) {
  const sorted = [...samples].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * percentileValue) - 1));
  return sorted[index];
}

export function summarizeSamples(samples) {
  if (samples.length === 0 || samples.some((sample) => !Number.isFinite(sample) || sample < 0)) {
    throw new Error("Benchmark samples must contain at least one finite non-negative duration.");
  }
  return {
    samplesMs: samples.map((sample) => Number(sample.toFixed(3))),
    p50Ms: Number(percentile(samples, 0.5).toFixed(3)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
  };
}

function writeFully(stream, text) {
  return new Promise((resolve) => {
    stream.write(text, () => resolve());
  });
}

// Runs a benchmark script and always ends the process: exit code 0 after the
// output is written, 1 after the error is reported. Vite, esbuild and Electron
// can leave handles behind when a run fails early, and a benchmark that stays
// alive after reporting its result is worse than one that fails loudly.
export async function runBenchmarkCli(label, main) {
  let exitCode = 0;
  try {
    await writeFully(process.stdout, await main());
  } catch (error) {
    exitCode = 1;
    await writeFully(process.stderr, `${label} failed: ${error instanceof Error ? error.message : String(error)}
`);
  }
  process.exit(exitCode);
}
