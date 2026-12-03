import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRelativeTargetPath,
  RecoveryStore,
} from "../../server/src/recovery-store.js";

const created: string[] = [];
const stores: RecoveryStore[] = [];

async function fixture(): Promise<{ root: string; workingCopy: string; store: RecoveryStore }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-recovery-"));
  created.push(root);
  const workingCopy = path.join(root, "working-copy");
  await mkdir(workingCopy, { recursive: true });
  const store = new RecoveryStore(path.join(root, "recovery"));
  stores.push(store);
  return { root, workingCopy, store };
}

async function seed(workingCopy: string, name: string, content: string | Buffer): Promise<string> {
  const filePath = path.join(workingCopy, name);
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  return filePath;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

afterEach(async () => {
  // Windows keeps blob handles briefly after close; retry the teardown instead
  // of failing an otherwise green slice (see the handoff note on EPERM).
  for (const root of created.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(root, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }
  stores.length = 0;
});

describe("recovery store manifests", () => {
  it("publishes a planned manifest before any blob exists", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "src/app.ts", "local edit\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-1",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "src/app.ts", sourcePath: source, captureMode: "content-only", baseRevision: 12 }],
    });

    expect(record.state).toBe("planned");
    expect(record.targets[0]).toMatchObject({
      path: "src/app.ts",
      state: "not-captured",
      sha256: null,
      baseRevision: 12,
    });
    // The manifest is already durable, so a crash before capture is visible.
    const onDisk = JSON.parse(await readFile(store.manifestPath(record.id), "utf8"));
    expect(onDisk.state).toBe("planned");
    expect(await store.read(record.id)).toMatchObject({ id: record.id, state: "planned" });
  });

  it("copies the exact bytes and publishes ready only after re-reading them", async () => {
    const { workingCopy, store } = await fixture();
    const content = Buffer.from([0x00, 0x01, 0xff, 0x0a, 0x0d, 0x0a, 0x42]);
    const source = await seed(workingCopy, "binary.dat", content);

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-2",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "binary.dat", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await store.capture(record);

    expect(results).toEqual([{ path: "binary.dat", status: "captured" }]);
    expect(record.state).toBe("ready");
    expect(record.targets[0]).toMatchObject({ byteLength: content.length, sha256: sha256(content) });
    // The blob is a real independent copy, not a link or a patch.
    expect(await store.readContent(record.id, "binary.dat")).toEqual(content);
    const stats = await stat(store.recordDirectory(record.id));
    expect(stats.isDirectory()).toBe(true);
  });

  it("refuses to publish ready when a blob no longer matches its fingerprint", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "edited.txt", "original\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-3",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "edited.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);
    // Corrupt the stored copy behind the store's back.
    await writeFile(path.join(store.recordDirectory(record.id), "0.blob"), "tampered\n");

    const outcome = await store.reconcile(record.id);
    expect(outcome).toBe("inconsistent");
  });

  it("fails the whole record when the source changes while it is being copied", async () => {
    const { workingCopy, store: plain } = await fixture();
    const source = await seed(workingCopy, "racing.txt", "first\n");
    // The editor writes the file after the copy has already read it, which is
    // the race the re-measured identity and the re-hashed source must catch.
    const store = new RecoveryStore(plain.baseDirectory, {
      onAfterCaptureRead: async () => { await writeFile(source, "second revision\n"); },
    });

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-4",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "racing.txt", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await store.capture(record);

    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.reason).toMatch(/changed while its recovery copy|no longer matches/u);
    expect(record.state).toBe("failed");
    expect(await store.readContent(record.id, "racing.txt")).toBeUndefined();
  });

  it("catches a same-length edit that the file timestamp hides", async () => {
    const { workingCopy, store: plain } = await fixture();
    const source = await seed(workingCopy, "same-size.txt", "first\n");
    const store = new RecoveryStore(plain.baseDirectory, {
      // Same byte count, so only the content hash can tell the copy is stale.
      onAfterCaptureRead: async () => { await writeFile(source, "other\n"); },
    });

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-4c",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "same-size.txt", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await store.capture(record);

    expect(results[0]?.status).toBe("failed");
    // Either guard may fire first depending on timestamp resolution; both mean
    // the same thing: the copy is not the current content of the source.
    expect(results[0]?.reason).toMatch(/changed while its recovery copy|no longer matches/u);
    expect(record.state).toBe("failed");
  });

  it("records the failure reason on the manifest so a restart can explain it", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "explained.txt", "content\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-4b",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "explained.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await rm(source);
    await store.capture(record);

    const reread = await store.read(record.id);
    expect(reread?.state).toBe("failed");
    expect(reread?.targets[0]?.failedReason).toBeTruthy();
  });

  it("records properties beside the content so a restore can put them back", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "props.txt", "content\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-5",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{
        path: "props.txt",
        sourcePath: source,
        captureMode: "content-and-properties",
        properties: { "review:flag": "reviewed", "svn:mime-type": "text/plain" },
      }],
    });
    await store.capture(record);

    const reread = await store.read(record.id);
    expect(reread?.targets[0]?.properties).toEqual({
      "review:flag": "reviewed",
      "svn:mime-type": "text/plain",
    });
  });

  it("reports a finished but unwritten lifecycle as interrupted, not as a safe unknown", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "stopped.txt", "content\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-6",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "stopped.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);
    // Simulate a process that died after publishing the manifest but before the
    // destructive write finished.
    const manifest = JSON.parse(await readFile(store.manifestPath(record.id), "utf8"));
    manifest.state = "executing";
    await writeFile(store.manifestPath(record.id), JSON.stringify(manifest, null, 2));

    expect(await store.reconcile(record.id)).toBe("interrupted");
  });

  it("reports an unfinished capture as pending rather than as a usable backup", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "never.txt", "content\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-6b",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "never.txt", sourcePath: source, captureMode: "content-only" }],
    });

    expect(await store.reconcile(record.id)).toBe("pending");
  });

  it("treats a damaged manifest as damaged rather than trusting or deleting it", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "broken.txt", "content\n");

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-7",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "broken.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await writeFile(store.manifestPath(record.id), "{ not json");

    expect(await store.reconcile(record.id)).toBe("damaged");
    expect(await store.read(record.id)).toBeUndefined();
    // The record file itself is kept: an unknown manifest may still be
    // exportable by hand, and deleting it would destroy the only index.
    expect(await stat(store.manifestPath(record.id))).toBeTruthy();
  });

  it("reconciles every record at startup and lists them newest first", async () => {
    const { workingCopy, store } = await fixture();
    const olderFile = await seed(workingCopy, "one.txt", "one\n");
    const newerFile = await seed(workingCopy, "two.txt", "two\n");

    const older = await store.create({
      operationKind: "revert",
      planId: "plan-older",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "one.txt", sourcePath: olderFile, captureMode: "content-only" }],
      id: "rec_older",
      now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    });
    await store.capture(older);
    const newer = await store.create({
      operationKind: "revert",
      planId: "plan-newer",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "two.txt", sourcePath: newerFile, captureMode: "content-only" }],
      id: "rec_newer",
      now: () => Date.parse("2026-02-01T00:00:00.000Z"),
    });
    await store.capture(newer);
    // A `ready` record is a finished copy that simply has not been consumed
    // yet; the startup check verifies its bytes and reports them usable.
    expect((await store.read("rec_older"))?.state).toBe("ready");

    const outcomes = await store.reconcileAll();

    expect([...outcomes.entries()].sort()).toEqual([
      ["rec_newer", "verified"],
      ["rec_older", "verified"],
    ]);
    expect((await store.list()).map((record) => record.id)).toEqual(["rec_newer", "rec_older"]);
  });

  it("rejects a target path that would escape the scope", async () => {
    expect(() => assertRelativeTargetPath("../outside.txt")).toThrow(/traverse/u);
    expect(() => assertRelativeTargetPath("C:/outside.txt")).toThrow(/scope-relative/u);
    expect(() => assertRelativeTargetPath("/outside.txt")).toThrow(/scope-relative/u);
    expect(() => assertRelativeTargetPath("nested//file.txt")).toThrow(/traverse/u);
    expect(() => assertRelativeTargetPath("nested/file.txt")).not.toThrow();

    const { workingCopy, store } = await fixture();
    const outside = await seed(path.dirname(workingCopy), "outside.txt", "outside\n");
    await expect(store.create({
      operationKind: "revert",
      planId: "plan-8",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "outside.txt", sourcePath: outside, captureMode: "content-only" }],
    })).rejects.toThrow(/inside the working copy/u);
  });

  it("fails closed when the blob cannot be written at all", async () => {
    const { workingCopy, store } = await fixture();
    const failing = new RecoveryStore(store.baseDirectory, {
      // A full volume or a locked destination: the copy cannot be completed,
      // so the record must end at `failed` instead of publishing a partial one.
      onBeforeCaptureWrite: () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); },
    });
    const source = await seed(workingCopy, "full.txt", "content\n");

    const record = await failing.create({
      operationKind: "revert",
      planId: "plan-9",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "full.txt", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await failing.capture(record);

    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.reason).toMatch(/ENOSPC/u);
    expect(record.state).toBe("failed");
    // No blob was published, so nothing can later claim these bytes are held.
    expect(await failing.readContent(record.id, "full.txt")).toBeUndefined();
    expect((await failing.read(record.id))?.state).toBe("failed");
  });

  it("rejects an unknown record state instead of inventing a transition", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "state.txt", "content\n");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-10",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "state.txt", sourcePath: source, captureMode: "content-only" }],
    });

    await expect(store.transition(record, "nonsense" as never)).rejects.toThrow(/Unknown recovery state/u);
  });

  it("does not reopen a record that already reached a terminal outcome", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "terminal.txt", "content\n");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-11",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "terminal.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);
    await store.transition(record, "recovered");

    // A late progress report from the finished run must not move it backwards.
    expect(await store.transition(record, "verifying")).toBe(false);
    expect(record.state).toBe("recovered");
    expect((await store.read(record.id))?.state).toBe("recovered");
  });
});

