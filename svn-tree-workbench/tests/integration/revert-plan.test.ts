import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpError } from "../../server/src/http-errors.js";
import { SvnRunner, type RunSvnOptions, type SvnRunResult, type SvnRunnerClient } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-revert-plan-", seedFiles });
  fixtures.push(fixture);
  return {
    fixture,
    scope: fixture.workingCopy,
    base: fixture.root,
    service: new SvnService(new SvnRunner(svn)),
  };
}

/**
 * Delegates to the real SVN client but fails the nth `svn <command>` call.
 * Used to pin what a revert reports when a multi-chunk target list fails
 * partway through: the chunks that already ran must not be swallowed.
 */
function failingAfter(
  delegate: SvnRunnerClient,
  command: string,
  successfulCalls: number,
  failure: () => Error,
): SvnRunnerClient {
  let seen = 0;
  return {
    executable: delegate.executable,
    async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
      if (args[0] === command) {
        seen += 1;
        if (seen > successfulCalls) throw failure();
      }
      return delegate.run(args, options);
    },
  };
}

/**
 * Mirrors the service's own chunking rule (24k characters of
 * `path.length + 3`) so the test can assert which command is the failing
 * chunk without reaching into the service internals. If the rule moves, the
 * assertion below fails loudly instead of silently testing one chunk.
 */
