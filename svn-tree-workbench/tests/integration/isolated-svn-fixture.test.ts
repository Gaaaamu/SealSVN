import { appendFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createIsolatedSvnFixture,
  type IsolatedSvnFixture,
  type IsolatedSvnFixtureOptions,
} from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin, svnserve } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin, svnserve]);

describe.skipIf(!toolsAvailable)("isolated SVN fixture", () => {
  const fixtures: IsolatedSvnFixture[] = [];

  const track = async (fixturePromise: Promise<IsolatedSvnFixture>): Promise<IsolatedSvnFixture> => {
    const fixture = await fixturePromise;
    fixtures.push(fixture);
    return fixture;
  };
  const createFixture = (options?: IsolatedSvnFixtureOptions) => track(createIsolatedSvnFixture(options));

  afterAll(async () => {
    for (const fixture of fixtures) await fixture.cleanup();
  });

  it("seeds content and observes the remote tree, content, properties, and HEAD revision", async () => {
    const fixture = await createFixture({
      seedFiles: {
        "trunk/notes.txt": "one\ntwo\nthree\n",
        "README.txt": "readme\n",
      },
    });

    const topLevel = await fixture.remoteList();
    expect(topLevel).toEqual(expect.arrayContaining([
      { path: "trunk", kind: "dir" },
      { path: "README.txt", kind: "file" },
    ]));
    expect(await fixture.remoteList("trunk")).toEqual([{ path: "trunk/notes.txt", kind: "file" }]);
    const recursive = await fixture.remoteList("", { recursive: true });
    expect(recursive).toEqual(expect.arrayContaining([
      { path: "trunk", kind: "dir" },
      { path: "trunk/notes.txt", kind: "file" },
      { path: "README.txt", kind: "file" },
    ]));
    expect((await fixture.remoteCat("trunk/notes.txt")).toString("utf8")).toBe("one\ntwo\nthree\n");

    await fixture.svn(["propset", "test:flag", "seeded", path.join(fixture.workingCopy, "trunk", "notes.txt")]);
    await fixture.svn(["commit", fixture.workingCopy, "-m", "Set fixture property"]);
    expect(await fixture.remotePropget("trunk/notes.txt", "test:flag")).toBe("seeded");
    expect(await fixture.remotePropget("trunk/notes.txt")).toEqual({ "test:flag": "seeded" });

    const headBefore = await fixture.remoteHeadRevision();
    const second = await fixture.checkoutSecondWorkingCopy();
    await appendFile(path.join(second, "README.txt"), "second working copy\n", "utf8");
    await fixture.svn(["commit", second, "-m", "Second working copy change"]);
    expect(await fixture.remoteHeadRevision()).toBe(headBefore + 1);
    expect((await fixture.remoteCat("README.txt")).toString("utf8")).toBe("readme\nsecond working copy\n");
  }, 60_000);

  it("creates a real text conflict through a second working copy", async () => {
    const fixture = await createFixture({
      seedFiles: { "conflict.txt": "one\nbase\nthree\n" },
    });

    const conflictedPath = await fixture.createTextConflict("conflict.txt", {
      mine: "one\nmine\nthree\n",
      incoming: "one\nincoming\nthree\n",
    });
    expect(conflictedPath).toBe(path.join(fixture.workingCopy, "conflict.txt"));

    const status = await fixture.svn(["status", "--xml", "--", conflictedPath], { cwd: fixture.workingCopy });
    expect(status).toContain('item="conflicted"');
    expect((await fixture.remoteCat("conflict.txt")).toString("utf8")).toBe("one\nincoming\nthree\n");
  }, 60_000);

  it("wires a second isolated repository as an external with a distinguishable owner", async () => {
    const fixture = await createFixture({
      seedFiles: { "main.txt": "main\n" },
      externals: { name: "vendor", files: { "conflicted.txt": "external\n" } },
    });

    expect(fixture.externalRepositoryUrl).toBeDefined();
    const externalCheckout = path.join(fixture.workingCopy, "vendor");
    expect((await stat(externalCheckout)).isDirectory()).toBe(true);
    expect((await stat(path.join(externalCheckout, "conflicted.txt"))).isFile()).toBe(true);

    const mainRoot = (await fixture.svn(["info", "--show-item", "repos-root-url", "--", fixture.workingCopy])).trim();
    const externalRoot = (await fixture.svn(["info", "--show-item", "repos-root-url", "--", externalCheckout])).trim();
    expect(externalRoot).toBe(fixture.externalRepositoryUrl);
    expect(externalRoot).not.toBe(mainRoot);
    expect(mainRoot).toBe(fixture.repositoryUrl);
    expect(await fixture.remotePropget("", "svn:externals")).toContain("vendor");
  }, 60_000);

  it("serves the repository over svn:// with passwd authentication until stopped", async () => {
    const fixture = await createFixture({
      seedFiles: { "served.txt": "over svnserve\n" },
    });
    const server = await fixture.startSvnserve();
    const listArgs = [
      "list",
      "--username",
      server.username,
      "--password",
      server.password,
      "--no-auth-cache",
      "--",
      server.url,
    ];

    expect(await fixture.svn(listArgs)).toContain("served.txt");
    await expect(fixture.svn([
      "list",
      "--username",
      server.username,
      "--password",
      "wrong-password",
      "--no-auth-cache",
      "--",
      server.url,
    ])).rejects.toThrow();

    await server.stop();
    await expect(fixture.svn(listArgs)).rejects.toThrow();
    await expect(server.stop()).resolves.toBeUndefined();
  }, 60_000);

  it("removes only its own temporary root on cleanup and stays idempotent", async () => {
    const fixture = await createFixture({ seedFiles: { "temp.txt": "temp\n" } });
    const root = fixture.root;
    expect(root.startsWith(os.tmpdir())).toBe(true);
    expect((await stat(root)).isDirectory()).toBe(true);

    await fixture.cleanup();
    await expect(stat(root)).rejects.toThrow();
    await expect(fixture.cleanup()).resolves.toBeUndefined();
  }, 60_000);
});
