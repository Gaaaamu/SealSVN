import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-add-commit-chain-", seedFiles });
  fixtures.push(fixture);
  return {
    fixture,
    scope: fixture.workingCopy,
    service: new SvnService(new SvnRunner(svn)),
  };
}

// Commit messages must never equal an existing path (svn E205005).
const message = (label: string) => `add-commit-${label}-${randomUUID()}`;

async function remotePaths(fixture: IsolatedSvnFixture): Promise<string[]> {
  return (await fixture.remoteList("", { recursive: true })).map((entry) => entry.path);
}

describe.skipIf(!toolsAvailable)("Add-and-commit chain in an isolated SVN working copy", () => {
  it("a discarded Add preview writes nothing to the working copy", async () => {
    const { fixture, scope, service } = await createFixture({ "tracked.txt": "tracked\n" });
    await mkdir(path.join(scope, "incoming"), { recursive: true });
    await writeFile(path.join(scope, "incoming", "keep.txt"), "keep\n", "utf8");

    const preview = await service.previewAdd("session", scope, ["incoming"]);
    expect(preview.paths).toContain("incoming");
    expect(preview.paths).toContain("incoming/keep.txt");
    // The user cancels the preview: executeAdd is never called, so the real
    // SVN status must still show every path as unversioned with no added rows.
    const status = await service.status(scope);
    expect(status.items.filter((item) => item.itemStatus === "added")).toHaveLength(0);
    const incoming = status.items.filter((item) => item.path === "incoming" || item.path === "incoming/keep.txt");
    expect(incoming.map((item) => item.itemStatus)).toEqual(["unversioned", "unversioned"]);
    expect(await remotePaths(fixture)).not.toContain("incoming");
  }, 60_000);

  it("chains Add into Commit on exact paths, honoring inherited ignores, auto-props and unselected siblings", async () => {
    const { fixture, scope, service } = await createFixture({ "tracked.txt": "tracked\n" });
    // An inherited ignore rule keeps *.log out of the unversioned expansion.
    await fixture.svn(["propset", "svn:global-ignores", "*.log\n", "."], { cwd: scope });
    await mkdir(path.join(scope, "incoming"), { recursive: true });
    await writeFile(path.join(scope, "incoming", "keep.txt"), "keep me\n", "utf8");
    await writeFile(path.join(scope, "incoming", "debug.log"), "ignored\n", "utf8");
    await writeFile(path.join(scope, "asset.dat"), "payload\n", "utf8");
    // An unselected unversioned sibling must not leak into the chain.
    await writeFile(path.join(scope, "sibling.txt"), "not selected\n", "utf8");
    await writeFile(path.join(scope, "tracked.txt"), "tracked change\n", "utf8");

    // Auto-props are applied by the svn client at `svn add` time from the
    // user-level client config. The Windows config area cannot be redirected
    // per process (svn.exe resolves it via SHGetFolderPath, not APPDATA), so
    // the test enables the same config surface through --config-option, the
    // documented per-invocation equivalent. The property must survive the
    // chained commit into the repository.
    await fixture.svn([
      "add",
      "--config-option=config:miscellany:enable-auto-props=yes",
      "--config-option=config:auto-props:*.dat=svn:mime-type=application/octet-stream",
      "--",
      "asset.dat",
    ], { cwd: scope });
    expect(
      (await fixture.svn(["propget", "svn:mime-type", "--", "asset.dat"], { cwd: scope })).trim(),
    ).toBe("application/octet-stream");

    const addPreview = await service.previewAdd("session", scope, ["incoming"]);
    // Only the exact recursively scheduled paths: the ignored debug.log, the
    // already-added asset.dat and the unselected root sibling never appear.
    expect(addPreview.paths).toHaveLength(2);
    expect(addPreview.paths).toEqual(expect.arrayContaining(["incoming", "incoming/keep.txt"]));
    expect(addPreview.paths).not.toContain("incoming/debug.log");
    expect(addPreview.paths).not.toContain("asset.dat");
    expect(addPreview.paths).not.toContain("sibling.txt");

    await service.executeAdd("session", addPreview.previewId);

    const commitPreview = await service.previewCommit(
      "session",
      scope,
      ["tracked.txt", "asset.dat", "incoming", "incoming/keep.txt"],
      message("t18"),
    );
    expect(commitPreview.paths).toHaveLength(4);
    expect(commitPreview.paths).toEqual(expect.arrayContaining([
      "tracked.txt",
      "asset.dat",
      "incoming",
      "incoming/keep.txt",
    ]));
    const result = await service.executeCommit("session", commitPreview.previewId);
    expect(result.revision).toBeGreaterThan(0);

    const remote = await remotePaths(fixture);
    expect(remote).toContain("incoming");
    expect(remote).toContain("incoming/keep.txt");
    expect(remote).toContain("asset.dat");
    expect(remote).not.toContain("incoming/debug.log");
    expect(remote).not.toContain("sibling.txt");
    expect((await fixture.remoteCat("incoming/keep.txt")).toString("utf8")).toBe("keep me\n");
    // The auto-props rule survived the whole chain into the repository.
    expect(await fixture.remotePropget("asset.dat", "svn:mime-type")).toBe("application/octet-stream");
  }, 60_000);
});
