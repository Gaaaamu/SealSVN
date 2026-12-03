import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { buildDirectoryTree } from "../../server/src/tree.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("isolated SVN repository write flow", () => {
  let temporaryRoot = "";
  let scope = "";
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-e2e-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    const workingCopy = path.join(temporaryRoot, "working copy 中文");
    scope = path.join(workingCopy, "trunk");
    await mkdir(path.join(seed, "trunk", "src"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "src", "main.txt"), "line one\nline two\n", "utf8");
    await writeFile(path.join(seed, "trunk", "src", "remove.txt"), "remove me\n", "utf8");
    await mkdir(path.join(seed, "trunk", "src", "remove-directory"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "src", "remove-directory", "nested.txt"), "remove this directory\n", "utf8");
    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Initial import", "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, workingCopy, "--non-interactive"]);

    await appendFile(path.join(scope, "src", "main.txt"), "modified line\n", "utf8");
    await run(svn, ["delete", path.join(scope, "src", "remove.txt"), "--non-interactive"]);
    await run(svn, ["delete", path.join(scope, "src", "remove-directory"), "--non-interactive"]);
    await writeFile(path.join(scope, "src", "scheduled.txt"), "scheduled add\n", "utf8");
    await run(svn, ["add", path.join(scope, "src", "scheduled.txt"), "--non-interactive"]);
    await writeFile(path.join(scope, "src", "unversioned 中文.txt"), "add through workbench\n", "utf8");
    service = new SvnService(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("detects a child scope's parent working-copy root and all requested statuses", async () => {
    const snapshot = await service.status(scope);
    expect(snapshot.info.workingCopyRoot).toBe(path.dirname(scope));
    const statuses = new Map(snapshot.items.map((item) => [item.path, item.itemStatus]));
    expect(statuses.get("src/main.txt")).toBe("modified");
    expect(statuses.get("src/scheduled.txt")).toBe("added");
    expect(statuses.get("src/remove.txt")).toBe("deleted");
    expect(snapshot.items.find((item) => item.path === "src/remove-directory")).toMatchObject({
      itemStatus: "deleted",
      isDirectory: true,
    });
    expect(statuses.get("src/unversioned 中文.txt")).toBe("unversioned");
    expect(buildDirectoryTree(snapshot.items)[0]?.name).toBe("src");
  });

  it("returns the normal Refresh overview from one isolated working copy", async () => {
    const overview = await service.refreshOverview(scope, { includeExternals: true });

    expect(overview.local.state).toBe("complete");
    expect(overview.local.snapshot.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "src/main.txt", itemStatus: "modified" }),
      expect.objectContaining({ path: "src/scheduled.txt", itemStatus: "added" }),
    ]));
    expect(overview.conflicts).toMatchObject({ state: "complete", conflicts: [] });
    expect(overview.repository).toMatchObject({ state: "complete" });
    expect(overview.repository.snapshot?.groups.map((group) => group.path)).toEqual(["."]);
  });

  it("renders a line-number-ready text diff and reads revision history", async () => {
    const diff = await service.diff(scope, "src/main.txt");
    expect(diff.binary).toBe(false);
    expect(diff.lines.some((line) => line.type === "add" && line.text === "modified line")).toBe(true);
    const log = await service.log(scope, 10);
    expect(log.entries[0]).toMatchObject({ revision: 1, message: "Initial import" });
  });

  it("requires Add confirmation, then requires a fresh Commit confirmation and creates a new revision", async () => {
    const addPreview = await service.previewAdd("browser-session", scope, ["src/unversioned 中文.txt"]);
    await service.executeAdd("browser-session", addPreview.previewId);
    let snapshot = await service.status(scope);
    expect(snapshot.items.find((item) => item.path === "src/unversioned 中文.txt")?.itemStatus).toBe("added");

    const paths = ["src/main.txt", "src/remove-directory", "src/remove.txt", "src/scheduled.txt", "src/unversioned 中文.txt"];
    const commitPreview = await service.previewCommit("browser-session", scope, paths, "Workbench integration commit");
    const result = await service.executeCommit("browser-session", commitPreview.previewId);
    expect(result.revision).toBe(2);
    expect(result.paths).toEqual([...paths].sort((left, right) => left.localeCompare(right)));

    snapshot = await service.status(scope);
    expect(snapshot.items).toEqual([]);
    const log = await service.log(scope, 10);
    expect(log.entries[0]).toMatchObject({ revision: 2, message: "Workbench integration commit" });
    expect(log.entries[0]?.changedPaths).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "/trunk/src/remove-directory", action: "D", kind: "dir" }),
    ]));
  }, 60_000);
});