async function fixtureSvn(args: readonly string[], cwd: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(svn, [...args], { cwd, shell: false, windowsHide: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function chunkCount(paths: readonly string[], maximumCharacters = 24_000): number {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentCharacters = 0;
  for (const itemPath of paths) {
    const characters = itemPath.length + 3;
    if (current.length > 0 && currentCharacters + characters > maximumCharacters) {
      chunks.push(current);
      current = [];
      currentCharacters = 0;
    }
    current.push(itemPath);
    currentCharacters += characters;
  }
  if (current.length > 0) chunks.push(current);
  return chunks.length;
}

describe.skipIf(!toolsAvailable)("Revert operation plans in an isolated SVN working copy", () => {
  it("compiles a measured effect matrix for a mixed revert preview and returns an outcome after execution", async () => {
    const { fixture, scope, base, service } = await createFixture({
      "modified.txt": "pristine\n",
      "propdir/child.txt": "child\n",
    });
    await writeFile(path.join(scope, "modified.txt"), "pristine\nlocal edit\n", "utf8");
    await writeFile(path.join(scope, "added.txt"), "scheduled for addition\n", "utf8");
    await fixture.svn(["add", "added.txt"], { cwd: scope });
    await fixture.svn(["propset", "review:flag", "reviewed", "propdir"], { cwd: scope });

    const preview = await service.previewOperation("revert-plan-session", base, scope, {
      kind: "revert",
      paths: ["modified.txt", "added.txt", "propdir"],
    });
    expect(preview.kind).toBe("revert");
    // revert semantics live in plan.effects; the two blanket warnings
    // are gone because they were wrong for copied items.
    expect(preview.warnings).toEqual([]);
    expect(preview.plan).toMatchObject({
      planId: preview.previewId,
      kind: "revert",
      requestedTargets: [
        { path: "added.txt", kind: "file" },
        { path: "modified.txt", kind: "file" },
        { path: "propdir", kind: "directory" },
      ],
      requiredTargets: [],
      blockers: [],
      risks: ["discards-uncommitted-content", "no-verified-recovery"],
      // the modified file and the property-only directory can both be
      // protected by a local byte copy; the plain addition cannot.
      recovery: "content",
      effectCoverage: "complete",
      confirmationTier: "consequence",
    });
    expect(preview.plan?.recoveryAssessment).toMatchObject({
      // A real directory target is structural even when only its properties
      // changed, because status cannot enumerate what a subtree revert takes.
      capturedTargets: ["modified.txt"],
      notCaptured: [
        { path: "added.txt", reason: "schedule-change" },
        { path: "propdir", reason: "structural-change" },
      ],
      restorable: true,
    });
    expect(preview.plan?.intentRevision).toBeGreaterThan(0);
    // A property-only directory is node-scoped: nothing below it changes.
    expect(preview.plan?.effects).toEqual(expect.arrayContaining([
      { target: "modified.txt", kind: "content-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content"], localFile: "restored-from-base" } },
      { target: "added.txt", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned" } },
      { target: "propdir", kind: "property-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["properties"], localFile: "none" } },
    ]));

    const result = await service.executeOperation("revert-plan-session", preview.previewId);
    expect(result).toMatchObject({ kind: "revert", paths: preview.paths, recovery: "content" });
    expect(result.outcome).toEqual({
      planId: preview.previewId,
      commandState: "succeeded",
      verificationState: "complete",
      completedTargets: preview.paths,
      unresolvedTargets: [],
    });
    expect(await readFile(path.join(scope, "modified.txt"), "utf8")).toBe("pristine\n");
    expect(await readFile(path.join(scope, "added.txt"), "utf8")).toBe("scheduled for addition\n");
    const status = await service.status(scope);
    expect(status.items.some((item) => item.path === "modified.txt")).toBe(false);
    expect(status.items.find((item) => item.path === "added.txt")?.itemStatus).toBe("unversioned");
    expect(status.items.some((item) => item.path === "propdir")).toBe(false);
  }, 60_000);

  it("still rejects execution when the reviewed content drifts after the preview", async () => {
    const { scope, base, service } = await createFixture({ "drift.txt": "pristine\n" });
    await writeFile(path.join(scope, "drift.txt"), "pristine\nfirst edit\n", "utf8");

    const preview = await service.previewOperation("revert-drift-session", base, scope, {
      kind: "revert",
      paths: ["drift.txt"],
    });
    expect(preview.plan?.confirmationTier).toBe("consequence");

    await writeFile(path.join(scope, "drift.txt"), "pristine\nsecond edit after preview\n", "utf8");
    await expect(service.executeOperation("revert-drift-session", preview.previewId))
      .rejects.toThrow(/changed after preview/i);
    expect(await readFile(path.join(scope, "drift.txt"), "utf8")).toBe("pristine\nsecond edit after preview\n");
  }, 60_000);

  it("expands a plainly added directory into exact descendants and reverts them bottom-up", async () => {
    // Measured in revert-semantics: children of a plain add are enumerable,
    // and `revert --depth empty` on a directory with scheduled children fails
    // atomically unless children are reverted first.
    const { fixture, scope, base, service } = await createFixture({ "existing.txt": "base\n" });
    await mkdir(path.join(scope, "newdir", "sub"), { recursive: true });
    await writeFile(path.join(scope, "newdir", "a.txt"), "a\n", "utf8");
    await writeFile(path.join(scope, "newdir", "sub", "b.txt"), "b\n", "utf8");
    await fixture.svn(["add", "newdir"], { cwd: scope });

    const preview = await service.previewOperation("revert-expand-session", base, scope, {
      kind: "revert",
      paths: ["newdir"],
    });
    expect(preview.paths).toEqual(["newdir", "newdir/a.txt", "newdir/sub", "newdir/sub/b.txt"]);
    expect(preview.plan?.requestedTargets).toEqual([{ path: "newdir", kind: "directory" }]);
    expect(preview.plan?.effectCoverage).toBe("complete");
    expect(preview.plan?.effects).toEqual(expect.arrayContaining([
      { target: "newdir", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned", impliedSubtreeCount: 3 } },
    ]));

    const result = await service.executeOperation("revert-expand-session", preview.previewId);
    expect(result.outcome).toMatchObject({ commandState: "succeeded", verificationState: "complete" });
    const status = await service.status(scope);
    // The status API expands unversioned directories into their enumerable
    // descendants, so the whole reverted subtree shows up as unversioned.
    const remaining = status.items
      .filter((item) => item.path === "newdir" || item.path.startsWith("newdir/"))
      .map((item) => `${item.path}:${item.itemStatus}`)
      .sort();
    expect(remaining).toEqual([
      "newdir/a.txt:unversioned",
      "newdir/sub/b.txt:unversioned",
      "newdir/sub:unversioned",
      "newdir:unversioned",
    ]);
    expect(await readFile(path.join(scope, "newdir", "sub", "b.txt"), "utf8")).toBe("b\n");
  }, 60_000);

  it("blocks the preview when an unversioned file obstructs a deleted path", async () => {
    // Measured in revert-semantics: SVN silently overwrites the impostor, so
    // the preview must refuse instead of approving a destructive surprise.
    const { fixture, scope, base, service } = await createFixture({ "victim.txt": "pristine\n" });
    await fixture.svn(["rm", "victim.txt", "--quiet"], { cwd: scope });
    await writeFile(path.join(scope, "victim.txt"), "unversioned impostor\n", "utf8");

    const blocked = await service.previewOperation("revert-obstructed-session", base, scope, {
      kind: "revert",
      paths: ["victim.txt"],
    }).catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(WorkbenchHttpError);
    expect(blocked).toMatchObject({
      code: "OPERATION_PLAN_BLOCKED",
      args: { blocker: "revert-obstructed", path: "victim.txt", relatedPath: "victim.txt" },
    });
    // The impostor is untouched: the block happened before any write.
    expect(await readFile(path.join(scope, "victim.txt"), "utf8")).toBe("unversioned impostor\n");
  }, 60_000);

  it("presents the unselected move counterpart without widening the revert targets", async () => {
    const { fixture, scope, base, service } = await createFixture({ "old.txt": "base\n" });
    await fixture.svn(["mv", "old.txt", "new.txt"], { cwd: scope });

    const preview = await service.previewOperation("revert-move-session", base, scope, {
      kind: "revert",
      paths: ["new.txt"],
    });
    expect(preview.paths).toEqual(["new.txt"]);
    expect(preview.plan?.effects).toEqual([
      { target: "new.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-copy"], localFile: "removed", moveCounterpart: "old.txt" } },
    ]);

    const result = await service.executeOperation("revert-move-session", preview.previewId);
    expect(result.outcome).toMatchObject({ commandState: "succeeded" });
    // Reverting the copy end removes the local copy; the other end stays deleted.
    const status = await service.status(scope);
    expect(status.items.find((item) => item.path === "new.txt")).toBeUndefined();
    expect(status.items.find((item) => item.path === "old.txt")).toMatchObject({ itemStatus: "deleted" });
  }, 60_000);

  it("filters non-versioned selections into notRequested and rejects when nothing is revertable", async () => {
    const { scope, base, service } = await createFixture({ "keep.txt": "base\n" });
    await writeFile(path.join(scope, "keep.txt"), "base\nedit\n", "utf8");
    await writeFile(path.join(scope, "scratch.txt"), "never versioned\n", "utf8");

    const preview = await service.previewOperation("revert-partial-session", base, scope, {
      kind: "revert",
      paths: ["keep.txt", "scratch.txt"],
    });
    expect(preview.paths).toEqual(["keep.txt"]);
    expect(preview.plan?.notRequested).toEqual([{ path: "scratch.txt", reason: "not-versioned" }]);

    await expect(service.previewOperation("revert-none-session", base, scope, {
      kind: "revert",
      paths: ["scratch.txt"],
    })).rejects.toThrow(/Only versioned changed paths can be reverted/u);
  }, 60_000);

  it("rejects execution when an expanded descendant drifts after the preview", async () => {
    const { fixture, scope, base, service } = await createFixture({ "existing.txt": "base\n" });
    await mkdir(path.join(scope, "newdir"), { recursive: true });
    await writeFile(path.join(scope, "newdir", "a.txt"), "a\n", "utf8");
    await fixture.svn(["add", "newdir"], { cwd: scope });

    const preview = await service.previewOperation("revert-expand-drift-session", base, scope, {
      kind: "revert",
      paths: ["newdir"],
    });
    expect(preview.paths).toEqual(["newdir", "newdir/a.txt"]);

    await writeFile(path.join(scope, "newdir", "a.txt"), "a\ndrifted after preview\n", "utf8");
    await expect(service.executeOperation("revert-expand-drift-session", preview.previewId))
      .rejects.toThrow(/changed after preview/i);
    const status = await service.status(scope);
    expect(status.items.find((item) => item.path === "newdir")?.itemStatus).toBe("added");
  }, 60_000);

  it("binds a copied directory to its subtree fingerprint and reverts it with its copy removed", async () => {
    const { fixture, scope, base, service } = await createFixture({ "source/f.txt": "inner\n" });
    await fixture.svn(["cp", "source", "copydir"], { cwd: scope });

    const preview = await service.previewOperation("revert-copy-session", base, scope, {
      kind: "revert",
      paths: ["copydir"],
    });
    // Copied descendants are not enumerable in status: the directory stays a
    // subtree target with honestly degraded coverage.
    expect(preview.paths).toEqual(["copydir"]);
    expect(preview.plan?.effects).toEqual([
      { target: "copydir", kind: "structure", scope: "working-copy", appliesTo: "subtree",
        revert: { aspects: ["schedule-copy"], localFile: "removed" } },
    ]);
    expect(preview.plan?.effectCoverage).toBe("bounded-scope");
    expect(preview.plan?.risks).toContain("affects-subtree");

    // Subtree drift inside the copy invalidates the preview.
    await writeFile(path.join(scope, "copydir", "added-after-preview.txt"), "drift\n", "utf8");
    await expect(service.executeOperation("revert-copy-session", preview.previewId))
      .rejects.toThrow(/changed after preview/i);

    const fresh = await service.previewOperation("revert-copy-session", base, scope, {
      kind: "revert",
      paths: ["copydir"],
    });
    const result = await service.executeOperation("revert-copy-session", fresh.previewId);
    expect(result.outcome).toMatchObject({ commandState: "succeeded", verificationState: "complete" });
    // The local copy is deleted, unlike a plain addition.
    await expect(readFile(path.join(scope, "copydir", "f.txt"), "utf8")).rejects.toThrow();
    expect((await service.status(scope)).items).toEqual([]);
  }, 60_000);

  it("restores a deleted directory subtree through the bounded-scope exception", async () => {
    const { fixture, scope, base, service } = await createFixture({ "gone/sub/deep.txt": "deep\n" });
    await fixture.svn(["rm", "gone", "--quiet"], { cwd: scope });

    const preview = await service.previewOperation("revert-deleted-dir-session", base, scope, {
      kind: "revert",
      paths: ["gone"],
    });
    expect(preview.paths).toEqual(["gone"]);
    expect(preview.plan?.effects).toEqual([
      { target: "gone", kind: "structure", scope: "working-copy", appliesTo: "subtree",
        revert: { aspects: ["schedule-delete"], localFile: "restored-from-base" } },
    ]);
    expect(preview.plan?.effectCoverage).toBe("bounded-scope");

    const result = await service.executeOperation("revert-deleted-dir-session", preview.previewId);
    expect(result.outcome).toMatchObject({ commandState: "succeeded", verificationState: "complete" });
    expect(await readFile(path.join(scope, "gone", "sub", "deep.txt"), "utf8")).toBe("deep\n");
    expect((await service.status(scope)).items).toEqual([]);
  }, 60_000);

  // server half: the outcome must be measured after the revert
  // instead of assuming every approved path reached a clean state.
  it("re-checks every target after the revert and does not call an unresolved target complete", async () => {
    const { fixture, scope, base, service } = await createFixture({ "clean.txt": "base\n", "dirty.txt": "base\n" });
    await writeFile(path.join(scope, "clean.txt"), "base\nreverted\n", "utf8");
    await writeFile(path.join(scope, "dirty.txt"), "base\nreverted\n", "utf8");

    // A real SVN command runs between the revert and the verification status
    // pass and re-dirties one approved target, which is exactly the wedge where
    // the previous "everything succeeded" outcome would have lied.
    const realRunner = new SvnRunner(svn);
    let revertCalls = 0;
    const racingRunner: SvnRunnerClient = {
      executable: realRunner.executable,
      async run(args, options = {}) {
        const result = await realRunner.run(args, options);
        if (args[0] === "revert") {
          revertCalls += 1;
          await writeFile(path.join(scope, "dirty.txt"), "base\nchanged again after the revert\n", "utf8");
        }
        return result;
      },
    };

    const racingService = new SvnService(racingRunner);

    const preview = await racingService.previewOperation("revert-verify-session", base, scope, {
      kind: "revert",
      paths: ["clean.txt", "dirty.txt"],
    });
    const result = await racingService.executeOperation("revert-verify-session", preview.previewId);

    expect(revertCalls).toBe(1);
    expect(preview.paths).toEqual(["clean.txt", "dirty.txt"]);
    expect(result.outcome).toEqual({
      planId: preview.previewId,
      commandState: "succeeded",
      verificationState: "complete",
      completedTargets: ["clean.txt"],
      unresolvedTargets: ["dirty.txt"],
    });
    expect(await readFile(path.join(scope, "clean.txt"), "utf8")).toBe("base\n");
    expect(await readFile(path.join(scope, "dirty.txt"), "utf8")).toBe("base\nchanged again after the revert\n");
    // The working copy itself proves the revert landed; the outcome is about
    // what the workbench can vouch for per target.
    expect((await service.status(scope)).items.map((item) => item.path)).toEqual(["dirty.txt"]);
  }, 60_000);

  it("reports partial verification instead of a fabricated complete result when re-reading the status fails", async () => {
    const { fixture, scope, base } = await createFixture({ "one.txt": "base\n", "two.txt": "base\n" });
    await writeFile(path.join(scope, "one.txt"), "base\none\n", "utf8");
    await writeFile(path.join(scope, "two.txt"), "base\ntwo\n", "utf8");
    void fixture;

    // The preview's own status reads and the executor's pre-revert reads are
    // untouched; every status read after the revert command fails, so the
    // command outcome stays known-good and the per-target verdict is honestly
    // unknown.
    const realRunner = new SvnRunner(svn);
    let reverted = false;
    let failedStatusReads = 0;
    const service = new SvnService({
      executable: realRunner.executable,
      async run(args, options = {}) {
        if (args[0] === "revert") reverted = true;
        if (args[0] === "status" && reverted) {
          failedStatusReads += 1;
          throw new Error("injected status failure");
        }
        return realRunner.run(args, options);
      },
    });

    const preview = await service.previewOperation("revert-unverified-session", base, scope, {
      kind: "revert",
      paths: ["one.txt", "two.txt"],
    });
    const result = await service.executeOperation("revert-unverified-session", preview.previewId);

    expect(failedStatusReads).toBeGreaterThan(0);
    expect(result.outcome).toEqual({
      planId: preview.previewId,
      commandState: "succeeded",
      verificationState: "partial",
      completedTargets: [],
      unresolvedTargets: ["one.txt", "two.txt"],
    });
    // The revert really did run and really did land.
    expect(await readFile(path.join(scope, "one.txt"), "utf8")).toBe("base\n");
    expect(await readFile(path.join(scope, "two.txt"), "utf8")).toBe("base\n");
  }, 60_000);

  // The chunked command branch is the only place where a revert can partially
  // succeed, because the `--targets` file branch is a single atomic command.
  // Reaching it needs more than 24k characters of target paths, and the CLI
  // cannot address the non-native-encodable paths that would trigger it with a
  // few targets (measured in revert-semantics), so the chunk it fails is
  // injected. The setup keeps every path under the 260-character Windows limit
  // while crossing the chunking threshold.
  it.skipIf(process.platform !== "win32")(
    "keeps the chunks that already ran when a later revert chunk fails",
    async () => {
      const { scope, base } = await createFixture({});
      const directory = path.join(scope, "chunked");
      await mkdir(directory);
      const names = Array.from({ length: 130 }, (_, index) =>
        `target-${String(index).padStart(4, "0")}-${"x".repeat(193)}.txt`);
      for (const name of names) await writeFile(path.join(directory, name), "base\n", "utf8");
      await fixtureSvn(["add", "--non-interactive", "--", directory], scope);
      await fixtureSvn(["commit", "--non-interactive", "-m", "chunked targets", "--", directory], scope);
      for (const name of names) await writeFile(path.join(directory, name), "base\nedited\n", "utf8");

      const absolutePaths = names.map((name) => path.join(directory, name));
      const expectedChunks = chunkCount(absolutePaths);
      expect(expectedChunks).toBeGreaterThan(1);

      const service = new SvnService(failingAfter(
        new SvnRunner(svn),
        "revert",
        expectedChunks - 1,
        () => new Error("E155009: injected failure on the final revert chunk"),
      ));
      const preview = await service.previewOperation("revert-chunk-session", base, scope, {
        kind: "revert",
        paths: names.map((name) => `chunked/${name}`),
      });
      expect(preview.paths).toEqual(names.map((name) => `chunked/${name}`));

      const result = await service.executeOperation("revert-chunk-session", preview.previewId);

      // The chunks that already ran must not be swallowed by the failing one.
      expect(result.outcome?.commandState).toBe("failed");
      expect(result.outcome?.completedTargets.length).toBeGreaterThan(0);
      expect(result.outcome?.completedTargets.length).toBeLessThan(names.length);
      expect(result.outcome?.unresolvedTargets.length)
        .toBe(names.length - (result.outcome?.completedTargets.length ?? 0));
      expect(result.output).toContain("injected failure");
      // The completed chunk really was reverted on disk.
      for (const relativePath of result.outcome?.completedTargets ?? []) {
        expect(await readFile(path.join(scope, relativePath), "utf8")).toBe("base\n");
      }
    },
    180_000,
  );
});
