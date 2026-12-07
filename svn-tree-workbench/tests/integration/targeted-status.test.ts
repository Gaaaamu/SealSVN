import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import type { StatusItem } from "../../server/src/types.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

class RecordingRunner extends SvnRunner {
  readonly commands: string[][] = [];

  override run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.commands.push([...args]);
    return super.run(args, options);
  }
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

/** A status that walks the whole working copy: the scope at SVN's default depth. */
function isScopeScan(args: readonly string[], workingCopy: string): boolean {
  if (args[0] !== "status") return false;
  const depthIndex = args.indexOf("--depth");
  if (depthIndex >= 0 && args[depthIndex + 1] !== "infinity") return false;
  const separator = args.indexOf("--");
  return args.slice(separator + 1).some((target) => samePath(target, workingCopy));
}

function relevantTo(itemPath: string, targets: readonly string[]): boolean {
  return targets.some((target) => itemPath === target
    || itemPath.startsWith(`${target}/`)
    || target.startsWith(`${itemPath}/`));
}

const conflictBase = ["one", "two", "conflict base", "four", "five", ""].join("\n");

describe.skipIf(!toolsAvailable)("one-path operations read only their own paths", () => {
  let temporaryRoot = "";
  let workingCopy = "";
  let runner: RecordingRunner;
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  const scopeScans = () => runner.commands.filter((args) => isScopeScan(args, workingCopy));

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-targeted-status-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed", "trunk");
    const incoming = path.join(temporaryRoot, "incoming");
    workingCopy = path.join(temporaryRoot, "mine");
    await mkdir(path.join(seed, "dir"), { recursive: true });
    await mkdir(path.join(seed, "gone"), { recursive: true });
    await mkdir(path.join(seed, "bulk"), { recursive: true });
    await Promise.all([
      writeFile(path.join(seed, "conflict.txt"), conflictBase, "utf8"),
      writeFile(path.join(seed, "edit.txt"), "edit base\n", "utf8"),
      writeFile(path.join(seed, "keep.txt"), "keep\n", "utf8"),
      writeFile(path.join(seed, "dir", "nested.txt"), "nested\n", "utf8"),
      writeFile(path.join(seed, "dir", "clean.txt"), "clean\n", "utf8"),
      writeFile(path.join(seed, "gone", "file.txt"), "gone\n", "utf8"),
      ...Array.from({ length: 40 }, (_, index) =>
        writeFile(path.join(seed, "bulk", `file-${index}.txt`), `bulk ${index}\n`, "utf8")),
    ]);
    await run(svnadmin, ["create", repository]);
    const trunkUrl = `${pathToFileURL(repository).href}/trunk`;
    await run(svn, ["import", path.dirname(seed), pathToFileURL(repository).href, "-m", "Seed", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, incoming, "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, workingCopy, "--non-interactive"]);

    await writeFile(path.join(incoming, "conflict.txt"), conflictBase.replace("conflict base", "incoming line"), "utf8");
    await run(svn, ["commit", incoming, "-m", "Incoming side", "--non-interactive"]);
    await writeFile(path.join(workingCopy, "conflict.txt"), conflictBase.replace("conflict base", "mine line"), "utf8");
    await run(svn, ["update", "--accept", "postpone", "--non-interactive", "--", workingCopy], workingCopy);

    // Every local state a selection can sit in or under.
    await writeFile(path.join(workingCopy, "edit.txt"), "edited\n", "utf8");
    await mkdir(path.join(workingCopy, "newdir"));
    await writeFile(path.join(workingCopy, "newdir", "a.txt"), "added\n", "utf8");
    await run(svn, ["add", "--non-interactive", "--", path.join(workingCopy, "newdir")], workingCopy);
    await mkdir(path.join(workingCopy, "loose", "inner"), { recursive: true });
    await writeFile(path.join(workingCopy, "loose", "inner", "x.txt"), "loose\n", "utf8");
    await run(svn, ["delete", "--non-interactive", "--", path.join(workingCopy, "gone")], workingCopy);
    await rm(path.join(workingCopy, "dir", "nested.txt"));
    await run(svn, ["propset", "demo:flag", "on", "--non-interactive", "--", path.join(workingCopy, "dir")], workingCopy);

    runner = new RecordingRunner(svn);
    service = new SvnService(runner);
  }, 120_000);

  beforeEach(() => {
    runner.commands.length = 0;
  });

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("reports exactly what the scope scan reports for the targets, their subtrees and ancestors", async () => {
    const targets = [
      "edit.txt",
      "newdir/a.txt",
      "loose/inner/x.txt",
      "gone/file.txt",
      "dir/nested.txt",
      "conflict.txt",
      "keep.txt",
    ];
    const full = await service.status(workingCopy);
    runner.commands.length = 0;
    const targeted = await service.status(workingCopy, undefined, undefined, { targets });
    expect(scopeScans()).toEqual([]);

    const strip = ({ path: itemPath, itemStatus, propertyStatus, isVersioned, isDirectory, treeConflicted, copied }: StatusItem) =>
      ({ path: itemPath, itemStatus, propertyStatus, isVersioned, isDirectory, treeConflicted, copied });
    expect(targeted.items.map(strip))
      .toEqual(full.items.filter((item) => relevantTo(item.path, targets)).map(strip));
    expect(targeted.items.map((item) => item.path)).toEqual(expect.arrayContaining([
      "edit.txt",
      "newdir",
      "newdir/a.txt",
      "loose",
      "loose/inner/x.txt",
      "gone",
      "dir",
      "dir/nested.txt",
      "conflict.txt",
    ]));
    expect(targeted.items.some((item) => item.path.startsWith("bulk"))).toBe(false);
  }, 60_000);

  it("lists one folder level without scanning the working copy", async () => {
    const listing = await service.listLocalPaths(workingCopy, "dir");
    expect(scopeScans()).toEqual([]);
    expect(listing.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "dir/clean.txt", versioned: true, changed: false }),
    ]));
    const loose = await service.listLocalPaths(workingCopy, "loose/inner");
    expect(loose.entries).toEqual([
      expect.objectContaining({ path: "loose/inner/x.txt", versioned: false }),
    ]);
    expect(scopeScans()).toEqual([]);
  }, 60_000);

  it("inspects and resolves one conflict without scanning the working copy", async () => {
    const document = await service.conflict(workingCopy, "conflict.txt");
    expect(document).toMatchObject({ path: "conflict.txt", editable: true, aspects: ["text"] });

    const preview = await service.previewOperation(
      "targeted-resolve",
      temporaryRoot,
      workingCopy,
      { kind: "resolve", paths: ["conflict.txt"], accept: "theirs-conflict" },
    );
    await expect(service.executeOperation("targeted-resolve", preview.previewId))
      .resolves.toMatchObject({ kind: "resolve", paths: ["conflict.txt"] });
    expect(scopeScans()).toEqual([]);

    await expect(service.conflict(workingCopy, "conflict.txt"))
      .rejects.toThrow(/no longer reports conflict metadata/u);
  }, 60_000);

  it("reverts one file and verifies it without scanning the working copy", async () => {
    const preview = await service.previewOperation(
      "targeted-revert",
      temporaryRoot,
      workingCopy,
      { kind: "revert", paths: ["edit.txt"] },
    );
    const result = await service.executeOperation("targeted-revert", preview.previewId);
    expect(result).toMatchObject({
      kind: "revert",
      outcome: { verificationState: "complete", completedTargets: ["edit.txt"], unresolvedTargets: [] },
    });
    expect(scopeScans()).toEqual([]);
  }, 60_000);

  it("adds an unversioned folder and commits a file with its added parent without scanning the working copy", async () => {
    const addPreview = await service.previewAdd("targeted-add", workingCopy, ["loose"]);
    expect(addPreview.paths).toEqual(["loose", "loose/inner", "loose/inner/x.txt"]);
    await service.executeAdd("targeted-add", addPreview.previewId);

    const commitPreview = await service.previewCommit("targeted-commit", workingCopy, ["newdir/a.txt"], "Targeted commit");
    expect(commitPreview.paths).toEqual(["newdir", "newdir/a.txt"]);
    await service.executeCommit("targeted-commit", commitPreview.previewId);
    expect(scopeScans()).toEqual([]);

    const { stdout } = await run(svn, ["status", "--non-interactive", "--", path.join(workingCopy, "newdir")], workingCopy);
    expect(stdout.trim()).toBe("");
  }, 60_000);

  it("previews a delete from the scope identity alone", async () => {
    await service.previewOperation("targeted-delete", temporaryRoot, workingCopy, { kind: "delete", paths: ["keep.txt"] });
    expect(scopeScans()).toEqual([]);
  }, 60_000);
});
