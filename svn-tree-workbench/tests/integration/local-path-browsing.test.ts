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
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-local-paths-", seedFiles });
  fixtures.push(fixture);
  return {
    scope: fixture.workingCopy,
    base: fixture.root,
    service: new SvnService(new SvnRunner(svn)),
  };
}

describe.skipIf(!toolsAvailable)("local path browsing in an isolated SVN working copy", () => {
  it("marks a clean versioned file as versioned and unchanged, from real SVN status", async () => {
    const { scope, base, service } = await createFixture({ "src/clean.txt": "pristine\n" });
    // One changed file and one unversioned file, so the three states are all
    // present in a single listing.
    await writeFile(path.join(scope, "src", "edited.txt"), "pristine\n", "utf8");
    await new SvnRunner(svn).run(["add", "--", path.join(scope, "src", "edited.txt")], { cwd: scope });
    await writeFile(path.join(scope, "src", "edited.txt"), "pristine\nlocal edit\n", "utf8");
    await writeFile(path.join(scope, "loose.txt"), "not versioned\n", "utf8");

    const listing = await service.listLocalPaths(scope, "src", {});

    const clean = listing.entries.find((entry) => entry.name === "clean.txt");
    // This is the whole point: `svn status` reports nothing for clean.txt, so
    // previously it was reachable only by typing its path.
    expect(clean).toMatchObject({ versioned: true, changed: false, isDirectory: false });
    const edited = listing.entries.find((entry) => entry.name === "edited.txt");
    expect(edited).toMatchObject({ versioned: true, changed: true });

    const root = await service.listLocalPaths(scope, ".", {});
    // `changed` means "SVN reports a pending change", which an unversioned file
    // is not: it is reported as unversioned, and that is the state the picker
    // shows so the user knows a versioned action cannot target it yet.
    expect(root.entries.find((entry) => entry.name === "loose.txt"))
      .toMatchObject({ versioned: false, changed: false });
    expect(root.entries.find((entry) => entry.name === "src"))
      .toMatchObject({ versioned: true, isDirectory: true });
    expect(root.entries.map((entry) => entry.name)).not.toContain(".svn");
    expect(root.skipped).toEqual([{ name: ".svn", reason: "administration" }]);
    void base;
  }, 60_000);

  it("reports a path SVN has not added as not under version control", async () => {
    const { scope, service } = await createFixture({ "src/clean.txt": "pristine\n" });
    await writeFile(path.join(scope, "src", "brand-new.txt"), "new\n", "utf8");

    const listing = await service.listLocalPaths(scope, "src", {});

    // The picker says plainly that a versioned action cannot target it yet, and
    // it does not guess that the file is ignored: this client's config reports
    // it as unversioned, and an unproven claim would be worse than none.
    const entry = listing.entries.find((candidate) => candidate.name === "brand-new.txt");
    expect(entry).toMatchObject({ versioned: false, changed: false });
    expect(entry && "ignored" in entry).toBe(false);
    expect(listing.entries.find((entry) => entry.name === "clean.txt"))
      .toMatchObject({ versioned: true, changed: false });
  }, 60_000);

  it("never authorizes a path outside the scope, however it is spelled", async () => {
    const { scope, service } = await createFixture({ "src/clean.txt": "pristine\n" });
    await mkdir(path.join(path.dirname(scope), "outside"), { recursive: true });

    for (const relativePath of ["..", "../outside", "src/../../outside"]) {
      await expect(service.listLocalPaths(scope, relativePath, {}), relativePath)
        .rejects.toThrow(/outside the active working-copy scope/u);
    }
  }, 60_000);
});
