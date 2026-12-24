import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LATEST_RELEASE_MANIFEST, parseReleaseManifest } from "../../server/src/release-feed.ts";
import {
  githubRepository, parseGithubReleaseArguments, portableDigest, publishGithubRelease, releaseNotes, staleReleaseTags,
} from "../../scripts/publish-github-release.mjs";

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function project({ portable = true, repository = "github:owner/SealSVN" } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-gh-release-"));
  roots.push(root);
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "0.8.44", ...(repository ? { repository } : {}) }));
  await mkdir(path.join(root, "release"));
  if (portable) await writeFile(path.join(root, "release", "SealSVN-0.8.44-portable.exe"), "MZ");
  return root;
}

const SHA256 = createHash("sha256").update("MZ").digest("hex");
const DIGEST = `sha256:${SHA256}`;

function fakeExec({ dirty = "", releases = [], digest = DIGEST } = {}) {
  const calls = [];
  let uploaded;
  const exec = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "gh" && args[1] === "create") uploaded = await readFile(args[4], "utf8");
    if (command === "git" && args[0] === "status") return dirty;
    if (command === "gh" && args[1] === "list") return JSON.stringify(releases);
    if (command === "gh" && args[0] === "api") return JSON.stringify({ assets: [{ name: "SealSVN-0.8.44-portable.exe", digest }] });
    return "";
  };
  return { calls, exec, uploaded: () => uploaded };
}

describe("publish-github-release", () => {
  it("parses repeated notes and rejects unknown options", () => {
    expect(parseGithubReleaseArguments(["--note", "A", "--note", "B"])).toEqual({ notes: ["A", "B"] });
    expect(() => parseGithubReleaseArguments(["--exe", "x"])).toThrow(/Unknown option/u);
    expect(() => parseGithubReleaseArguments(["--note"])).toThrow(/needs a value/u);
    expect(releaseNotes("0.8.44", [])).toBe("SealSVN 0.8.44");
    expect(releaseNotes("0.8.44", ["A", "B"])).toBe("- A\n- B");
  });

  it("reads the public repository from package.json", () => {
    expect(githubRepository("github:owner/SealSVN")).toBe("owner/SealSVN");
    expect(githubRepository({ type: "git", url: "git+https://github.com/owner/SealSVN.git" })).toBe("owner/SealSVN");
    expect(() => githubRepository(undefined)).toThrow(/repository/u);
  });

  it("keeps only the new release", () => {
    expect(staleReleaseTags([{ tagName: "v0.8.44" }, { tagName: "v0.8.43" }, { tagName: "v0.8.42" }], "v0.8.44"))
      .toEqual(["v0.8.43", "v0.8.42"]);
  });

  it("uploads the portable to the public repository, then deletes older releases there", async () => {
    const root = await project();
    const { calls, exec, uploaded } = fakeExec({ releases: [{ tagName: "v0.8.44" }, { tagName: "v0.8.43" }] });
    const result = await publishGithubRelease(["--note", "Faster"], root, exec);
    expect(result).toMatchObject({ tag: "v0.8.44", repo: "owner/SealSVN", removed: ["v0.8.43"] });
    expect(calls).toContainEqual([
      "gh", "release", "create", "v0.8.44", path.join(root, "release", "SealSVN-0.8.44-portable.exe"), path.join(root, "release", "latest.json"),
      "--repo", "owner/SealSVN", "--title", "SealSVN 0.8.44", "--notes", "- Faster", "--latest",
    ]);
    // What was uploaded is what installed copies look for and can read.
    expect(path.posix.basename(LATEST_RELEASE_MANIFEST)).toBe("latest.json");
    expect(parseReleaseManifest(JSON.parse(uploaded()))).toMatchObject({ version: "0.8.44", name: "SealSVN-0.8.44-portable.exe", size: 2, sha256: SHA256 });
    expect(await readdir(path.join(root, "release"))).toEqual(["SealSVN-0.8.44-portable.exe"]);
    expect(calls.at(-1)).toEqual(["gh", "release", "delete", "v0.8.43", "--repo", "owner/SealSVN", "--yes"]);
  });

  it("keeps older releases unless GitHub's digest matches the local portable", async () => {
    expect(portableDigest({ assets: [{ name: "a.exe", digest: DIGEST }] }, "a.exe")).toBe(DIGEST);
    expect(portableDigest({ assets: [{ name: "b.exe", digest: DIGEST }] }, "a.exe")).toBeUndefined();
    for (const digest of [null, `sha256:${"a".repeat(64)}`]) {
      const { calls, exec } = fakeExec({ releases: [{ tagName: "v0.8.44" }, { tagName: "v0.8.43" }], digest });
      await expect(publishGithubRelease([], await project(), exec)).rejects.toThrow(/does not match/u);
      expect(calls).toContainEqual(["gh", "api", "repos/owner/SealSVN/releases/tags/v0.8.44"]);
      expect(calls.some(([, , subcommand]) => subcommand === "delete")).toBe(false);
    }
  });

  it("refuses without the portable, a repository, or with uncommitted changes", async () => {
    await expect(publishGithubRelease([], await project({ portable: false }), fakeExec().exec)).rejects.toThrow(/Portable not found/u);
    await expect(publishGithubRelease([], await project({ repository: null }), fakeExec().exec)).rejects.toThrow(/repository/u);
    const dirty = fakeExec({ dirty: " M package.json\n" });
    await expect(publishGithubRelease([], await project(), dirty.exec)).rejects.toThrow(/Commit the release/u);
    expect(dirty.calls.some(([command]) => command === "gh")).toBe(false);
  });
});
