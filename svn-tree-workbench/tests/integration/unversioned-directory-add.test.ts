import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

describe.skipIf(!toolsAvailable)("unversioned directory Add preview", () => {
  let temporaryRoot = "";
  let workingCopy = "";
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "sealsvn-unversioned-add-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "working-copy");
    await mkdir(path.join(seed, "trunk", "docs"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "docs", "tracked.md"), "tracked\n", "utf8");
    await run(svnadmin, ["create", repository]);
    await run(svn, ["import", seed, pathToFileURL(repository).href, "-m", "Initial import", "--non-interactive"]);
    await run(svn, ["checkout", `${pathToFileURL(repository).href}/trunk`, workingCopy, "--non-interactive"]);
    await run(svn, ["propset", "svn:global-ignores", "workspace.json\nworkspace-mobile.json\n", "docs", "--non-interactive"], workingCopy);
    await run(svn, ["commit", "docs", "-m", "Set inherited ignores", "--non-interactive"], workingCopy);
    await mkdir(path.join(workingCopy, "docs", "audio", ".obsidian"), { recursive: true });
    await mkdir(path.join(workingCopy, "docs", "audio", "guides"), { recursive: true });
    await writeFile(path.join(workingCopy, "docs", "audio", "README.md"), "audio docs\n", "utf8");
    await writeFile(path.join(workingCopy, "docs", "audio", "guides", "mix.md"), "mix guide\n", "utf8");
    await writeFile(path.join(workingCopy, "docs", "audio", ".obsidian", "workspace.json"), "{}\n", "utf8");
    service = new SvnService(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("shows descendants and confirms exactly the recursively scheduled paths", async () => {
    const snapshot = await service.status(workingCopy);
    const tree = buildDirectoryTree(snapshot.items);
    expect(snapshot.items.map((item) => item.path)).toEqual(expect.arrayContaining([
      "docs/audio",
      "docs/audio/.obsidian",
      "docs/audio/guides",
      "docs/audio/README.md",
      "docs/audio/guides/mix.md",
    ]));
    expect(snapshot.items.some((item) => item.path.endsWith("workspace.json"))).toBe(false);
    const docs = tree.find((node) => node.path === "docs");
    const audio = docs?.children.find((node) => node.path === "docs/audio");
    expect(audio?.descendantChangeCount).toBe(5);

    const childOnly = await service.previewAdd("child-session", workingCopy, ["docs/audio/guides/mix.md"]);
    expect(childOnly.paths).toEqual([
      "docs/audio",
      "docs/audio/guides",
      "docs/audio/guides/mix.md",
    ]);

    const preview = await service.previewAdd("directory-session", workingCopy, ["docs/audio"]);
    expect(preview.paths).toEqual([
      "docs/audio",
      "docs/audio/.obsidian",
      "docs/audio/guides",
      "docs/audio/README.md",
      "docs/audio/guides/mix.md",
    ]);
    await service.executeAdd("directory-session", preview.previewId);

    const added = await service.status(workingCopy);
    const addedPaths = added.items.filter((item) => item.itemStatus === "added").map((item) => item.path);
    expect(addedPaths).toHaveLength(preview.paths.length);
    expect(addedPaths).toEqual(expect.arrayContaining(preview.paths));
    const ignored = await run(svn, ["status", "--no-ignore", "--non-interactive", "--", "docs/audio/.obsidian/workspace.json"], workingCopy);
    expect(ignored.stdout).toMatch(/^I\s+docs[\\/]audio[\\/]\.obsidian[\\/]workspace\.json/mu);
  }, 60_000);
});
