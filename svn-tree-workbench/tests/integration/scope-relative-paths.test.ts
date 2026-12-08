import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

/**
 * Everything SealSVN shows for one scope uses paths relative to that scope:
 * the Update transcript, the conflict list and both status reads. A scope
 * below the working-copy root is where differing bases used to show.
 */
describe.skipIf(!toolsAvailable)("paths and kinds agree across views of one scope", () => {
  let temporaryRoot = "";
  let trunkUrl = "";
  let workingCopy = "";
  let otherCopy = "";

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-scope-paths-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "working-copy");
    otherCopy = path.join(temporaryRoot, "other-copy");
    await mkdir(path.join(seed, "trunk", "sub", "folder"), { recursive: true });
    await mkdir(path.join(seed, "trunk", "gone"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "sub", "folder", "f.txt"), "base\n", "utf8");
    await writeFile(path.join(seed, "trunk", "gone", "x.txt"), "x\n", "utf8");
    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    trunkUrl = `${repositoryUrl}/trunk`;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, workingCopy, "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, otherCopy, "--non-interactive"]);
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("reports an Update conflict in a sub-scope on the conflict list's path base", async () => {
    await writeFile(path.join(otherCopy, "sub", "folder", "f.txt"), "theirs\n", "utf8");
    await run(svn, ["commit", otherCopy, "-m", "Their change", "--non-interactive"]);
    await writeFile(path.join(workingCopy, "sub", "folder", "f.txt"), "mine\n", "utf8");

    const service = new SvnService(new SvnRunner(svn));
    const scope = path.join(workingCopy, "sub");
    const preview = await service.previewOperation("update-sub-scope", temporaryRoot, scope, {
      kind: "update",
      revision: "HEAD",
      depth: "working",
    });
    const completion = await service.executeOperation("update-sub-scope", preview.previewId);
    const overview = await service.refreshOverview(scope);

    expect(overview.conflicts.conflicts.map((conflict) => conflict.path)).toEqual(["folder/f.txt"]);
    // The transcript names the same path, so its row is the conflict row.
    expect(completion.output).toMatch(/^C\s+folder[\\/]f\.txt$/mu);
    expect(completion.output).not.toMatch(/sub[\\/]folder/u);
  }, 60_000);

  it("shows a deleted folder as a folder in Refresh, as the status read does", async () => {
    await run(svn, ["delete", path.join(workingCopy, "gone"), "--non-interactive"]);
    const service = new SvnService(new SvnRunner(svn));

    const overview = await service.refreshOverview(workingCopy);
    const status = await service.status(workingCopy);

    const gone = (items: readonly { path: string; isDirectory: boolean }[]) => items.find((item) => item.path === "gone");
    expect(gone(overview.local.snapshot.items)).toMatchObject({ isDirectory: true });
    expect(gone(status.items)).toMatchObject({ isDirectory: true });
  }, 60_000);
});
