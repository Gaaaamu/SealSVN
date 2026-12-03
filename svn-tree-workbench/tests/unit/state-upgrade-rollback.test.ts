import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecoveryStore } from "../../server/src/recovery-store.js";

/**
 * staged enablement, state upgrades, and safe rollback.
 *
 * The gate has four claims to check, and three of them are about *absence*:
 * that no half-removed rollout switch still decides whether a known write risk
 * is protected, that persisted state migrates rather than resets, and that a
 * newer release's recovery records survive a read by older code.
 *
 * The fourth is positive: every stored record stays exportable even when the
 * index cannot be understood.
 */
const created: string[] = [];

afterEach(async () => {
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function fixture(): Promise<{ workingCopy: string; store: RecoveryStore }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-rollback-"));
  created.push(root);
  const workingCopy = path.join(root, "working-copy");
  await mkdir(workingCopy, { recursive: true });
  return { workingCopy, store: new RecoveryStore(path.join(root, "recovery")) };
}

describe("state upgrade and rollback", () => {
  it("reads records written by a newer schema without deleting or trusting them", async () => {
    const { workingCopy, store } = await fixture();
    const source = path.join(workingCopy, "edited.txt");
    await writeFile(source, "local edit\n", "utf8");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-future",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "edited.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);

    // A later release adds a field this build has never heard of, exactly as
    // forward compatibility requires in `implementation-decisions`.
    const manifest = JSON.parse(await readFile(store.manifestPath(record.id), "utf8"));
    manifest.schemaVersion = 2;
    manifest.futureField = { nested: ["unknown"] };
    await writeFile(store.manifestPath(record.id), JSON.stringify(manifest, null, 2));

    // The index cannot be understood, so this build refuses to claim anything
    // about it — but it does not delete it, and the bytes stay exportable
    // through a path that needs only the directory layout.
    expect(await store.read(record.id)).toBeUndefined();
    expect((await store.list()).map((entry) => entry.id)).not.toContain(record.id);
    const exportable = await store.storedContentPaths(record.id);
    expect(exportable).toHaveLength(1);
    expect(await readFile(exportable[0]!)).toEqual(await readFile(source));
    expect(store.storedContentPath(record.id, 0)).toBe(exportable[0]);
    // `readContent` still refuses, because it answers from the index.
    expect(await store.readContent(record.id, "edited.txt")).toBeUndefined();
    const onDisk = JSON.parse(await readFile(store.manifestPath(record.id), "utf8"));
    expect(onDisk.schemaVersion).toBe(2);
    expect(onDisk.futureField).toEqual({ nested: ["unknown"] });
    // A prune must not reclaim what it cannot parse either.
    expect((await store.planPrune({ now: Date.now() + 365 * 24 * 60 * 60 * 1000 })).removable
      .map((entry) => entry.id)).not.toContain(record.id);
  });

  it("keeps a record whose fields a later release added optional", async () => {
    const { workingCopy, store } = await fixture();
    const source = path.join(workingCopy, "kept.txt");
    await writeFile(source, "content\n", "utf8");
    const record = await store.create({
      operationKind: "revert",
      planId: "plan-fields",
      sessionId: "session-1",
      workingCopyRoot: workingCopy,
      scopePath: workingCopy,
      targets: [{ path: "kept.txt", sourcePath: source, captureMode: "content-only" }],
    });
    await store.capture(record);

    // Fields the current schema reads but an older writer would not have set:
    // they must degrade to their documented defaults rather than parse as
    // damage, so an upgrade does not orphan the user's copies.
    const manifest = JSON.parse(await readFile(store.manifestPath(record.id), "utf8"));
    delete manifest.reconciled;
    delete manifest.targets[0].properties;
    await writeFile(store.manifestPath(record.id), JSON.stringify(manifest, null, 2));

    const reread = await store.read(record.id);
    expect(reread?.id).toBe(record.id);
    expect(reread?.state).toBe("ready");
    expect(await store.reconcile(record.id)).toBe("verified");
  });

  it("has no rollout switch left that could re-open a fixed write risk", async () => {
    const { readdir } = await import("node:fs/promises");
    const roots = ["ui/src", "server/src", "shared"];
    const files: string[] = [];
    const walk = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist") continue;
          await walk(full);
        } else if (/\.tsx?$/u.test(entry.name)) {
          files.push(full);
        }
      }
    };
    for (const root of roots) await walk(root);
    expect(files.length).toBeGreaterThan(60);

    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(file, "utf8");
      // A switch that selects between two execution models is what the gate
      // forbids: the backend correctness fix has to apply to every UI.
      if (/enableLegacy|legacyMode|rolloutStage|featureFlag|LEGACY_EXECUTION/u.test(text)) {
        offenders.push(file.split(path.sep).join("/"));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("keeps every persisted key versioned, so an upgrade has a schema to read", async () => {
    const keys = await Promise.all([
      readFile("ui/src/lib/active-job-presentation.ts", "utf8"),
      readFile("ui/src/lib/working-copy-ui-state.ts", "utf8"),
    ]);
    const combined = keys.join("\n");

    // Each storage key carries a version suffix and each parser refuses a
    // version it does not know, which is what makes a rollback readable rather
    // than destructive.
    for (const key of ["active-job", "working-copy-ui-state.v1", "global-layout.v1"]) {
      expect(combined, key).toContain(key);
    }
    expect(keys[0]).toContain("version: 2");
    expect(keys[0]).toContain("candidate.version !== 1");
    expect(keys[1]).toContain("version: 2");
  });
});
