import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService, type SvnExecutionOptions } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

function captureExecution(): {
  execution: SvnExecutionOptions;
  stdout: string[];
  stderr: string[];
  phases: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const phases: string[] = [];
  return {
    stdout,
    stderr,
    phases,
    execution: {
      onStdoutLine: (line) => stdout.push(line),
      onStderrLine: (line) => stderr.push(line),
      onProgress: (update) => phases.push(update.phase),
    },
  };
}

describe.skipIf(!toolsAvailable)("Repository Tools service preview and execution flow", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let trunkUrl = "";
  let branchUrl = "";
  let trunkWorkingCopy = "";
  let branchWorkingCopy = "";
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-tools-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    trunkWorkingCopy = path.join(temporaryRoot, "trunk working copy");
    branchWorkingCopy = path.join(temporaryRoot, "branch working copy 中文");

    await mkdir(path.join(seed, "trunk"), { recursive: true });
    await mkdir(path.join(seed, "trunk", "config"), { recursive: true });
    await mkdir(path.join(seed, "branches"), { recursive: true });
    await mkdir(path.join(seed, "tags"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "story @ 中文.txt"), "first line\nsecond line\n", "utf8");
    await run(svnadmin, ["create", repository]);
    repositoryUrl = pathToFileURL(repository).href.replace(/\/+$/u, "");
    trunkUrl = `${repositoryUrl}/trunk`;
    branchUrl = `${repositoryUrl}/branches/repository-tools`;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed Repository Tools fixture", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, trunkWorkingCopy, "--non-interactive"]);
    service = new SvnService(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("runs branch, tag, merge, blame, property, and patch flows through one-time approved service previews", async () => {
    const branchExecution = captureExecution();
    const branchPreview = await service.previewOperation("branch-session", temporaryRoot, trunkWorkingCopy, {
      kind: "branch",
      sourceUrl: trunkUrl,
      targetUrl: branchUrl,
      sourceRevision: "1",
      message: "Create Repository Tools feature branch",
    }, branchExecution.execution);
    expect(branchPreview).toMatchObject({ kind: "branch", paths: [branchUrl] });
    expect(branchExecution.stdout).toEqual([]);
    expect(branchExecution.stderr).toEqual([]);
    expect(service.writeApprovalRequest("branch-session", branchPreview.previewId, "operation")).toMatchObject({
      kind: "branch",
      paths: [branchUrl],
    });
    const branchResult = await service.executeOperation(
      "branch-session",
      branchPreview.previewId,
      branchExecution.execution,
    );
    expect(branchResult).toMatchObject({ kind: "branch", paths: [branchUrl], revision: 2 });
    expect(branchExecution.stdout.length + branchExecution.stderr.length).toBeGreaterThan(0);
    expect(branchExecution.phases).toContain("branch");

    const tagUrl = `${repositoryUrl}/tags/repository-tools-v1`;
    const tagPreview = await service.previewOperation("tag-session", temporaryRoot, trunkWorkingCopy, {
      kind: "tag",
      sourceUrl: trunkUrl,
      targetUrl: tagUrl,
      sourceRevision: "1",
      message: "Create Repository Tools tag",
    });
    const tagResult = await service.executeOperation("tag-session", tagPreview.previewId);
    expect(tagResult).toMatchObject({ kind: "tag", paths: [tagUrl], revision: 3 });

    await run(svn, ["checkout", branchUrl, branchWorkingCopy, "--non-interactive"]);
    await appendFile(path.join(trunkWorkingCopy, "story @ 中文.txt"), "from trunk\n", "utf8");
    await run(svn, ["commit", "-m", "Change trunk for Repository Tools merge", "--non-interactive", "--", "story @ 中文.txt@"], trunkWorkingCopy);

    const mergeExecution = captureExecution();
    const mergePreview = await service.previewOperation("merge-session", temporaryRoot, branchWorkingCopy, {
      kind: "merge",
      sourceUrl: trunkUrl,
      targetPath: ".",
      revisionRange: "1:4",
    }, mergeExecution.execution);
    expect(mergePreview).toMatchObject({ kind: "merge", paths: ["story @ 中文.txt"] });
    expect(mergeExecution.stdout).toEqual([]);
    expect(mergeExecution.stderr).toEqual([]);
    expect(mergePreview.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Dry-run SHA-256" }),
      expect.objectContaining({ label: "Working copy scope", value: branchWorkingCopy }),
      expect.objectContaining({ label: "Working copy root", value: branchWorkingCopy }),
      expect.objectContaining({ label: "Absolute merge target", value: branchWorkingCopy }),
    ]));
    const mergeResult = await service.executeOperation("merge-session", mergePreview.previewId, mergeExecution.execution);
    expect(mergeResult).toMatchObject({ kind: "merge", paths: ["story @ 中文.txt"], conflicted: false });
    expect(mergeExecution.stdout.length + mergeExecution.stderr.length).toBeGreaterThan(0);
    expect(mergeExecution.phases).toContain("merge");
    expect(await readFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "utf8")).toContain("from trunk\n");
    await run(svn, ["commit", ".", "-m", "Commit Repository Tools merge", "--non-interactive"], branchWorkingCopy);

    const blame = await service.blame(branchWorkingCopy, "story @ 中文.txt", { startRevision: 1, endRevision: "BASE" });
    expect(blame.lines.at(-1)).toMatchObject({ text: "from trunk" });
    expect(blame.lines.every((line) => line.lineNumber > 0)).toBe(true);

    const propertyExecution = captureExecution();
    const propertyPreview = await service.previewOperation("property-session", temporaryRoot, branchWorkingCopy, {
      kind: "property-set",
      paths: ["story @ 中文.txt"],
      name: "workbench:reviewed",
      value: "yes 中文",
      valueEncoding: "utf8",
    }, propertyExecution.execution);
    expect(propertyExecution.stdout).toEqual([]);
    expect(propertyExecution.stderr).toEqual([]);
    expect(propertyPreview.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Value SHA-256" }),
      expect.objectContaining({ label: "Working copy scope", value: branchWorkingCopy }),
      expect.objectContaining({ label: "Working copy root", value: branchWorkingCopy }),
    ]));
    await service.executeOperation("property-session", propertyPreview.previewId, propertyExecution.execution);
    expect(propertyExecution.stdout.length + propertyExecution.stderr.length).toBeGreaterThan(0);
    expect(propertyExecution.phases).toContain("property-set");
    const properties = await service.properties(branchWorkingCopy, "story @ 中文.txt");
    expect(properties[0]?.properties).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "workbench:reviewed", value: "yes 中文", encoding: "utf8" }),
    ]));

    const stalePropertyPreview = await service.previewOperation("stale-property-session", temporaryRoot, branchWorkingCopy, {
      kind: "property-set",
      paths: ["story @ 中文.txt"],
      name: "workbench:reviewed",
      value: "approved value",
    });
    await run(svn, ["propset", "workbench:reviewed", "changed after preview", "--", "story @ 中文.txt@"], branchWorkingCopy);
    await expect(service.executeOperation("stale-property-session", stalePropertyPreview.previewId))
      .rejects.toThrow(/changed after preview/i);

    const deletePropertyExecution = captureExecution();
    const deletePropertyPreview = await service.previewOperation("property-delete-session", temporaryRoot, branchWorkingCopy, {
      kind: "property-delete",
      paths: ["story @ 中文.txt"],
      name: "workbench:reviewed",
    }, deletePropertyExecution.execution);
    expect(deletePropertyExecution.stdout).toEqual([]);
    expect(deletePropertyExecution.stderr).toEqual([]);
    await service.executeOperation(
      "property-delete-session",
      deletePropertyPreview.previewId,
      deletePropertyExecution.execution,
    );
    expect(deletePropertyExecution.stdout.length + deletePropertyExecution.stderr.length).toBeGreaterThan(0);
    expect(deletePropertyExecution.phases).toContain("property-delete");

    await appendFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "patch line 中文\n", "utf8");
    const exported = await service.exportPatch(branchWorkingCopy, ["story @ 中文.txt"]);
    expect(exported).toMatchObject({ byteLength: expect.any(Number), sha256: expect.any(String) });
    expect(exported.byteLength).toBeGreaterThan(0);
    await run(svn, ["revert", "--", "story @ 中文.txt@"], branchWorkingCopy);

    const patchExecution = captureExecution();
    const patchPreview = await service.previewOperation("patch-session", temporaryRoot, branchWorkingCopy, {
      kind: "patch-apply",
      patch: exported.patchBase64,
      patchEncoding: "base64",
      strip: 0,
    }, patchExecution.execution);
    expect(patchPreview).toMatchObject({ kind: "patch-apply", paths: ["story @ 中文.txt"] });
    expect(patchExecution.stdout).toEqual([]);
    expect(patchExecution.stderr).toEqual([]);
    expect(patchPreview.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Working copy scope", value: branchWorkingCopy }),
      expect.objectContaining({ label: "Working copy root", value: branchWorkingCopy }),
    ]));
    expect(service.writeApprovalRequest("patch-session", patchPreview.previewId, "operation").details).toEqual(
      expect.arrayContaining([expect.objectContaining({
        label: "Patch SHA-256",
        value: exported.sha256,
      })]),
    );
    const patchResult = await service.executeOperation("patch-session", patchPreview.previewId, patchExecution.execution);
    expect(patchResult).toMatchObject({ kind: "patch-apply", paths: ["story @ 中文.txt"] });
    expect(patchExecution.stdout.length + patchExecution.stderr.length).toBeGreaterThan(0);
    expect(patchExecution.phases).toContain("patch-apply");
    expect(await readFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "utf8")).toContain("patch line 中文\n");

    await run(svn, ["propset", "workbench:directory", "property patch", "--", "config"], branchWorkingCopy);
    const directoryPatch = await service.exportPatch(branchWorkingCopy, ["config"]);
    expect(directoryPatch.byteLength).toBeGreaterThan(0);
    await run(svn, ["revert", "--", "config"], branchWorkingCopy);
    const directoryPatchPreview = await service.previewOperation(
      "directory-patch-session",
      temporaryRoot,
      branchWorkingCopy,
      { kind: "patch-apply", patch: directoryPatch.patch, strip: 0 },
    );
    expect(directoryPatchPreview.paths).toEqual(["config"]);
    await service.executeOperation("directory-patch-session", directoryPatchPreview.previewId);
    const directoryProperties = await service.properties(branchWorkingCopy, "config");
    expect(directoryProperties[0]?.properties).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "workbench:directory", value: "property patch" }),
    ]));
  }, 120_000);
});