describe("recovery storage bounds", () => {
  it("measures what the stored copies occupy and where they live", async () => {
    const { workingCopy, store } = await fixture();
    const first = await seed(workingCopy, "one.txt", "0123456789");
    const second = await seed(workingCopy, "two.txt", "abcde");

    const older = await store.create({
      operationKind: "revert",
      planId: "plan-bytes-1",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "one.txt", sourcePath: first, captureMode: "content-only" }],
      id: "rec_bytes_1",
      now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    });
    await store.capture(older);
    const newer = await store.create({
      operationKind: "revert",
      planId: "plan-bytes-2",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "two.txt", sourcePath: second, captureMode: "content-only" }],
      id: "rec_bytes_2",
      now: () => Date.parse("2026-01-02T00:00:00.000Z"),
    });
    await store.capture(newer);

    const usage = await store.usage();
    expect(usage.directory).toBe(store.baseDirectory);
    expect(usage.usedBytes).toBe(15);
    expect(usage.recordCount).toBe(2);
    expect(usage.limitBytes).toBeGreaterThan(0);
  });

  it("refuses an oversized capture instead of silently skipping it", async () => {
    const { workingCopy, store: plain } = await fixture();
    const source = await seed(workingCopy, "big.bin", "0123456789");
    const store = new RecoveryStore(plain.baseDirectory, { maxTotalBytes: 4 });

    const record = await store.create({
      operationKind: "revert",
      planId: "plan-bytes-3",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "big.bin", sourcePath: source, captureMode: "content-only" }],
    });
    const results = await store.capture(record);

    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.reason).toMatch(/storage limit/u);
    expect(record.state).toBe("failed");
    expect(await store.readContent(record.id, "big.bin")).toBeUndefined();
  });

  it("counts published copies once across targets and records at the exact byte budget", async () => {
    const { workingCopy, store: plain } = await fixture();
    const store = new RecoveryStore(plain.baseDirectory, { maxTotalBytes: 100 });
    const capture = async (sizes: number[], prefix: string) => {
      const targets = [];
      for (const [index, size] of sizes.entries()) {
        const name = `${prefix}-${index}.bin`;
        targets.push({ path: name, sourcePath: await seed(workingCopy, name, Buffer.alloc(size)), captureMode: "content-only" as const });
      }
      const record = await store.create({ operationKind: "revert", planId: prefix, sessionId: "session", workingCopyRoot: workingCopy, scopePath: workingCopy, targets });
      return store.capture(record);
    };
    expect((await capture([40, 40], "first")).map((result) => result.status)).toEqual(["captured", "captured"]);
    expect((await store.usage()).usedBytes).toBe(80);
    expect((await capture([20], "second"))[0]?.status).toBe("captured");
    expect((await store.usage()).usedBytes).toBe(100);
    expect((await capture([1], "excess"))[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("storage limit") });
    expect((await store.usage()).usedBytes).toBe(100);
  });

  it("never reclaims a record whose write is still in flight or unverified", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "kept.txt", "content\n");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-prune-1",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "kept.txt", sourcePath: source, captureMode: "content-only" }],
      id: "rec_in_flight",
      now: () => Date.parse("2020-01-01T00:00:00.000Z"),
    });
    await store.capture(record);
    // A copy that was taken but whose write is still running, and which has
    // never been reconciled, is exactly what a naive age-based cleanup deletes.
    await store.transition(record, "executing");
    const plan = await store.planPrune({ now: Date.parse("2030-01-01T00:00:00.000Z") });

    expect(plan.removable).toEqual([]);
    expect(plan.retained).toEqual([{ id: "rec_in_flight", reason: "active" }]);
    expect((await store.prune(plan)).removedIds).toEqual([]);
    expect(await store.readContent("rec_in_flight", "kept.txt")).toBeDefined();
  });

  it("treats a finished but unreconciled copy as unverified rather than reclaimable", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "ready.txt", "content\n");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-prune-2",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "ready.txt", sourcePath: source, captureMode: "content-only" }],
      id: "rec_ready",
      now: () => Date.parse("2020-01-01T00:00:00.000Z"),
    });
    await store.capture(record);

    const plan = await store.planPrune({ now: Date.parse("2030-01-01T00:00:00.000Z") });

    expect(plan.retained).toEqual([{ id: "rec_ready", reason: "unverified" }]);
    // Once a startup check has confirmed the bytes, age alone may reclaim it.
    expect(await store.reconcile(record.id)).toBe("verified");
    const reconciled = await store.planPrune({ now: Date.parse("2030-01-01T00:00:00.000Z") });
    expect(reconciled.removable.map((entry) => entry.id)).toEqual(["rec_ready"]);
  });

  it("reclaims reconciled records oldest first, and keeps the rest until the budget fits", async () => {
    const { workingCopy, store } = await fixture();
    const names = ["a.txt", "b.txt", "c.txt"];
    for (const [index, name] of names.entries()) {
      const source = await seed(workingCopy, name, `${name} content`);
      const record = await store.create({
        operationKind: "revert",
        planId: `plan-prune-${index}`,
        sessionId: "session-1",
        workingCopyRoot: workingCopy,
        scopePath: workingCopy,
        targets: [{ path: name, sourcePath: source, captureMode: "content-only" }],
        id: `rec_${name.slice(0, 1)}`,
        now: () => Date.parse(`2026-01-0${index + 1}T00:00:00.000Z`),
      });
      await store.capture(record);
      await store.reconcile(record.id);
    }

    // Within retention and within budget: nothing is reclaimed.
    const steady = await store.planPrune({ now: Date.parse("2026-01-02T12:00:00.000Z") });
    expect(steady.removable).toEqual([]);
    expect(steady.retained.map((entry) => entry.reason)).toEqual(["within-budget", "within-budget", "within-budget"]);

    // Past retention: everything the window no longer covers goes, and the
    // list is newest first so its head is the most recent thing to give up.
    const aging = await store.planPrune({
      now: Date.parse("2026-01-03T12:00:00.000Z"),
      retentionMs: 24 * 60 * 60 * 1000,
    });
    expect(aging.removable.map((entry) => entry.id)).toEqual(["rec_b", "rec_a"]);
    expect(aging.retained).toEqual([{ id: "rec_c", reason: "within-budget" }]);
    expect(aging.reclaimableBytes).toBeGreaterThan(0);

    const pruned = await store.prune(aging);
    expect(pruned.removedIds).toEqual(["rec_b", "rec_a"]);
    expect((await store.list()).map((entry) => entry.id)).toEqual(["rec_c"]);
  });

  it("prunes down to the byte budget rather than deleting everything", async () => {
    const { workingCopy, store } = await fixture();
    // 10-byte copies so the budget arithmetic is exact.
    for (const [index, name] of ["x.txt", "y.txt"].entries()) {
      const source = await seed(workingCopy, name, "0123456789");
      const record = await store.create({
        operationKind: "revert",
        planId: `plan-budget-${index}`,
        sessionId: "session-1",
        workingCopyRoot: workingCopy,
        scopePath: workingCopy,
        targets: [{ path: name, sourcePath: source, captureMode: "content-only" }],
        id: `rec_${name.slice(0, 1)}`,
        now: () => Date.parse(`2026-02-0${index + 1}T00:00:00.000Z`),
      });
      await store.capture(record);
      await store.reconcile(record.id);
    }
    const now = Date.parse("2026-02-02T00:00:00.000Z");
    const insideWindow = 14 * 24 * 60 * 60 * 1000;

    // Room for exactly one copy: the newest survives and the older one goes,
    // even though it is still inside its retention window.
    const oneFits = await store.planPrune({ now, maxTotalBytes: 10, retentionMs: insideWindow });
    expect(oneFits.removable.map((entry) => entry.id)).toEqual(["rec_x"]);
    expect(oneFits.retained).toEqual([{ id: "rec_y", reason: "within-budget" }]);
    expect((await store.prune(oneFits)).removedIds).toEqual(["rec_x"]);
    expect((await store.list()).map((entry) => entry.id)).toEqual(["rec_y"]);
  });

  it("never deletes a copy that the budget cannot replace anyway", async () => {
    const { workingCopy, store } = await fixture();
    const source = await seed(workingCopy, "large.bin", "0123456789");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-budget-small",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "large.bin", sourcePath: source, captureMode: "content-only" }],
      id: "rec_large",
    });
    await store.capture(record);
    await store.reconcile(record.id);

    // A budget smaller than any single copy cannot be satisfied by deleting
    // copies, so the only record stays and the over-budget state is reported
    // instead of silently destroying the user's only recovery copy.
    const plan = await store.planPrune({
      now: Date.now(),
      maxTotalBytes: 3,
      retentionMs: 14 * 24 * 60 * 60 * 1000,
    });

    expect(plan.removable).toEqual([]);
    expect(plan.retained).toEqual([{ id: "rec_large", reason: "within-budget" }]);
    expect((await store.usage()).usedBytes).toBe(10);
  });

  it("keeps a failed record, because its saved bytes may be the only copy left", async () => {
    const { workingCopy, store: plain } = await fixture();
    const source = await seed(workingCopy, "partial.txt", "content\n");
    const store = new RecoveryStore(plain.baseDirectory, {
      retentionMs: 0,
      onAfterCaptureRead: () => { throw new Error("simulated interruption"); },
    });
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-prune-failed",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "partial.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);
    expect(record.state).toBe("failed");

    const plan = await store.planPrune({ now: Date.parse("2030-01-01T00:00:00.000Z") });

    expect(plan.removable).toEqual([]);
    expect(plan.retained).toEqual([{ id: record.id, reason: "unverified" }]);
  });
});
