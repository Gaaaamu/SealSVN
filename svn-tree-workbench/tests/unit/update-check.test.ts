import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTOMATIC_CHECK_INTERVAL_MS, isNewerVersion, parseLatestRelease, parseVersion, UpdateChecker, type ReleaseFetch,
} from "../../server/src/update-check.js";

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
