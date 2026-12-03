import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BranchMergeOperations } from "../../server/src/branch-merge.js";
import { normalizeRepositoryRootUrl } from "../../server/src/repository-browser.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("branch, tag, and merge isolated SVN integration", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let repositoryUuid = "";
  let otherRepositoryUrl = "";
  let trunkWorkingCopy = "";
  let branchWorkingCopy = "";
  let operations: BranchMergeOperations;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-branch-merge-"));
    const repository = path.join(temporaryRoot, "repository");
    const otherRepository = path.join(temporaryRoot, "other-repository");
    const seed = path.join(temporaryRoot, "seed");
    trunkWorkingCopy = path.join(temporaryRoot, "trunk working copy");
    branchWorkingCopy = path.join(temporaryRoot, "feature working copy 中文");

    await mkdir(path.join(seed, "trunk"), { recursive: true });
    await mkdir(path.join(seed, "branches"), { recursive: true });
    await mkdir(path.join(seed, "tags"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "clean.txt"), "base clean line\n", "utf8");
    await writeFile(path.join(seed, "trunk", "conflict.txt"), "shared base line\n", "utf8");

    await run(svnadmin, ["create", repository]);
    await run(svnadmin, ["create", otherRepository]);
    repositoryUrl = normalizeRepositoryRootUrl(pathToFileURL(repository).href);
    otherRepositoryUrl = normalizeRepositoryRootUrl(pathToFileURL(otherRepository).href);
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed branch and merge fixtures", "--non-interactive"]);
    repositoryUuid = (await run(
      svn,
      ["info", "--show-item", "repos-uuid", "--non-interactive", "--", repositoryUrl],
    )).stdout.trim();
    operations = new BranchMergeOperations(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("rejects cross-repository URLs, unsafe paths, UUID changes, and an existing target using real info XML", async () => {
    const identity = { repositoryRoot: repositoryUrl, repositoryUuid };
    await expect(operations.prepareCopy(identity, {
      kind: "branch",
      sourceUrl: `${otherRepositoryUrl}/trunk`,
      targetUrl: `${repositoryUrl}/branches/outside`,
      message: "Must reject another repository",
    })).rejects.toThrow(/outside/i);

    await expect(operations.prepareCopy(identity, {
      kind: "branch",
      sourceUrl: `${repositoryUrl}/trunk`,
      targetUrl: `${repositoryUrl}/trunk/nested-copy`,
      message: "Must reject a recursive target",
    })).rejects.toThrow(/source subtree/i);

    await expect(operations.prepareMerge(identity, {
      sourceUrl: `${repositoryUrl}/trunk`,
      targetPath: "relative-working-copy",
      revisionRange: "0:HEAD",
    })).rejects.toThrow(/absolute working-copy path/i);

    await expect(operations.prepareCopy({ repositoryRoot: repositoryUrl, repositoryUuid: "not-the-repository-uuid" }, {
      kind: "tag",
      sourceUrl: `${repositoryUrl}/trunk`,
      targetUrl: `${repositoryUrl}/tags/uuid-mismatch`,
      message: "Must reject UUID mismatch",
    })).rejects.toThrow(/UUID/i);

    await expect(operations.prepareCopy(identity, {
      kind: "tag",
      sourceUrl: `${repositoryUrl}/trunk`,
      targetUrl: `${repositoryUrl}/branches`,
      message: "Must not overwrite branches",
    })).rejects.toThrow(/already exists/i);
  }, 60_000);

  it("creates branch and tag history, dry-runs and applies a merge, then postpones a real local conflict", async () => {
    const identity = { repositoryRoot: repositoryUrl, repositoryUuid };
    const trunkUrl = `${repositoryUrl}/trunk`;
    const branchUrl = `${repositoryUrl}/branches/feature`;
    const tagUrl = `${repositoryUrl}/tags/v1`;

    const branchPlan = await operations.prepareCopy(identity, {
      kind: "branch",
      sourceUrl: trunkUrl,
      targetUrl: branchUrl,
      sourceRevision: "HEAD",
      message: "Create feature branch",
    });
    expect(branchPlan).toMatchObject({ kind: "branch", headRevision: 1, sourceRevision: 1 });
    const branchResult = await operations.executeCopy(branchPlan);
    expect(branchResult).toMatchObject({ kind: "branch", targetUrl: branchUrl, repositoryRevision: 2 });
    expect(branchResult.argv).not.toContain("Create feature branch");
    expect(branchResult.argv).not.toContain("--message");
    expect(branchResult.argv).toEqual(expect.arrayContaining(["--file", expect.any(String), "--encoding", "UTF-8"]));

    const tagPlan = await operations.prepareCopy(identity, {
      kind: "tag",
      sourceUrl: trunkUrl,
      targetUrl: tagUrl,
      message: "Create release tag",
    });
    expect(tagPlan).toMatchObject({ kind: "tag", headRevision: 2, sourceRevision: 2 });
    const tagResult = await operations.executeCopy(tagPlan);
    expect(tagResult).toMatchObject({ kind: "tag", targetUrl: tagUrl, repositoryRevision: 3 });
    expect(tagResult.argv).not.toContain("Create release tag");

    const branchCopyLog = (await run(
      svn,
      ["log", "--verbose", "--revision", "2", "--non-interactive", "--", branchUrl],
    )).stdout;
    expect(branchCopyLog).toContain("Create feature branch");
    expect(branchCopyLog).toMatch(/\/branches\/feature\s+\(from \/trunk:1\)/u);
    const tagCopyLog = (await run(
      svn,
      ["log", "--verbose", "--revision", "3", "--non-interactive", "--", tagUrl],
    )).stdout;
    expect(tagCopyLog).toContain("Create release tag");
    expect(tagCopyLog).toMatch(/\/tags\/v1\s+\(from \/trunk:2\)/u);

    await run(svn, ["checkout", trunkUrl, trunkWorkingCopy, "--non-interactive"]);
    await run(svn, ["checkout", branchUrl, branchWorkingCopy, "--non-interactive"]);
    await writeFile(path.join(trunkWorkingCopy, "clean.txt"), "base clean line\nremote clean addition\n", "utf8");
    await run(svn, ["commit", path.join(trunkWorkingCopy, "clean.txt"), "-m", "Change trunk clean file", "--non-interactive"], trunkWorkingCopy);

    const cleanPlan = await operations.prepareMerge(identity, {
      sourceUrl: trunkUrl,
      targetPath: branchWorkingCopy,
      revisionRange: `${branchPlan.sourceRevision}:HEAD`,
    });
    expect(cleanPlan).toMatchObject({ startRevision: 1, endRevision: 4, headRevision: 4 });
    const cleanBeforeDryRun = await readFile(path.join(branchWorkingCopy, "clean.txt"), "utf8");
    const cleanDryRun = await operations.dryRunMerge(cleanPlan);
    expect(cleanDryRun).toMatchObject({ dryRun: true, conflicted: false });
    expect(cleanDryRun.argv).toContain("--dry-run");
    expect(cleanDryRun.argv).toEqual(expect.arrayContaining(["--accept", "postpone"]));
    expect(cleanDryRun.argv).not.toContain("--force");
    expect(await readFile(path.join(branchWorkingCopy, "clean.txt"), "utf8")).toBe(cleanBeforeDryRun);

    const cleanMerge = await operations.executeMerge(cleanPlan);
    expect(cleanMerge).toMatchObject({ dryRun: false, conflicted: false });
    expect(await readFile(path.join(branchWorkingCopy, "clean.txt"), "utf8"))
      .toBe("base clean line\nremote clean addition\n");
    await run(svn, ["commit", branchWorkingCopy, "-m", "Merge clean trunk change", "--non-interactive"], branchWorkingCopy);
    await run(svn, ["update", "--non-interactive", "--", branchWorkingCopy], branchWorkingCopy);

    await writeFile(path.join(branchWorkingCopy, "conflict.txt"), "feature local line\n", "utf8");
    await writeFile(path.join(trunkWorkingCopy, "conflict.txt"), "trunk remote line\n", "utf8");
    await run(
      svn,
      ["commit", path.join(trunkWorkingCopy, "conflict.txt"), "-m", "Change trunk conflict file", "--non-interactive"],
      trunkWorkingCopy,
    );

    const conflictPlan = await operations.prepareMerge(identity, {
      sourceUrl: trunkUrl,
      targetPath: branchWorkingCopy,
      revisionRange: `${cleanPlan.endRevision}:HEAD`,
    });
    expect(conflictPlan).toMatchObject({ startRevision: 4, endRevision: 6, headRevision: 6 });
    const conflictDryRun = await operations.dryRunMerge(conflictPlan);
    expect(conflictDryRun).toMatchObject({ dryRun: true, conflicted: true });
    expect(await readFile(path.join(branchWorkingCopy, "conflict.txt"), "utf8"))
      .toBe("feature local line\n");

    const conflictMerge = await operations.executeMerge(conflictPlan);
    expect(conflictMerge).toMatchObject({ dryRun: false, conflicted: true });
    expect(conflictMerge.argv).toEqual(expect.arrayContaining(["--accept", "postpone"]));
    expect(conflictMerge.argv).not.toContain("--force");
    const conflictStatus = (await run(
      svn,
      ["status", "--xml", "--non-interactive", "--", path.join(branchWorkingCopy, "conflict.txt")],
      branchWorkingCopy,
    )).stdout;
    expect(conflictStatus).toMatch(/item="conflicted"/u);
    const conflictedText = await readFile(path.join(branchWorkingCopy, "conflict.txt"), "utf8");
    expect(conflictedText).toContain("<<<<<<<");
    expect(conflictedText).toContain("feature local line");
    expect(conflictedText).toContain("trunk remote line");
  }, 120_000);
});
