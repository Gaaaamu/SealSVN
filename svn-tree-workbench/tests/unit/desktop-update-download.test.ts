import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  downloadPortable, findNewerPortable, removeInstalledDownloads, UpdateDownloadError, type FetchResponse, type UpdateFetch,
} from "../../desktop/src/update-download.js";
import type { PortableAsset } from "../../server/src/release-feed.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function directory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-update-download-"));
  roots.push(root);
  return root;
}

const content = Buffer.from(Array.from({ length: 4096 }, (_, index) => index % 251));
const asset: PortableAsset = {
  version: "0.9.0",
  name: "SealSVN-0.9.0-portable.exe",
  url: "https://github.com/Gaaaamu/SealSVN/releases/download/v0.9.0/SealSVN-0.9.0-portable.exe",
  size: content.length,
  sha256: createHash("sha256").update(content).digest("hex"),
};

function response(status: number, body: Buffer, extra: { url?: string; headers?: Record<string, string> } = {}): FetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: extra.url ?? "https://release-assets.githubusercontent.com/github-production-release-asset/1",
    headers: { get: (name) => extra.headers?.[name.toLowerCase()] ?? null },
    body: (async function* () { for (let start = 0; start < body.length; start += 1000) yield body.subarray(start, start + 1000); })(),
    json: async () => JSON.parse(body.toString("utf8")) as unknown,
  };
}

function recordingFetch(answer: (headers: Record<string, string>) => FetchResponse) {
  const calls: Array<Record<string, string>> = [];
  const fetch: UpdateFetch = async (_url, init) => {
    calls.push(init.headers);
    return answer(init.headers);
  };
  return { calls, fetch };
}

async function failure(promise: Promise<unknown>): Promise<UpdateDownloadError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(UpdateDownloadError);
  return error as UpdateDownloadError;
}

describe("desktop in-app update download", () => {
  it("keeps the installer only after its size and SHA-256 match the release", async () => {
    const root = await directory();
    const progress: number[] = [];
    const { calls, fetch } = recordingFetch(() => response(200, content));
    const file = await downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48", onProgress: ({ received }) => progress.push(received) });
    expect(file).toBe(path.join(root, asset.name));
    expect(await readFile(file)).toEqual(content);
    expect(await readdir(root)).toEqual([asset.name]);
    expect(calls[0]).not.toHaveProperty("Range");
    expect(progress.at(-1)).toBe(content.length);
    // A finished download is reused without another request.
    await downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48" });
    expect(calls).toHaveLength(1);
  });

  it("resumes an interrupted download with a range request", async () => {
    const root = await directory();
    await writeFile(path.join(root, `${asset.name}.partial`), content.subarray(0, 1500));
    const { calls, fetch } = recordingFetch(() => response(206, content.subarray(1500), { headers: { "content-range": `bytes 1500-${content.length - 1}/${content.length}` } }));
    const file = await downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48" });
    expect(calls[0]?.Range).toBe("bytes=1500-");
    expect(await readFile(file)).toEqual(content);
  });

  it("starts over when the server ignores the range", async () => {
    const root = await directory();
    await writeFile(path.join(root, `${asset.name}.partial`), Buffer.from("stale bytes"));
    const { fetch } = recordingFetch(() => response(200, content));
    expect(await readFile(await downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48" }))).toEqual(content);
  });

  it("deletes a download whose digest does not match", async () => {
    const root = await directory();
    const tampered = Buffer.from(content);
    tampered[10] = 0xff;
    const { fetch } = recordingFetch(() => response(200, tampered));
    expect((await failure(downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48" }))).code).toBe("verify");
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses a download redirected away from GitHub", async () => {
    const root = await directory();
    const { fetch } = recordingFetch(() => response(200, content, { url: "https://example.test/SealSVN.exe" }));
    expect((await failure(downloadPortable({ fetch, asset, directory: root, currentVersion: "0.8.48" }))).code).toBe("network");
    expect(await readdir(root)).not.toContain(asset.name);
  });

  it("offers only a newer release that carries an installable asset", async () => {
    const release = {
      tag_name: "v0.9.0", html_url: "https://github.com/Gaaaamu/SealSVN/releases/tag/v0.9.0", draft: false, prerelease: false,
      assets: [{ name: asset.name, browser_download_url: asset.url, size: asset.size, digest: `sha256:${asset.sha256}` }],
    };
    const feed = (body: unknown) => recordingFetch(() => response(200, Buffer.from(JSON.stringify(body)), { url: "https://api.github.com/repos/Gaaaamu/SealSVN/releases/latest" })).fetch;
    expect(await findNewerPortable(feed(release), "0.8.48")).toEqual(asset);
    expect((await failure(findNewerPortable(feed(release), "0.9.0"))).code).toBe("unavailable");
    expect((await failure(findNewerPortable(feed({ ...release, assets: [] }), "0.8.48"))).code).toBe("unavailable");
    const offline: UpdateFetch = async () => { throw new Error("offline"); };
    expect((await failure(findNewerPortable(offline, "0.8.48"))).code).toBe("network");
  });

  it("uses the installer the last check recorded when the release feed does not answer", async () => {
    const recorded = async () => asset;
    const limited = recordingFetch(() => response(403, Buffer.from('{"message":"API rate limit exceeded"}'))).fetch;
    const offline: UpdateFetch = async () => { throw new Error("offline"); };
    expect(await findNewerPortable(limited, "0.8.48", { recorded })).toEqual(asset);
    expect(await findNewerPortable(offline, "0.8.48", { recorded })).toEqual(asset);
    // Nothing recorded, or nothing newer: still a failed request, not an up-to-date copy.
    expect((await failure(findNewerPortable(limited, "0.8.48", { recorded: async () => undefined }))).code).toBe("network");
    expect((await failure(findNewerPortable(limited, "0.9.0", { recorded }))).code).toBe("network");
    // An answer from the feed always wins over the record.
    const withdrawn = recordingFetch(() => response(404, Buffer.from("{}"))).fetch;
    expect((await failure(findNewerPortable(withdrawn, "0.8.48", { recorded }))).code).toBe("unavailable");
    const cancelled = AbortSignal.abort();
    expect((await failure(findNewerPortable(offline, "0.8.48", { signal: cancelled, recorded }))).code).toBe("cancelled");
  });

  it("removes downloads the running version already replaced", async () => {
    const root = await directory();
    for (const name of ["SealSVN-0.8.47-portable.exe", "SealSVN-0.8.48-portable.exe.partial", "SealSVN-0.9.0-portable.exe", "notes.txt"]) {
      await writeFile(path.join(root, name), "x");
    }
    await removeInstalledDownloads(root, "0.8.48");
    expect((await readdir(root)).sort()).toEqual(["SealSVN-0.9.0-portable.exe", "notes.txt"]);
  });
});
