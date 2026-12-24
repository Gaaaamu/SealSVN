import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AUTOMATIC_CHECK_INTERVAL_MS, UpdateChecker, type ReleaseFetch } from "../../server/src/update-check.js";
import { isNewerVersion, isReleaseDownloadHost, parseReleaseManifest, parseVersion } from "../../server/src/release-feed.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stateFile(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-update-"));
  roots.push(root);
  return path.join(root, "update-check.json");
}

const release = (version: string) => ({ version, size: 1024, sha256: "ab".repeat(32) });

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

  it("derives the installer from a complete release manifest only", () => {
    expect(parseReleaseManifest(release("0.8.59"))).toEqual({
      version: "0.8.59", name: "SealSVN-0.8.59-portable.exe", size: 1024, sha256: "ab".repeat(32),
      url: "https://github.com/Gaaaamu/SealSVN/releases/download/v0.8.59/SealSVN-0.8.59-portable.exe",
    });
    for (const change of [{ version: "v0.8.59" }, { version: "../0.8.59" }, { version: undefined }, { size: 0 }, { size: "1024" }, { sha256: "ab" }, { sha256: undefined }]) {
      expect(parseReleaseManifest({ ...release("0.8.59"), ...change })).toBeUndefined();
    }
    expect(parseReleaseManifest(undefined)).toBeUndefined();
  });

  it("follows a download only to GitHub release hosts over HTTPS", () => {
    expect(isReleaseDownloadHost("https://github.com/Gaaaamu/SealSVN/releases/download/v1.0.0/a.exe")).toBe(true);
    expect(isReleaseDownloadHost("https://release-assets.githubusercontent.com/github-production-release-asset/1")).toBe(true);
    expect(isReleaseDownloadHost("http://release-assets.githubusercontent.com/x")).toBe(false);
    expect(isReleaseDownloadHost("https://githubusercontent.com.example.test/x")).toBe(false);
    expect(isReleaseDownloadHost("not a url")).toBe(false);
  });

  it("reports a newer release once, until About acknowledges it", async () => {
    const { calls, fetch } = fakeFetch([release("0.8.46")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => Date.parse("2026-12-04T00:00:00Z") });
    const found = await checker.check();
    expect(found).toMatchObject({ currentVersion: "0.8.45", latestVersion: "0.8.46", available: true, unseen: true, failed: false });
    // Never api.github.com: its hourly limit is shared by everyone behind one address.
    expect(calls[0]?.url).toBe("https://github.com/Gaaaamu/SealSVN/releases/latest/download/latest.json");
    expect(calls[0]?.headers).not.toHaveProperty("Authorization");
    expect(await checker.markSeen()).toMatchObject({ available: true, unseen: false });
    expect(await checker.status()).toMatchObject({ available: true, unseen: false });
  });

  it("reuses a result from the last day unless the check is manual", async () => {
    let now = Date.parse("2026-12-04T00:00:00Z");
    const { calls, fetch } = fakeFetch([release("0.8.45"), release("0.8.46"), release("0.8.47")]);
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

  it("retries a failed automatic check at the next start instead of a day later", async () => {
    const now = Date.parse("2026-12-04T00:00:00Z");
    const { calls, fetch } = fakeFetch([new Error("offline"), release("0.8.46")]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => now });
    expect(await checker.check()).toMatchObject({ failed: true, available: false });
    expect(await checker.check()).toMatchObject({ failed: false, available: true, latestVersion: "0.8.46" });
    await checker.check();
    expect(calls).toHaveLength(2);
  });

  it("records a failed check quietly and keeps the last known release", async () => {
    let now = Date.parse("2026-12-04T00:00:00Z");
    const { fetch } = fakeFetch([release("0.8.46"), new Error("offline"), undefined]);
    const checker = new UpdateChecker({ currentVersion: "0.8.45", filePath: await stateFile(), fetch, now: () => now });
    await checker.check();
    now += AUTOMATIC_CHECK_INTERVAL_MS;
    expect(await checker.check()).toMatchObject({ failed: true, available: true, latestVersion: "0.8.46" });
    expect(await checker.check(true)).toMatchObject({ failed: true });
  });
});
