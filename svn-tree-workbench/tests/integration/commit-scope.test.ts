import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { WorkbenchHttpError } from "../../server/src/http-errors.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-commit-scope-", seedFiles });
  fixtures.push(fixture);
  return {
    fixture,
    scope: fixture.workingCopy,
    service: new SvnService(new SvnRunner(svn)),
  };
}

// Commit messages must never equal an existing path (svn E205005).
const message = (label: string) => `commit-scope-${label}-${randomUUID()}`;

async function remotePaths(fixture: IsolatedSvnFixture): Promise<string[]> {
  return (await fixture.remoteList("", { recursive: true })).map((entry) => entry.path);
}

describe.skipIf(!toolsAvailable)("Commit scope planning in an isolated SVN working copy", () => {
  it("does not carry unselected siblings inside an added directory", async () => {
    const { fixture, scope, service } = await createFixture();
    await mkdir(path.join(scope, "A"));
    await writeFile(path.join(scope, "A", "f1.txt"), "one\n", "utf8");
    await writeFile(path.join(scope, "A", "f2.txt"), "two\n", "utf8");
    await fixture.svn(["add", "A"], { cwd: scope });

    const preview = await service.previewCommit("session", scope, ["A", "A/f1.txt"], message("t03"));
    expect(preview.paths).toEqual(["A", "A/f1.txt"]);
    const result = await service.executeCommit("session", preview.previewId);
    expect(result.revision).toBeGreaterThan(0);

    const remote = await remotePaths(fixture);
    expect(remote).toContain("A");
    expect(remote).toContain("A/f1.txt");
    expect(remote).not.toContain("A/f2.txt");
  }, 60_000);

  it("adds the full required parent chain without carrying siblings", async () => {
    const { fixture, scope, service } = await createFixture();
    await mkdir(path.join(scope, "A", "B", "C"), { recursive: true });
    await writeFile(path.join(scope, "A", "B", "C", "f.txt"), "chosen\n", "utf8");
    await writeFile(path.join(scope, "A", "B", "C", "g.txt"), "sibling\n", "utf8");
    await fixture.svn(["add", "A"], { cwd: scope });

    const preview = await service.previewCommit("session", scope, ["A/B/C/f.txt"], message("t04"));
    expect(preview.paths).toEqual(["A", "A/B", "A/B/C", "A/B/C/f.txt"]);
    expect(preview.plan).toMatchObject({
      planId: preview.previewId,
      kind: "commit",
      requestedTargets: [{ path: "A/B/C/f.txt", kind: "file" }],
      requiredTargets: [
        { path: "A", kind: "directory", reason: "added-ancestor", requiredBy: "A/B/C/f.txt" },
        { path: "A/B", kind: "directory", reason: "added-ancestor", requiredBy: "A/B/C/f.txt" },
        { path: "A/B/C", kind: "directory", reason: "added-ancestor", requiredBy: "A/B/C/f.txt" },
      ],
      blockers: [],
      risks: ["writes-repository"],
      recovery: "none",
      effectCoverage: "complete",
      confirmationTier: "in-task",
    });
    expect(preview.plan?.intentRevision).toBeGreaterThan(0);
    const result = await service.executeCommit("session", preview.previewId);
    expect(result.outcome).toEqual({
      planId: preview.previewId,
      commandState: "succeeded",
      verificationState: "complete",
      completedTargets: preview.paths,
      unresolvedTargets: [],
    });

    const remote = await remotePaths(fixture);
    expect(remote).toContain("A/B/C/f.txt");
    expect(remote).not.toContain("A/B/C/g.txt");
  }, 60_000);

  it("commits directory properties without carrying child modifications", async () => {
    const { fixture, scope, service } = await createFixture({ "d/child.txt": "v1\n" });
    await fixture.svn(["propset", "review:flag", "reviewed", "d"], { cwd: scope });
    await writeFile(path.join(scope, "d", "child.txt"), "v1\nv2\n", "utf8");

    const preview = await service.previewCommit("session", scope, ["d"], message("t05"));
    expect(preview.paths).toEqual(["d"]);
    await service.executeCommit("session", preview.previewId);

    expect(await fixture.remotePropget("d", "review:flag")).toBe("reviewed");
    expect((await fixture.remoteCat("d/child.txt")).toString("utf8")).toBe("v1\n");
  }, 60_000);

  it("T06a: blocks a partial selection inside a copied directory", async () => {
    const { fixture, scope, service } = await createFixture({ "origin/a.txt": "1\n", "origin/b.txt": "2\n" });
    await fixture.svn(["copy", "origin", "copydir"], { cwd: scope });
    await writeFile(path.join(scope, "copydir", "a.txt"), "1\nmodified\n", "utf8");

    await expect(service.previewCommit("session", scope, ["copydir/a.txt"], message("t06a")))
      .rejects.toThrow(/copied directory/i);
    await expect(service.previewCommit("session", scope, ["copydir/a.txt"], message("t06a")))
      .rejects.toThrow(/copydir\/a\.txt/);
    expect(await fixture.remoteHeadRevision()).toBe(1);
  }, 60_000);

  it("T06b: commits an explicitly selected copy root recursively", async () => {
    const { fixture, scope, service } = await createFixture({ "origin/a.txt": "1\n", "origin/b.txt": "2\n" });
    await fixture.svn(["copy", "origin", "copydir"], { cwd: scope });

    const preview = await service.previewCommit("session", scope, ["copydir"], message("t06b"));
    expect(preview.paths).toEqual(["copydir"]);
    await service.executeCommit("session", preview.previewId);

    const remote = await remotePaths(fixture);
    expect(remote).toContain("copydir/a.txt");
    expect(remote).toContain("copydir/b.txt");
  }, 60_000);

  it("mixed: an explicitly selected copy root commits, nested additions stay behind", async () => {
    // Measured on SVN 1.14.5: committing the copy root with --depth empty succeeds
    // ("copies are always performed recursively in the repository") but a scheduled
    // addition nested inside the copy (C/new) is silently left uncommitted. Pairing
    // nested additions with an explicitly selected copy root is left to the planner.
    const { fixture, scope, service } = await createFixture({ "origin/a.txt": "1\n", "origin/b.txt": "2\n" });
    await fixture.svn(["copy", "origin", "C"], { cwd: scope });
    await mkdir(path.join(scope, "C", "new"));
    await writeFile(path.join(scope, "C", "new", "x.txt"), "nested\n", "utf8");
    await fixture.svn(["add", "C/new"], { cwd: scope });

    const preview = await service.previewCommit("session", scope, ["C"], message("t06-mixed"));
    expect(preview.paths).toEqual(["C"]);
    await service.executeCommit("session", preview.previewId);

    const remote = await remotePaths(fixture);
    expect(remote).toContain("C/a.txt");
    expect(remote).toContain("C/b.txt");
    expect(remote).not.toContain("C/new");
    expect(remote).not.toContain("C/new/x.txt");
  }, 60_000);

  it("commits both ends of a move together and fails one side loudly", async () => {
    const { fixture, scope, service } = await createFixture({ "moveme.txt": "content\n", "solo.txt": "alone\n" });
    await fixture.svn(["move", "moveme.txt", "moved.txt"], { cwd: scope });

    const preview = await service.previewCommit("session", scope, ["moveme.txt", "moved.txt"], message("t07"));
    expect(preview.paths).toEqual(["moved.txt", "moveme.txt"]);
    await service.executeCommit("session", preview.previewId);

    const remote = await remotePaths(fixture);
    expect(remote).toContain("moved.txt");
    expect(remote).not.toContain("moveme.txt");

    // One-sided move commits are not auto-paired (left to the planner);
    // SVN rejects them loudly with E200009 "both sides of the move must be
    // committed together" (measured on SVN 1.14.5).
    await fixture.svn(["move", "solo.txt", "solo-moved.txt"], { cwd: scope });
    const oneSided = await service.previewCommit("session", scope, ["solo-moved.txt"], message("t07-one-sided"));
    await expect(service.executeCommit("session", oneSided.previewId))
      .rejects.toThrow(/E200009|both sides of the move/i);
  }, 60_000);

  it("blocks deleted children without the deletion root, commits the root recursively", async () => {
    const { fixture, scope, service } = await createFixture({ "del/f1.txt": "1\n", "del/f2.txt": "2\n" });
    await fixture.svn(["rm", "del"], { cwd: scope });

    // Without the blocker this selection makes `svn commit` exit 0 with empty
    // output and no new revision (silent no-op, measured on SVN 1.14.5).
    await expect(service.previewCommit("session", scope, ["del/f1.txt"], message("t08")))
      .rejects.toThrow(/deleted directory/i);
    await expect(service.previewCommit("session", scope, ["del/f1.txt"], message("t08")))
      .rejects.toThrow(/del\/f1\.txt/);
    // The planner rejection is a typed HTTP error: the first blocker travels in
    // args for localized UI rendering while the full list stays in the message.
    const blocked = await service.previewCommit("session", scope, ["del/f1.txt"], message("t08"))
      .catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(WorkbenchHttpError);
    expect(blocked).toMatchObject({
      code: "OPERATION_PLAN_BLOCKED",
      args: { blocker: "deleted-ancestor-not-selected", path: "del/f1.txt", relatedPath: "del" },
    });

    const preview = await service.previewCommit("session", scope, ["del"], message("t08-root"));
    expect(preview.paths).toEqual(["del"]);
    expect(preview.plan?.effects).toContainEqual({
      target: "del",
      kind: "schedule-delete",
      scope: "repository",
      appliesTo: "subtree",
    });
    expect(preview.plan?.risks).toEqual(["writes-repository", "affects-subtree"]);
    expect(preview.plan?.confirmationTier).toBe("consequence");
    await service.executeCommit("session", preview.previewId);

    const remote = await remotePaths(fixture);
    expect(remote).not.toContain("del");
    expect(remote).not.toContain("del/f1.txt");
    expect(remote).not.toContain("del/f2.txt");
  }, 60_000);

  it("keeps space-containing paths exact through the commit", async () => {
    // Emoji (non-ANSI) paths are covered by a fake-runner unit test instead:
    // the TortoiseSVN 1.14.5 CLI in this environment decodes argv through the
    // active ANSI code page (CP936) and cannot even address such paths
    // (W155010 "not found"), although `svn status --xml` reports their real
    // UTF-8 names. The non-ANSI branch selection itself is asserted in
    // tests/unit/commit-argv-branch.test.ts.
    const { fixture, scope, service } = await createFixture();
    const directory = "docs space";
    await mkdir(path.join(scope, directory));
    await writeFile(path.join(scope, directory, "hello world.txt"), "chosen\n", "utf8");
    await writeFile(path.join(scope, directory, "other.txt"), "sibling\n", "utf8");
    await fixture.svn(["add", directory], { cwd: scope });

    const preview = await service.previewCommit("session", scope, [`${directory}/hello world.txt`], message("t09"));
    expect(preview.paths).toEqual([directory, `${directory}/hello world.txt`]);
    const result = await service.executeCommit("session", preview.previewId);
    expect(result.revision).toBeGreaterThan(0);

    const remote = await remotePaths(fixture);
    expect(remote).toContain(`${directory}/hello world.txt`);
    expect(remote).not.toContain(`${directory}/other.txt`);
  }, 60_000);

  it("keeps externals out of commit planning and out of commits", async () => {
    // The service always runs status with --ignore-externals and parseStatusXml
    // drops item="external" entries, so paths inside an external working copy
    // never appear in the snapshot: selecting one cannot match added-parent
    // expansion or ancestor rules, and is rejected as not present in status.
    const fixture = await createIsolatedSvnFixture({
      prefix: "svn-tree-commit-ext-",
      seedFiles: { "main.txt": "main\n" },
      externals: { name: "vendor", files: { "lib.txt": "ext\n" } },
    });
    fixtures.push(fixture);
    const scope = fixture.workingCopy;
    const service = new SvnService(new SvnRunner(svn));
    const externalHead = async () =>
      Number((await fixture.svn(["info", "--show-item", "revision", fixture.externalRepositoryUrl!])).trim());
    const externalHeadBefore = await externalHead();

    await writeFile(path.join(scope, "vendor", "lib.txt"), "ext\nlocal\n", "utf8");
    await expect(service.previewCommit("session", scope, ["vendor/lib.txt"], message("t10")))
      .rejects.toThrow(/no longer present/i);
    await expect(service.previewCommit("session", scope, ["vendor"], message("t10")))
      .rejects.toThrow(/no longer present/i);

    await writeFile(path.join(scope, "main.txt"), "main\nlocal\n", "utf8");
    const preview = await service.previewCommit("session", scope, ["main.txt"], message("t10-main"));
    expect(preview.paths).toEqual(["main.txt"]);
    await service.executeCommit("session", preview.previewId);

    expect(await externalHead()).toBe(externalHeadBefore);
    expect((await fixture.remoteCat("main.txt")).toString("utf8")).toBe("main\nlocal\n");
  }, 60_000);
});
