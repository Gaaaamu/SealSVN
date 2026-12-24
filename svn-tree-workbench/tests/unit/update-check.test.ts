import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATIC_CHECK_INTERVAL_MS, readRecordedPortable, UpdateChecker, type ReleaseFetch } from "../../server/src/update-check.js";
import {
  isNewerVersion, isReleaseDownloadHost, parseLatestRelease, parsePortableAsset, parseVersion,
} from "../../server/src/release-feed.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stateFile(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-update-"));
  roots.push(root);
  return path.join(root, "update-check.json");
}

const release = (tag: string) => ({ tag_name: tag, html_url: `https://github.com/Gaaaamu/SealSVN/releases/tag/${tag}`, draft: false, prerelease: false });

function fakeFetch(responses: Array<unknown>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetch: ReleaseFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { ok: next !== undefined, json: async () => next };
  };
  return { calls, fetch };
}

describe("update check", () => {
  it("compares strict three-part versions", () => {
    expect(parseVersion("v0.8.46")).toEqual([0, 8, 46]);
    expect(parseVersion("0.8")).toBeUndefined();
    expect(parseVersion("0.8.46-beta")).toBeUndefined();
    expect(isNewerVersion("0.8.46", "0.8.45")).toBe(true);
    expect(isNewerVersion("0.10.0", "0.9.9")).toBe(true);
    expect(isNewerVersion("0.8.45", "0.8.45")).toBe(false);
    expect(isNewerVersion("0.8.44", "0.8.45")).toBe(false);
  });

  it("accepts only published releases whose page is in the SealSVN repository", () => {
    expect(parseLatestRelease(release("v0.8.46"))).toEqual({ version: "0.8.46", url: "https://github.com/Gaaaamu/SealSVN/releases/tag/v0.8.46" });
    expect(parseLatestRelease({ ...release("v0.8.46"), html_url: "https://example.test/releases/v0.8.46" })).toBeUndefined();
    expect(parseLatestRelease({ ...release("v0.8.46"), prerelease: true })).toBeUndefined();
    expect(parseLatestRelease({ ...release("next") })).toBeUndefined();
  });

  it("installs only the named portable asset of the release, with a GitHub SHA-256 digest", () => {
    const digest = "AB".repeat(32);
    const asset = {
      name: "SealSVN-0.8.49-portable.exe", size: 1024, digest: `sha256:${digest}`,
      browser_download_url: "https://github.com/Gaaaamu/SealSVN/releases/download/v0.8.49/SealSVN-0.8.49-portable.exe",
    };
    const body = { ...release("v0.8.49"), assets: [{ name: "notes.txt" }, asset] };
    expect(parsePortableAsset(body)).toEqual({
      version: "0.8.49", name: asset.name, url: asset.browser_download_url, size: 1024, sha256: digest.toLowerCase(),
    });
    expect(parsePortableAsset({ ...body, assets: [{ ...asset, digest: undefined }] })).toBeUndefined();
    expect(parsePortableAsset({ ...body, assets: [{ ...asset, digest: `sha1:${"a".repeat(40)}` }] })).toBeUndefined();
    expect(parsePortableAsset({ ...body, assets: [{ ...asset, name: "SealSVN-0.8.48-portable.exe" }] })).toBeUndefined();
    expect(parsePortableAsset({ ...body, assets: [{ ...asset, browser_download_url: "https://example.test/SealSVN-0.8.49-portable.exe" }] })).toBeUndefined();
    expect(parsePortableAsset({ ...body, assets: [{ ...asset, size: 0 }] })).toBeUndefined();
    expect(parsePortableAsset({ ...body, prerelease: true })).toBeUndefined();
  });

  it("follows a download only to GitHub release hosts over HTTPS", () => {
    expect(isReleaseDownloadHost("https://github.com/Gaaaamu/SealSVN/releases/download/v1.0.0/a.exe")).toBe(true);
    expect(isReleaseDownloadHost("https://release-assets.githubusercontent.com/github-production-release-asset/1")).toBe(true);
    expect(isReleaseDownloadHost("http://release-assets.githubusercontent.com/x")).toBe(false);
    expect(isReleaseDownloadHost("https://githubusercontent.com.example.test/x")).toBe(false);
    expect(isReleaseDownloadHost("not a url")).toBe(false);
  });

  it("reports a newer release once, until About acknowledges it", async () => {
    const { calls, fetch } = fakeFetch([release("v0.8.46")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => Date.parse("2026-12-04T00:00:00Z") });
    const found = await checker.check();
    expect(found).toMatchObject({ currentVersion: "0.8.45", latestVersion: "0.8.46", available: true, unseen: true, failed: false });
    expect(calls[0]?.url).toBe("https://api.github.com/repos/Gaaaamu/SealSVN/releases/latest");
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(await checker.markSeen()).toMatchObject({ available: true, unseen: false });
    expect(await checker.status()).toMatchObject({ available: true, unseen: false });
  });

  it("records the installer it found and keeps it through a failed check", async () => {
    const filePath = await stateFile();
    const name = "SealSVN-0.8.46-portable.exe";
    const url = `https://github.com/Gaaaamu/SealSVN/releases/download/v0.8.46/${name}`;
    const body = { ...release("v0.8.46"), assets: [{ name, size: 1024, digest: `sha256:${"ab".repeat(32)}`, browser_download_url: url }] };
    const { fetch } = fakeFetch([body, new Error("rate limited")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath, fetch });
    const portable = { version: "0.8.46", name, url, size: 1024, sha256: "ab".repeat(32) };
    expect(await readRecordedPortable(filePath)).toBeUndefined();
    await checker.check(true);
    expect(await readRecordedPortable(filePath)).toEqual(portable);
    expect(await checker.check(true)).toMatchObject({ available: true, failed: true });
    expect(await readRecordedPortable(filePath)).toEqual(portable);
    // An edited record is held to the same rules as the feed.
    const state = JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>;
    for (const change of [{ url: `https://example.test/${name}` }, { sha256: "" }, { size: 0 }, { version: "0.8.47" }, { name: "other.exe" }]) {
      await writeFile(filePath, JSON.stringify({ ...state, portable: { ...portable, ...change } }));
      expect(await readRecordedPortable(filePath)).toBeUndefined();
    }
  });

  it("reuses a result from the last day unless the check is manual", async () => {
    let now = Date.parse("2026-12-04T00:00:00Z");
    const { calls, fetch } = fakeFetch([release("v0.8.45"), release("v0.8.46"), release("v0.8.47")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => now });
    expect(await checker.check()).toMatchObject({ available: false, latestVersion: "0.8.45" });
    now += AUTOMATIC_CHECK_INTERVAL_MS - 1;
    expect(await checker.check()).toMatchObject({ available: false });
    expect(calls).toHaveLength(1);
    expect(await checker.check(true)).toMatchObject({ available: true, latestVersion: "0.8.46", unseen: true });
    now += AUTOMATIC_CHECK_INTERVAL_MS;
    expect(await checker.check()).toMatchObject({ latestVersion: "0.8.47", unseen: true });
    expect(calls).toHaveLength(3);
  });

  it("records a failed check quietly and keeps the last known release", async () => {
    let now = Date.parse("2026-12-04T00:00:00Z");
    const { fetch } = fakeFetch([release("v0.8.46"), new Error("offline"), undefined]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => now });
    await checker.check();
    now += AUTOMATIC_CHECK_INTERVAL_MS;
    expect(await checker.check()).toMatchObject({ failed: true, available: true, latestVersion: "0.8.46" });
    expect(await checker.check(true)).toMatchObject({ failed: true });
  });

  it("opens only the release page it recorded", async () => {
    const opened: string[] = [];
    const { fetch } = fakeFetch([release("v0.8.46")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, open: async (url) => { opened.push(url); } });
    await expect(checker.openRelease()).rejects.toThrow(/No release page/u);
    await checker.check();
    await checker.openRelease();
    expect(opened).toEqual(["https://github.com/Gaaaamu/SealSVN/releases/tag/v0.8.46"]);
  });
});
