import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecoveryStore } from "../../server/src/recovery-store.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];
const stateDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
  for (const directory of stateDirectories.splice(0)) {
    await rmWithRetry(directory);
  }
});

async function rmWithRetry(directory: string): Promise<void> {
  const { rm } = await import("node:fs/promises");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 4) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-revert-recovery-", seedFiles });
  fixtures.push(fixture);
  const stateDirectory = path.join(os.tmpdir(), `svn-tree-revert-recovery-state-${process.pid}-${fixtures.length}-${Date.now()}`);
  await mkdir(stateDirectory, { recursive: true });
  stateDirectories.push(stateDirectory);
  return {
    scope: fixture.workingCopy,
    base: fixture.root,
    store: new RecoveryStore(path.join(stateDirectory, "recovery")),
  };
}

function serviceWith(store: RecoveryStore | undefined): SvnService {
  return new SvnService(new SvnRunner(svn), store === undefined ? {} : { recoveryStore: store });
}

/**
 * The recovery fields only exist on the revert member of the execution result.
 * Narrowing here keeps every assertion below honest about which operation it
 * is reading, instead of casting the union away.
 */
function revertRecoveryFields(result: { kind?: string; recoveryId?: string; recoveryVerified?: boolean }): {
  recoveryId: string | undefined;
  recoveryVerified: boolean | undefined;
} {
  return result.kind === "revert"
    ? { recoveryId: result.recoveryId, recoveryVerified: result.recoveryVerified }
    : { recoveryId: undefined, recoveryVerified: undefined };
}

