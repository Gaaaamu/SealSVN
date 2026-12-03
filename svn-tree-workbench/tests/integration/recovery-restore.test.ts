import { readFile, writeFile } from "node:fs/promises";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecoveryStore } from "../../server/src/recovery-store.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { parseVerboseProplistXml } from "../../server/src/inspection-tools.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];
const stateDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
  for (const directory of stateDirectories.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await rm(directory, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-recovery-restore-", seedFiles });
  fixtures.push(fixture);
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-restore-state-"));
  await mkdir(stateDirectory, { recursive: true });
  stateDirectories.push(stateDirectory);
  const store = new RecoveryStore(path.join(stateDirectory, "recovery"));
  return {
    scope: fixture.workingCopy,
    base: fixture.root,
    store,
    service: new SvnService(new SvnRunner(svn), { recoveryStore: store }),
  };
}

/** Reverts an edited file through the real chain and returns its recovery id. */
async function discardWithRecovery(
  service: SvnService,
  base: string,
  scope: string,
  relativePath: string,
): Promise<string> {
  const preview = await service.previewOperation("restore-session", base, scope, {
    kind: "revert",
    paths: [relativePath],
  });
  const result = await service.executeOperation("restore-session", preview.previewId);
  if (result.kind !== "revert" || result.recoveryId === undefined) {
    throw new Error("The revert did not record a recovery copy.");
  }
  return result.recoveryId;
}

/** The record id of a revert result, narrowed rather than cast. */
function revertedRecoveryId(result: { kind?: string; recoveryId?: string }): string {
  if (result.kind !== "revert" || result.recoveryId === undefined) {
    throw new Error("Expected the revert to record a recovery copy.");
  }
  return result.recoveryId;
}

describe.skipIf(!toolsAvailable)("content restore in an isolated SVN working copy", () => {
  it("rejects a root recovery record from a child scope with the same filename", async () => {
    const { scope, base, service } = await createFixture({ "same.txt": "ROOT\n", "sub/same.txt": "SUB-KEEP\n" });
    await writeFile(path.join(scope, "same.txt"), "LOCAL\n");
    const recoveryId = await discardWithRecovery(service, base, scope, "same.txt");
    await expect(service.previewOperation("child-session", base, path.join(scope, "sub"), {
      kind: "recovery-restore", recoveryId,
    })).rejects.toThrow(/different working-copy scope/u);
    expect(await readFile(path.join(scope, "same.txt"), "utf8")).toBe("ROOT\n");
    expect(await readFile(path.join(scope, "sub/same.txt"), "utf8")).toBe("SUB-KEEP\n");
    const preview = await service.previewOperation("restore-session", base, scope, { kind: "recovery-restore", recoveryId });
    await service.executeOperation("restore-session", preview.previewId);
    expect(await readFile(path.join(scope, "same.txt"), "utf8")).toBe("LOCAL\n");
    expect(await readFile(path.join(scope, "sub/same.txt"), "utf8")).toBe("SUB-KEEP\n");
  });

  it.each([
    ["set", false], ["delete", false], ["add", false], ["binary", false],
    ["set", true], ["delete", true], ["add", true], ["binary", true],
  ] as const)("preserves later property %s (after preview: %s)", async (change, afterPreview) => {
    const { scope, base, service } = await createFixture({ "flagged.txt": "BASE\n" });
    const runner = new SvnRunner(svn);
    const target = path.join(scope, "flagged.txt");
    await runner.run(["propset", "review:flag", "BASE", "--", target], { cwd: scope });
    await runner.run(["commit", "-m", "Property baseline", "--", target], { cwd: scope });
    await runner.run(["propset", "review:flag", "SAVED", "--", target], { cwd: scope });
    await writeFile(target, "SAVED\n");
    const recoveryId = await discardWithRecovery(service, base, scope, "flagged.txt");
    const preview = afterPreview
      ? await service.previewOperation("restore-session", base, scope, { kind: "recovery-restore", recoveryId })
      : undefined;
    if (change === "binary") {
      const propertyFile = path.join(base, "binary-property.bin");
      await writeFile(propertyFile, Buffer.from([0, 255, 1, 2]));
      await runner.run(["propset", "review:flag", "--file", propertyFile, "--", target], { cwd: scope });
    } else if (change === "delete") {
      await runner.run(["propdel", "review:flag", "--", target], { cwd: scope });
    } else {
      await runner.run(["propset", change === "add" ? "review:new" : "review:flag", "NEWER", "--", target], { cwd: scope });
    }
    const readProperties = () => runner.run(["proplist", "--xml", "--verbose", "--", target], { cwd: scope });
    const before = parseVerboseProplistXml((await readProperties()).stdout);
    if (preview) {
      await expect(service.executeOperation("restore-session", preview.previewId)).rejects.toThrow(/changed after the review/u);
    } else {
      await expect(service.previewOperation("restore-session", base, scope, { kind: "recovery-restore", recoveryId }))
        .rejects.toThrow(/changed after the recovered write/u);
    }
    expect(parseVerboseProplistXml((await readProperties()).stdout)).toEqual(before);
    expect(await readFile(target, "utf8")).toBe("BASE\n");
  });

  it("rejects a recovery manifest whose target changes after review", async () => {
    const { scope, base, service, store } = await createFixture({ "edited.txt": "BASE\n", "other.txt": "KEEP\n" });
    await writeFile(path.join(scope, "edited.txt"), "LOCAL\n");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    const preview = await service.previewOperation("restore-session", base, scope, { kind: "recovery-restore", recoveryId });
    const record = (await store.read(recoveryId))!;
    record.targets[0]!.sourcePath = path.join(scope, "other.txt");
    await writeFile(store.manifestPath(recoveryId), JSON.stringify(record));
    await expect(service.executeOperation("restore-session", preview.previewId)).rejects.toThrow(/target identity changed/u);
    expect(await readFile(path.join(scope, "other.txt"), "utf8")).toBe("KEEP\n");
  });

  it("puts the saved bytes back after a discard, byte for byte", async () => {
    const { scope, base, store, service } = await createFixture({ "edited.txt": "pristine\n" });
    const original = "pristine\nlocal edit\n\u0000binary-ish bytes\u00e9\n";
    await writeFile(path.join(scope, "edited.txt"), original, "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\n");

    const preview = await service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    });
    expect(preview.plan?.kind).toBe("recovery-restore");
    expect(preview.paths).toEqual(["edited.txt"]);

    const result = await service.executeOperation("restore-session", preview.previewId);

    expect(result.kind).toBe("recovery-restore");
    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe(original);
    // Restoring does not consume the record: the copy is still there.
    expect((await store.readContent(recoveryId, "edited.txt"))?.toString("utf8")).toBe(original);
  });

  it("restores a property value that the discard removed", async () => {
    const { scope, base, store, service } = await createFixture({ "flagged.txt": "content\n" });
    // The property must exist at BASE, because that is what a revert restores:
    // committing it first is what makes it part of the versioned state.
    await new Promise<void>((resolve, reject) => {
      const runner = new SvnRunner(svn);
      runner.run(["propset", "review:flag", "reviewed", "--", path.join(scope, "flagged.txt")], { cwd: scope })
        .then(() => runner.run(["commit", "-m", "Add review flag", "--", path.join(scope, "flagged.txt")], { cwd: scope }))
        .then(() => resolve(), reject);
    });
    await writeFile(path.join(scope, "flagged.txt"), "content\nlocal edit\n", "utf8");
    await new Promise<void>((resolve, reject) => {
      const runner = new SvnRunner(svn);
      // A property edit on top of the committed value, which the discard takes.
      runner.run(["propset", "review:flag", "changed-locally", "--", path.join(scope, "flagged.txt")], { cwd: scope })
        .then(() => resolve(), reject);
    });
    const recoveryId = await discardWithRecovery(service, base, scope, "flagged.txt");
    expect((await store.read(recoveryId))?.targets[0]?.properties).toEqual({ "review:flag": "changed-locally" });

    const preview = await service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    });
    await service.executeOperation("restore-session", preview.previewId);

    const properties = await new SvnRunner(svn).run(
      ["proplist", "--xml", "--verbose", "--depth", "empty", "--non-interactive", "--", path.join(scope, "flagged.txt")],
      { cwd: scope },
    );
    expect(properties.stdout).toContain("review:flag");
    expect(properties.stdout).toContain("changed-locally");
  });

  it("refuses to overwrite work done after the discard", async () => {
    const { scope, base, service } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nfirst local edit\n", "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    // The user edits the file again after the revert, so a restore would throw
    // that newer work away; the preview must block instead of approving it.
    await writeFile(path.join(scope, "edited.txt"), "pristine\nsecond local edit\n", "utf8");

    await expect(service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    })).rejects.toThrow(/changed after the recovered write/u);

    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\nsecond local edit\n");
  });

  it("cancels the write when a target changes between the review and the execution", async () => {
    const { scope, base, service } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nfirst local edit\n", "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");

    const preview = await service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    });
    // Same fingerprint drift, but after the one-time preview was issued.
    await writeFile(path.join(scope, "edited.txt"), "pristine\nthird local edit\n", "utf8");

    await expect(service.executeOperation("restore-session", preview.previewId))
      .rejects.toThrow(/changed after the review/u);
    expect(await readFile(path.join(scope, "edited.txt"), "utf8")).toBe("pristine\nthird local edit\n");
  });

  it("refuses a record that belongs to a different working copy", async () => {
    const { scope, base, service, store } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    const record = await store.read(recoveryId);
    expect(record).toBeDefined();

    // Re-point the manifest at another working copy the way a forged request
    // would, and confirm the service still refuses to act on it.
    await writeFile(
      store.manifestPath(recoveryId),
      JSON.stringify({ ...record, workingCopyRoot: path.dirname(scope) }, null, 2),
    );

    await expect(service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    })).rejects.toThrow(/different working copy/u);
  });

  it("reports an unknown record instead of inventing one", async () => {
    const { scope, base, service } = await createFixture({ "edited.txt": "pristine\n" });

    await expect(service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId: "rec_does_not_exist",
    })).rejects.toThrow(/no longer available/u);
  });

  it("refuses to restore when a directory now sits at the captured path", async () => {
    const { scope, base, service } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    // A directory at the path is a different object entirely, so the record's
    // identity no longer describes what is there.
    await rm(path.join(scope, "edited.txt"), { force: true });
    await mkdir(path.join(scope, "edited.txt"), { recursive: true });

    await expect(service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    })).rejects.toThrow(/changed after the recovered write/u);
  });

  it("refuses to restore a path the user deleted after the discard", async () => {
    const { scope, base, service } = await createFixture({ "edited.txt": "pristine\n" });
    await writeFile(path.join(scope, "edited.txt"), "pristine\nlocal edit\n", "utf8");
    const recoveryId = await discardWithRecovery(service, base, scope, "edited.txt");
    await rm(path.join(scope, "edited.txt"), { force: true });

    await expect(service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    })).rejects.toThrow(/changed after the recovered write/u);
  });

  it("puts a large binary file back byte for byte", async () => {
    const { scope, base, store, service } = await createFixture({ "large.bin": "seed\n" });
    // Deterministic non-text bytes above one copy chunk, so the streaming path
    // is exercised and no text conversion can hide a difference.
    const original = Buffer.alloc(200_000);
    for (let index = 0; index < original.length; index += 1) {
      original[index] = (index * 31 + 7) % 256;
    }
    await writeFile(path.join(scope, "large.bin"), original);
    const recoveryId = await discardWithRecovery(service, base, scope, "large.bin");
    expect((await store.readContent(recoveryId, "large.bin"))?.equals(original)).toBe(true);

    const preview = await service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
    });
    await service.executeOperation("restore-session", preview.previewId);

    expect((await readFile(path.join(scope, "large.bin"))).equals(original)).toBe(true);
  });

  it("keeps the restore working when only part of a record is requested", async () => {
    const { scope, base, store, service } = await createFixture({ "one.txt": "pristine one\n", "two.txt": "pristine two\n" });
    await writeFile(path.join(scope, "one.txt"), "pristine one\nlocal\n", "utf8");
    await writeFile(path.join(scope, "two.txt"), "pristine two\nlocal\n", "utf8");
    const preview = await service.previewOperation("restore-session", base, scope, {
      kind: "revert",
      paths: ["one.txt", "two.txt"],
    });
    const revertResult = await service.executeOperation("restore-session", preview.previewId);
    const recoveryId = revertedRecoveryId(revertResult);
    expect((await store.read(recoveryId))?.targets.map((target) => target.path)).toEqual(["one.txt", "two.txt"]);

    // Restoring one of the two targets must leave the other one alone.
    const partial = await service.previewOperation("restore-session", base, scope, {
      kind: "recovery-restore",
      recoveryId,
      paths: ["one.txt"],
    });
    expect(partial.paths).toEqual(["one.txt"]);
    await service.executeOperation("restore-session", partial.previewId);

    expect(await readFile(path.join(scope, "one.txt"), "utf8")).toBe("pristine one\nlocal\n");
    expect(await readFile(path.join(scope, "two.txt"), "utf8")).toBe("pristine two\n");
  });
});
