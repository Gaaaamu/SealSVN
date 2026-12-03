import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecoveryStore } from "../../server/src/recovery-store.js";

/**
 * the memory boundary of a large file.
 *
 * The checklist gate is "no unbounded scan and no large byte buffer goes
 * unmeasured". Capture is the one place a user's file is read in full, so this
 * measures the allocation it actually causes: the source is far larger than the
 * copy chunk, and the assertion fails if the copy ever materialises it whole.
 *
 * The bound is deliberately loose (8 MiB against a 32 MiB file). A chunked copy
 * measures in the low megabytes because the runtime keeps its scratch buffers
 * around; a buffered one cannot come in under the file size. That gap is the
 * signal, and a tight bound would only make the test flaky.
 */
const LARGE_FILE_BYTES = 32 * 1024 * 1024;
const ALLOWANCE_BYTES = 8 * 1024 * 1024;

const created: string[] = [];

afterEach(async () => {
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});

function footprint(): number {
  const usage = process.memoryUsage();
  // `heapUsed` covers string and object churn; `arrayBuffers` covers the Buffer
  // pool. The larger of the two is the honest footprint of the copy.
  return Math.max(usage.heapUsed, usage.arrayBuffers);
}

async function fixture(): Promise<{ root: string; workingCopy: string; store: RecoveryStore }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-large-file-"));
  created.push(root);
  const workingCopy = path.join(root, "working-copy");
  await mkdir(workingCopy, { recursive: true });
  return { root, workingCopy, store: new RecoveryStore(path.join(root, "recovery")) };
}

describe("large file memory boundary", () => {
  it("copies a file far larger than its chunk without holding it in memory", async () => {
    const { workingCopy, store } = await fixture();
    const source = path.join(workingCopy, "large.bin");
    // Deterministic non-text bytes so the copy is a real byte copy, not a
    // text-shaped buffer that could be interned.
    const chunk = Buffer.alloc(64 * 1024);
    for (let index = 0; index < chunk.length; index += 1) chunk[index] = (index * 7 + 3) % 256;
    const handle = await (await import("node:fs/promises")).open(source, "w");
    try {
      for (let written = 0; written < LARGE_FILE_BYTES; written += chunk.length) {
        await handle.write(chunk);
      }
    } finally {
      await handle.close();
    }
    expect((await stat(source)).size).toBe(LARGE_FILE_BYTES);

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-large",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "large.bin", sourcePath: source, captureMode: "content-only" }],
    });

    const before = footprint();
    const results = await store.capture(record);
    const after = footprint();

    expect(results[0]?.status).toBe("captured");
    expect(record.targets[0]?.byteLength).toBe(LARGE_FILE_BYTES);
    // The copy is a real file of the full size, on disk rather than in memory.
    expect((await stat(path.join(store.recordDirectory(record.id), "0.blob"))).size).toBe(LARGE_FILE_BYTES);
    const growth = after - before;
    expect(growth, `capture grew the footprint by ${(growth / (1024 * 1024)).toFixed(1)} MiB`).toBeLessThan(ALLOWANCE_BYTES);
    // What the copy costs on disk is what the record reports, so an export or a
    // restore can be planned from the manifest alone.
    const usage = await store.usage();
    expect(usage.usedBytes).toBe(LARGE_FILE_BYTES);
  }, 120_000);

  it("does not leave a partial blob behind when a large copy is interrupted", async () => {
    const { workingCopy, store: plain } = await fixture();
    const source = path.join(workingCopy, "interrupted.bin");
    await writeFile(source, Buffer.alloc(4 * 1024 * 1024, 9));
    // Fail after the copy has been read but before it is published.
    const store = new RecoveryStore(plain.baseDirectory, {
      onAfterCaptureRead: () => { throw new Error("simulated interruption"); },
    });

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-interrupted",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "interrupted.bin", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await store.capture(record);

    expect(results[0]?.status).toBe("failed");
    // Nothing was published, and the staging file did not survive either.
    const directory = store.recordDirectory(record.id);
    const published = await readFile(path.join(directory, "0.blob")).catch(() => undefined);
    expect(published).toBeUndefined();
    const leftover = await readFile(path.join(directory, "0.blob.partial")).catch(() => undefined);
    expect(leftover).toBeUndefined();
    expect(await store.usage()).toMatchObject({ usedBytes: 0, recordCount: 1 });
  }, 60_000);
});
