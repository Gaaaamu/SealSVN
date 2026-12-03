import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChangeFocusStore } from "../../server/src/change-focus.js";
import { MAX_STATUS_RESULT_ITEMS } from "../../server/src/status-limits.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

// Large unversioned folders are listed in full, and folders the user does not
// follow are left out of the Changes-view status. Runs only in an isolated
// temporary repository.

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function writeAssetTree(root: string, folders: number, filesPerFolder: number): Promise<void> {
  for (let folder = 0; folder < folders; folder += 1) {
    const directory = path.join(root, `Pack${String(folder).padStart(3, "0")}`);
    await mkdir(directory, { recursive: true });
    await Promise.all(Array.from({ length: filesPerFolder }, (_, file) =>
      writeFile(path.join(directory, `Asset${String(file).padStart(4, "0")}.uasset`), "x")));
  }
}

describe.skipIf(!toolsAvailable)("Changes-view status focus", () => {
  it("lists an unversioned folder larger than the SVN status ceiling in full", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-large-unversioned-", seedFiles: { "Content/readme.txt": "base\n" } });
    fixtures.push(fixture);
    const assets = path.join(fixture.workingCopy, "Content", "Assets");
    await writeAssetTree(assets, 21, 500);

    const snapshot = await new SvnService(new SvnRunner(svn)).status(fixture.workingCopy);

    const assetItems = snapshot.items.filter((item) => item.path === "Content/Assets" || item.path.startsWith("Content/Assets/"));
    expect(assetItems.length).toBe(1 + 21 + 21 * 500);
    expect(assetItems.length).toBeGreaterThan(MAX_STATUS_RESULT_ITEMS);
    expect(snapshot.unversionedExpansionIssues).toBeUndefined();
  }, 120_000);

  it("leaves unfollowed folders out of the status and never walks them", async () => {
    const fixture = await createIsolatedSvnFixture({
      prefix: "svn-tree-change-focus-",
      seedFiles: { "Content/readme.txt": "base\n", "Source/main.cpp": "base\n" },
    });
    fixtures.push(fixture);
    const workingCopy = fixture.workingCopy;
    await writeFile(path.join(workingCopy, "Content", "readme.txt"), "local\n", "utf8");
    await writeFile(path.join(workingCopy, "Source", "main.cpp"), "local\n", "utf8");
    await writeAssetTree(path.join(workingCopy, "Content", "Assets"), 2, 3);
    await writeAssetTree(path.join(workingCopy, "Drafts"), 2, 3);
    const service = new SvnService(new SvnRunner(svn));

    const full = await service.status(workingCopy);
    const focused = await service.status(workingCopy, undefined, undefined, {
      unfollowedPaths: [path.join(workingCopy, "Content", "Assets", "Pack001"), path.join(workingCopy, "Source")],
    });

    const paths = focused.items.map((item) => item.path);
    expect(paths).toContain("Content/readme.txt");
    expect(paths).toContain("Content/Assets/Pack000/Asset0000.uasset");
    expect(paths.some((itemPath) => itemPath.startsWith("Content/Assets/Pack001"))).toBe(false);
    expect(paths.some((itemPath) => itemPath.startsWith("Source"))).toBe(false);
    expect(paths).toContain("Drafts/Pack000/Asset0000.uasset");
    expect(full.items.length - focused.items.length).toBe(4 + 1);
    expect(focused.hash).not.toBe(full.hash);
  }, 120_000);
});

describe("ChangeFocusStore", () => {
  it("keeps unfollowed folders per working copy in local state only", async () => {
    const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-change-focus-state-"));
    directories.push(stateDirectory);
    const root = path.join(stateDirectory, "wc");
    const store = new ChangeFocusStore(path.join(stateDirectory, "focus"));

    expect(await store.unfollowed(root)).toEqual([]);
    expect(await store.unfollow(root, path.join(root, "Content", "Assets"))).toEqual(["Content/Assets"]);
    expect(await store.unfollow(root, path.join(root, "content", "assets"))).toHaveLength(process.platform === "win32" ? 1 : 2);
    await store.unfollow(root, path.join(root, "Binaries"));
    await expect(store.unfollow(root, root)).rejects.toThrow("inside the working copy");
    await expect(store.unfollow(root, path.join(stateDirectory, "elsewhere"))).rejects.toThrow("inside the working copy");

    const reopened = new ChangeFocusStore(path.join(stateDirectory, "focus"));
    expect(await reopened.unfollowedAbsolutePaths(root)).toContain(path.join(root, "Binaries"));
    expect(await reopened.follow(root, "Binaries")).not.toContain("Binaries");
    expect(await store.unfollowed(path.join(stateDirectory, "other-wc"))).toEqual([]);
    const [file] = await import("node:fs/promises").then(({ readdir }) => readdir(path.join(stateDirectory, "focus")));
    expect(JSON.parse(await readFile(path.join(stateDirectory, "focus", file!), "utf8"))).toHaveProperty("unfollowed");
  });
});
