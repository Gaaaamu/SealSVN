import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RepositoryBrowser,
  normalizeRepositoryRootUrl,
  type RepositoryBrowserIdentity,
} from "../../server/src/repository-browser.js";
import { SvnCommandError, SvnRunner } from "../../server/src/svn-runner.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("repository browser isolated SVN integration", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let workingCopy = "";
  let identity: RepositoryBrowserIdentity;
  let browser: RepositoryBrowser;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-browser-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "working copy 中文");

    await mkdir(path.join(seed, "trunk", "目录 中文"), { recursive: true });
    await mkdir(path.join(seed, "trunk", "old-name"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "目录 中文", "hello @ world.txt"), "first line\r\n第二行\r\n", "utf8");
    await writeFile(path.join(seed, "trunk", "old-name", "historical.txt"), "historical content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "binary.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await writeFile(path.join(seed, "trunk", "large.txt"), `${"large repository preview content ".repeat(8)}\n`, "utf8");

    await run(svnadmin, ["create", repository]);
    repositoryUrl = normalizeRepositoryRootUrl(pathToFileURL(repository).href);
    await run(svn, ["import", seed, repositoryUrl, "-m", "Initial repository browser fixture", "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, workingCopy, "--non-interactive"]);

    await run(svn, ["propset", "svn:mime-type", "application/octet-stream", path.join(workingCopy, "trunk", "binary.dat"), "--non-interactive"], workingCopy);
    await run(svn, ["propset", "fixture:revision-marker", "r2", path.join(workingCopy, "trunk", "binary.dat"), "--non-interactive"], workingCopy);
    await run(svn, ["commit", path.join(workingCopy, "trunk", "binary.dat"), "-m", "Mark binary fixture", "--non-interactive"], workingCopy);
    await run(svn, ["move", path.join(workingCopy, "trunk", "old-name"), path.join(workingCopy, "trunk", "renamed-name"), "--non-interactive"], workingCopy);
    await run(svn, ["commit", path.join(workingCopy, "trunk"), "-m", "Rename historical directory", "--non-interactive"], workingCopy);
    await run(svn, ["delete", path.join(workingCopy, "trunk", "renamed-name"), "--non-interactive"], workingCopy);
    await run(svn, ["commit", path.join(workingCopy, "trunk"), "-m", "Delete historical directory", "--non-interactive"], workingCopy);

    const repositoryUuid = (await run(svn, ["info", "--show-item", "repos-uuid", "--non-interactive", "--", repositoryUrl])).stdout.trim();
    const repositoryRoot = normalizeRepositoryRootUrl(
      (await run(svn, ["info", "--show-item", "repos-root-url", "--non-interactive", "--", repositoryUrl])).stdout.trim(),
    );
    identity = { repositoryRoot, repositoryUuid };
    browser = new RepositoryBrowser(new SvnRunner(svn), { maxFileBytes: 64 });
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("pins HEAD and lists Unicode and at-sign paths as immediate children", async () => {
    const root = await browser.list(identity, { path: "/trunk" });
    expect(root.revision).toBe(4);
    expect(root.pegRevision).toBe(4);
    expect(root.entries.map((entry) => entry.name)).toEqual(expect.arrayContaining(["目录 中文", "binary.dat", "large.txt"]));
    expect(root.entries.some((entry) => entry.name === "renamed-name")).toBe(false);

    const unicodeDirectory = root.entries.find((entry) => entry.name === "目录 中文");
    expect(unicodeDirectory).toMatchObject({ kind: "dir", path: "/trunk/目录 中文" });
    expect(unicodeDirectory?.url).toContain("%E7%9B%AE%E5%BD%95%20%E4%B8%AD%E6%96%87");

    const nested = await browser.list(identity, { path: unicodeDirectory!.path, revision: root.revision, pegRevision: root.pegRevision });
    expect(nested.entries).toHaveLength(1);
    expect(nested.entries[0]).toMatchObject({ kind: "file", name: "hello @ world.txt", path: "/trunk/目录 中文/hello @ world.txt" });
    expect(nested.entries[0]!.url).toContain("hello%20%40%20world.txt");
  });

  it("reads small UTF-8 text and returns binary and large-file metadata without lossy content", async () => {
    const text = await browser.file(identity, {
      path: "/trunk/目录 中文/hello @ world.txt",
      revision: "HEAD",
      pegRevision: "HEAD",
    });
    expect(text).toMatchObject({
      contentKind: "text",
      binary: false,
      tooLarge: false,
      encoding: "utf8",
      eol: "crlf",
      text: "first line\r\n第二行\r\n",
    });

    const binary = await browser.file(identity, { path: "/trunk/binary.dat", revision: 4, pegRevision: 4 });
    expect(binary).toMatchObject({
      contentKind: "binary",
      binary: true,
      tooLarge: false,
      mimeType: "application/octet-stream",
      size: 4,
    });
    expect(binary.text).toBeUndefined();

    const large = await browser.file(identity, { path: "/trunk/large.txt", revision: 4, pegRevision: 4 });
    expect(large).toMatchObject({ contentKind: "unknown", binary: false, tooLarge: true });
    expect(large.text).toBeUndefined();
    expect(large.size).toBeGreaterThan(64);
  });

  it("uses peg history to browse a directory across rename and after deletion", async () => {
    const historicalDirectory = await browser.list(identity, {
      path: "/trunk/renamed-name",
      revision: 1,
      pegRevision: 3,
    });
    expect(historicalDirectory).toMatchObject({ revision: 1, pegRevision: 3 });
    expect(historicalDirectory.resolvedUrl).toMatch(/\/trunk\/old-name$/u);
    expect(historicalDirectory.entries).toEqual([
      expect.objectContaining({ name: "historical.txt", path: "/trunk/renamed-name/historical.txt" }),
    ]);

    const beforeDelete = await browser.file(identity, {
      path: "/trunk/renamed-name/historical.txt",
      revision: 3,
      pegRevision: 3,
    });
    expect(beforeDelete).toMatchObject({
      revision: 3,
      pegRevision: 3,
      contentKind: "text",
      text: "historical content\n",
    });

    const beforeRename = await browser.file(identity, {
      path: "/trunk/renamed-name/historical.txt",
      revision: 1,
      pegRevision: 3,
    });
    expect(beforeRename).toMatchObject({ revision: 1, pegRevision: 3, text: "historical content\n" });
    expect(beforeRename.resolvedUrl).toMatch(/\/trunk\/old-name\/historical\.txt$/u);
  });

  it("propagates a pre-cancelled signal before starting repository work", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(browser.list(identity, { path: "/trunk" }, { signal: controller.signal }))
      .rejects.toMatchObject({
        name: SvnCommandError.name,
        message: expect.stringMatching(/cancelled/i),
      });
  });
});
