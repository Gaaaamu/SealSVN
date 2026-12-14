import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnCommandError, SvnRunner, type RunSvnOptions } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

class RecordingRunner extends SvnRunner {
  readonly calls: string[][] = [];

  override run(args: readonly string[], options: RunSvnOptions = {}) {
    this.calls.push([...args]);
    return super.run(args, options);
  }
}

class FailingFinalCaseRenameRunner extends RecordingRunner {
  private injectedFailure = false;

  override run(args: readonly string[], options: RunSvnOptions = {}) {
    const source = args.at(-2) ?? "";
    const destination = args.at(-1) ?? "";
    if (
      !this.injectedFailure &&
      args[0] === "move" &&
      source.includes(".svn-tree-workbench-case-rename-") &&
      path.basename(destination) === "rollback-case.txt"
    ) {
      this.injectedFailure = true;
      this.calls.push([...args]);
      return Promise.reject(new SvnCommandError("Injected final case-rename failure.", 1, ""));
    }
    return super.run(args, options);
  }
}

describe.skipIf(!toolsAvailable)("local SVN delete, move, and rename operations", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let workingCopy = "";
  let service: SvnService;
  let runner: RecordingRunner;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-local-structure-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "working-copy");

    await mkdir(path.join(seed, "trunk", "delete-dir"), { recursive: true });
    await mkdir(path.join(seed, "trunk", "Case-Directory"), { recursive: true });
    await mkdir(path.join(seed, "trunk", "destination-dir"), { recursive: true });
    await mkdir(path.join(seed, "external"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "delete-file.txt"), "delete file\n", "utf8");
    await writeFile(path.join(seed, "trunk", "missing-file.txt"), "missing file\n", "utf8");
    await writeFile(path.join(seed, "trunk", "delete-dir", "nested.txt"), "delete directory\n", "utf8");
    await writeFile(path.join(seed, "trunk", "move-file.txt"), "move content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "rename-file.txt"), "rename content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "Case-Rename.txt"), "case rename content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "Case-Directory", "nested.txt"), "case directory content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "Rollback-Case.txt"), "rollback case content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "stale-file.txt"), "stale original\n", "utf8");
    await writeFile(path.join(seed, "trunk", "destination-dir", "existing.txt"), "existing\n", "utf8");
    await writeFile(path.join(seed, "external", "external.txt"), "external content\n", "utf8");

    await run(svnadmin, ["create", repository]);
    repositoryUrl = pathToFileURL(repository).href;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed local structure operations", "--non-interactive"]);
    await run(svn, ["checkout", `${repositoryUrl}/trunk`, workingCopy, "--non-interactive"]);
    await run(svn, ["checkout", `${repositoryUrl}/external`, path.join(workingCopy, "nested-wc"), "--non-interactive"]);

    runner = new RecordingRunner(svn);
    service = new SvnService(runner);
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("previews and schedules clean files and directories for deletion without force", async () => {
    const preview = await service.previewOperation("delete-session", temporaryRoot, workingCopy, {
      kind: "delete",
      paths: ["delete-file.txt", "delete-dir"],
    });
    expect(preview).toMatchObject({ kind: "delete", paths: ["delete-dir", "delete-file.txt"] });

    const result = await service.executeOperation("delete-session", preview.previewId);
    expect(result).toMatchObject({ kind: "delete", paths: ["delete-dir", "delete-file.txt"] });
    expect(existsSync(path.join(workingCopy, "delete-file.txt"))).toBe(false);
    expect(existsSync(path.join(workingCopy, "delete-dir"))).toBe(false);
    const deleteCall = [...runner.calls].reverse().find((args) => args[0] === "delete");
    expect(deleteCall).toBeDefined();
    expect(deleteCall).not.toContain("--force");
  }, 60_000);

  it("schedules a versioned file that was already removed locally for deletion", async () => {
    await rm(path.join(workingCopy, "missing-file.txt"));
    const preview = await service.previewOperation("delete-session", temporaryRoot, workingCopy, {
      kind: "delete",
      paths: ["missing-file.txt"],
    });
    expect(preview).toMatchObject({ kind: "delete", paths: ["missing-file.txt"] });

    await service.executeOperation("delete-session", preview.previewId);
    const { stdout } = await run(svn, ["status", "--non-interactive", "missing-file.txt"], workingCopy);
    expect(stdout.trimStart().startsWith("D")).toBe(true);
  });

  it("moves a clean versioned file to an absent destination with a versioned parent", async () => {
    const preview = await service.previewOperation("move-session", temporaryRoot, workingCopy, {
      kind: "move",
      source: "move-file.txt",
      destination: "destination-dir/moved-file.txt",
    });
    expect(preview).toMatchObject({
      kind: "move",
      paths: ["move-file.txt", "destination-dir/moved-file.txt"],
    });

    const result = await service.executeOperation("move-session", preview.previewId);
    expect(result.kind).toBe("move");
    expect(existsSync(path.join(workingCopy, "move-file.txt"))).toBe(false);
    expect(await readFile(path.join(workingCopy, "destination-dir", "moved-file.txt"), "utf8")).toBe("move content\n");
  }, 60_000);

  it("renames within the same parent and rejects unsafe destinations or nested working copies", async () => {
    const preview = await service.previewOperation("rename-session", temporaryRoot, workingCopy, {
      kind: "rename",
      source: "rename-file.txt",
      name: "renamed-file.txt",
    });
    const result = await service.executeOperation("rename-session", preview.previewId);
    expect(result).toMatchObject({ kind: "rename", paths: ["rename-file.txt", "renamed-file.txt"] });
    expect(await readFile(path.join(workingCopy, "renamed-file.txt"), "utf8")).toBe("rename content\n");

    await expect(service.previewOperation("bad-rename", temporaryRoot, workingCopy, {
      kind: "rename",
      source: "stale-file.txt",
      name: "../outside.txt",
    })).rejects.toThrow(/one filename/i);
    await expect(service.previewOperation("existing-destination", temporaryRoot, workingCopy, {
      kind: "move",
      source: "stale-file.txt",
      destination: "destination-dir/existing.txt",
    })).rejects.toThrow(/already exists/i);
    await expect(service.previewOperation("nested-working-copy", temporaryRoot, workingCopy, {
      kind: "delete",
      paths: ["nested-wc/external.txt"],
    })).rejects.toThrow(/different working copy|SVN external/i);
  }, 60_000);

  it("invalidates a move preview when clean source content changes", async () => {
    const preview = await service.previewOperation("stale-move", temporaryRoot, workingCopy, {
      kind: "move",
      source: "stale-file.txt",
      destination: "destination-dir/stale-file.txt",
    });
    await writeFile(path.join(workingCopy, "stale-file.txt"), "changed after preview\n", "utf8");
    await expect(service.executeOperation("stale-move", preview.previewId)).rejects.toThrow(/changed after preview/i);
    expect(existsSync(path.join(workingCopy, "stale-file.txt"))).toBe(true);
    expect(existsSync(path.join(workingCopy, "destination-dir", "stale-file.txt"))).toBe(false);
  }, 60_000);

  it.runIf(process.platform === "win32")("uses a reviewed temporary path for Windows case-only renames", async () => {
    const callsStart = runner.calls.length;
    const preview = await service.previewOperation("case-only-rename", temporaryRoot, workingCopy, {
      kind: "rename",
      source: "Case-Rename.txt",
      name: "case-rename.txt",
    });
    expect(preview.details).toContainEqual(expect.objectContaining({ label: "Temporary intermediate" }));
    expect(preview.warnings.join(" ")).toMatch(/automatically roll back/i);

    const result = await service.executeOperation("case-only-rename", preview.previewId);
    expect(result).toMatchObject({ kind: "rename", paths: ["Case-Rename.txt", "case-rename.txt"] });
    expect(await readFile(path.join(workingCopy, "case-rename.txt"), "utf8")).toBe("case rename content\n");
    const names = await readdir(workingCopy);
    expect(names).toContain("case-rename.txt");
    expect(names).not.toContain("Case-Rename.txt");
    const moveCalls = runner.calls.slice(callsStart).filter((args) => args[0] === "move");
    expect(moveCalls).toHaveLength(2);
    expect(moveCalls[0]?.at(-1)).toContain(".svn-tree-workbench-case-rename-");
    expect(moveCalls[1]?.at(-2)).toContain(".svn-tree-workbench-case-rename-");
  }, 60_000);

  it.runIf(process.platform === "win32")("preserves exact casing and leaves no intermediate status for a directory case-only rename", async () => {
    const callsStart = runner.calls.length;
    const preview = await service.previewOperation("case-only-directory", temporaryRoot, workingCopy, {
      kind: "rename",
      source: "Case-Directory",
      name: "case-directory",
    });
    await service.executeOperation("case-only-directory", preview.previewId);

    const names = await readdir(workingCopy);
    expect(names).toContain("case-directory");
    expect(names).not.toContain("Case-Directory");
    expect(await readFile(path.join(workingCopy, "case-directory", "nested.txt"), "utf8"))
      .toBe("case directory content\n");
    const moveCalls = runner.calls.slice(callsStart).filter((args) => args[0] === "move");
    expect(moveCalls).toHaveLength(2);
    const status = (await run(svn, ["status", "--non-interactive", "--", workingCopy], workingCopy)).stdout;
    expect(status).not.toContain(".svn-tree-workbench-case-rename-");
  }, 60_000);

  it.runIf(process.platform === "win32")("rolls back and revalidates a failed Windows case-only rename", async () => {
    const failingRunner = new FailingFinalCaseRenameRunner(svn);
    const failingService = new SvnService(failingRunner);
    const preview = await failingService.previewOperation("case-only-rollback", temporaryRoot, workingCopy, {
      kind: "rename",
      source: "Rollback-Case.txt",
      name: "rollback-case.txt",
    });

    await expect(failingService.executeOperation("case-only-rollback", preview.previewId))
      .rejects.toThrow(/original name was restored and revalidated/i);
    expect(await readFile(path.join(workingCopy, "Rollback-Case.txt"), "utf8")).toBe("rollback case content\n");
    const names = await readdir(workingCopy);
    expect(names).toContain("Rollback-Case.txt");
    expect(names).not.toContain("rollback-case.txt");
    expect(names.some((name) => name.startsWith(".svn-tree-workbench-case-rename-"))).toBe(false);
    expect(failingRunner.calls.filter((args) => args[0] === "move")).toHaveLength(3);
  }, 60_000);
});