describe.skipIf(!toolsAvailable)("protected discard in an isolated SVN working copy", () => {
  it("saves a verified copy of the local content before discarding it", async () => {
    const { scope, base, store } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const service = serviceWith(store);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["edited.txt"],
    });
    expect(preview.plan?.recovery).toBe("content");

    const result = await service.executeOperation("recovery-session", preview.previewId);

    // The write happened, and the copy holds exactly what was discarded.
    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\n");
    const recovery = revertRecoveryFields(result);
    expect(recovery.recoveryVerified).toBe(true);
    expect(typeof recovery.recoveryId).toBe("string");
    const record = await store.read(recovery.recoveryId!);
    expect(record?.state).toBe("recovered");
    expect(record?.targets[0]).toMatchObject({ path: "edited.txt", state: "captured" });
    expect((await store.readContent(recovery.recoveryId!, "edited.txt"))?.toString("utf8"))
      .toBe("pristine\nlocal edit\n");
  });
  it("keeps the property values a revert would discard", async () => {
    const { scope, base, store } = await createFixture({ "flagged.txt": "content\n" });
    await writeFile(path.join(scope, "flagged.txt"), "content\nlocal edit\n", "utf8");
    await new Promise<void>((resolve, reject) => {
      const runner = new SvnRunner(svn);
      runner.run(["propset", "review:flag", "reviewed", "--", path.join(scope, "flagged.txt")], { cwd: scope })
        .then(() => resolve(), reject);
    });
    const service = serviceWith(store);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["flagged.txt"],
    });
    const result = await service.executeOperation("recovery-session", preview.previewId);

    const record = await store.read(revertRecoveryFields(result).recoveryId!);
    expect(record?.targets[0]?.properties).toEqual({ "review:flag": "reviewed" });
  });

  it("refuses to discard anything when the copy cannot be taken", async () => {
    const { scope, base, store } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    // A full volume, a denied directory, or a locked target all look like this
    // to the store: the copy cannot be completed, so the write must not start.
    const failing = new RecoveryStore(store.baseDirectory, {
      onBeforeCaptureWrite: () => { throw new Error("ENOSPC: no space left on device"); },
    });
    const service = serviceWith(failing);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["edited.txt"],
    });
    await expect(service.executeOperation("recovery-session", preview.previewId))
      .rejects.toThrow(/could not save an independent copy/u);

    // Nothing was discarded, and no record claims otherwise.
    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\nlocal edit\n");
    const records = await failing.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe("failed");
    expect(records[0]?.targets[0]?.failedReason).toMatch(/ENOSPC/u);
  });

  it("proceeds unchanged when the host offers no recovery store", async () => {
    const { scope, base } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const service = serviceWith(undefined);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["edited.txt"],
    });
    const result = await service.executeOperation("recovery-session", preview.previewId);

    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\n");
    expect(result.kind).toBe("revert");
    expect(revertRecoveryFields(result).recoveryId).toBeUndefined();
  });

  it("does not capture anything when the preview precondition fails", async () => {
    const { scope, base, store } = await createFixture({ "one.txt": "pristine one\n" });
    await writeFile(path.join(scope, "one.txt"), "pristine one\nlocal\n", "utf8");
    const service = serviceWith(store);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["one.txt"],
    });
    // The target drifts after the preview, so execution stops before the copy.
    await writeFile(path.join(scope, "one.txt"), "pristine one\nchanged again\n", "utf8");
    await expect(service.executeOperation("recovery-session", preview.previewId))
      .rejects.toThrow(/changed after preview/u);

    expect(await store.list()).toHaveLength(0);
    expect(await readFile(path.join(scope, "one.txt"), "utf8")).toBe("pristine one\nchanged again\n");
  });

  it("reports an interrupted record as unfinished at startup instead of as a usable backup", async () => {
    const { scope, base, store } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const service = serviceWith(store);

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["edited.txt"],
    });
    const result = await service.executeOperation("recovery-session", preview.previewId);
    const recoveryId = revertRecoveryFields(result).recoveryId!;
    // Stand in for a process that died between the copy and the write settling.
    const manifest = JSON.parse(await readFile(store.manifestPath(recoveryId), "utf8"));
    manifest.state = "executing";
    await writeFile(store.manifestPath(recoveryId), JSON.stringify(manifest, null, 2));

    const restarted = serviceWith(store);
    const outcomes = await restarted.reconcileRecoveryRecords();

    expect(outcomes.get(recoveryId)).toBe("interrupted");
    // The bytes are still there, so a manual export remains possible even
    // though the record does not claim a verified restore.
    expect((await store.readContent(recoveryId, "edited.txt"))?.toString("utf8"))
      .toBe("pristine\nlocal edit\n");
  });

  it("keeps the copy usable but unverified when the revert itself fails", async () => {
    const { scope, base, store } = await createFixture({ "one.txt": "pristine one\n", "two.txt": "pristine two\n" });
    await writeFile(path.join(scope, "one.txt"), "pristine one\nlocal\n", "utf8");
    await writeFile(path.join(scope, "two.txt"), "pristine two\nlocal\n", "utf8");
    // A failed chunk is what a locked file or a partial revert looks like from
    // the service's side; the copy must still be readable, but the record must
    // not claim it can restore a half-reverted working copy.
    const runner = new SvnRunner(svn);
    let revertAttempts = 0;
    const service = new SvnService({
      executable: runner.executable,
      async run(args, options) {
        if (args[0] === "revert" && revertAttempts++ === 0) {
          throw new Error("svn: E155004: one target is locked");
        }
        return runner.run(args, options);
      },
    }, { recoveryStore: store });

    const preview = await service.previewOperation("recovery-session", base, scope, {
      kind: "revert",
      paths: ["one.txt", "two.txt"],
    });
    const result = await service.executeOperation("recovery-session", preview.previewId);

    expect(result.kind).toBe("revert");
    const recovery = revertRecoveryFields(result);
    expect(recovery.recoveryVerified).toBe(false);
    const record = await store.read(recovery.recoveryId!);
    expect(record?.state).toBe("failed");
    // The saved bytes survive the failed write, so a manual export is possible.
    expect((await store.readContent(recovery.recoveryId!, "one.txt"))?.toString("utf8"))
      .toBe("pristine one\nlocal\n");
  });
});
