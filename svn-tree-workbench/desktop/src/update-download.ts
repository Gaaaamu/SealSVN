import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  isNewerVersion, isReleaseDownloadHost, LATEST_RELEASE_API, parsePortableAsset, parseVersion, type PortableAsset,
} from "../../server/src/release-feed.js";

/** No bytes for this long ends the attempt; a later one resumes the partial file. */
const STALL_TIMEOUT_MS = 30_000;
const FEED_TIMEOUT_MS = 15_000;
const DOWNLOAD_NAME = /^SealSVN-(\d+\.\d+\.\d+)-portable\.exe(?:\.partial)?$/u;

export type UpdateFailure = "network" | "verify" | "unavailable" | "cancelled";

export class UpdateDownloadError extends Error {
  constructor(readonly code: UpdateFailure, message: string) { super(message); }
}

export interface DownloadProgress { received: number; total: number }

export interface FetchResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: { get(name: string): string | null };
  body: AsyncIterable<Uint8Array> | null;
  json(): Promise<unknown>;
}

export type UpdateFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<FetchResponse>;

async function hashFile(file: string, hash: Hash = createHash("sha256")): Promise<Hash> {
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash;
}

async function fileSize(file: string): Promise<number | undefined> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

/** True when `file` is exactly the asset GitHub published. */
export async function matchesAsset(file: string, asset: Pick<PortableAsset, "size" | "sha256">): Promise<boolean> {
  if (await fileSize(file) !== asset.size) return false;
  return (await hashFile(file)).digest("hex") === asset.sha256;
}

async function latestPortable(fetch: UpdateFetch, currentVersion: string, signal?: AbortSignal): Promise<PortableAsset | undefined> {
  const timeout = AbortSignal.timeout(FEED_TIMEOUT_MS);
  let body: unknown;
  try {
    const response = await fetch(LATEST_RELEASE_API, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": `SealSVN/${currentVersion}` },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new UpdateDownloadError("network", `Release feed answered ${response.status}.`);
    body = await response.json();
  } catch (error) {
    if (signal?.aborted) throw new UpdateDownloadError("cancelled", "Download cancelled.");
    if (error instanceof UpdateDownloadError) throw error;
    throw new UpdateDownloadError("network", error instanceof Error ? error.message : String(error));
  }
  return parsePortableAsset(body);
}

/**
 * Finds the installer of the newest release, if it is newer than
 * `currentVersion`. GitHub limits feed requests per public address, which
 * people behind one proxy share; when the feed does not answer, the installer
 * the last update check `recorded` is used instead.
 */
export async function findNewerPortable(
  fetch: UpdateFetch,
  currentVersion: string,
  options: { signal?: AbortSignal; recorded?: () => Promise<PortableAsset | undefined> } = {},
): Promise<PortableAsset> {
  let asset: PortableAsset | undefined;
  try {
    asset = await latestPortable(fetch, currentVersion, options.signal);
  } catch (error) {
    if (!(error instanceof UpdateDownloadError) || error.code !== "network") throw error;
    asset = await options.recorded?.();
    if (!asset || !isNewerVersion(asset.version, currentVersion)) throw error;
  }
  if (!asset || !isNewerVersion(asset.version, currentVersion)) {
    throw new UpdateDownloadError("unavailable", "No newer installable release is published.");
  }
  return asset;
}

/**
 * Downloads `asset` into `directory` and returns the verified file. A partial
 * file from an interrupted attempt is resumed with an HTTP range request; the
 * result is kept only if its size and SHA-256 match what GitHub published.
 */
export async function downloadPortable(options: {
  fetch: UpdateFetch;
  asset: PortableAsset;
  directory: string;
  currentVersion: string;
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}): Promise<string> {
  const { asset, directory } = options;
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, asset.name);
  if (await matchesAsset(target, asset)) return target;
  await rm(target, { force: true });
  const partial = `${target}.partial`;
  let received = await fileSize(partial) ?? 0;
  if (received >= asset.size) { await rm(partial, { force: true }); received = 0; }
  let hash = received ? await hashFile(partial) : createHash("sha256");

  const stall = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const touch = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(), STALL_TIMEOUT_MS); };
  const signal = options.signal ? AbortSignal.any([options.signal, stall.signal]) : stall.signal;
  touch();
  try {
    const response = await options.fetch(asset.url, {
      headers: { "User-Agent": `SealSVN/${options.currentVersion}`, ...(received ? { Range: `bytes=${received}-` } : {}) },
      signal,
    });
    if (!isReleaseDownloadHost(response.url || asset.url)) throw new UpdateDownloadError("network", "Download left the GitHub release hosts.");
    const resumed = response.status === 206 && (response.headers.get("content-range") ?? "").startsWith(`bytes ${received}-`);
    if (!resumed) {
      if (response.status !== 200 || !response.ok) throw new UpdateDownloadError("network", `Download answered ${response.status}.`);
      received = 0;
      hash = createHash("sha256");
    }
    if (!response.body) throw new UpdateDownloadError("network", "Download returned no content.");
    const file = await open(partial, resumed ? "a" : "w");
    try {
      options.onProgress?.({ received, total: asset.size });
      for await (const chunk of response.body) {
        touch();
        received += chunk.byteLength;
        if (received > asset.size) throw new UpdateDownloadError("verify", "Download is larger than the published file.");
        hash.update(chunk);
        await file.write(chunk);
        options.onProgress?.({ received, total: asset.size });
      }
    } finally {
      await file.close();
    }
  } catch (error) {
    if (options.signal?.aborted) throw new UpdateDownloadError("cancelled", "Download cancelled.");
    if (error instanceof UpdateDownloadError) {
      if (error.code === "verify") await rm(partial, { force: true });
      throw error;
    }
    throw new UpdateDownloadError("network", stall.signal.aborted ? "Download stalled." : error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
  }
  if (received !== asset.size) throw new UpdateDownloadError("network", "Download ended early.");
  if (hash.digest("hex") !== asset.sha256) {
    await rm(partial, { force: true });
    throw new UpdateDownloadError("verify", "Downloaded file does not match the published SHA-256.");
  }
  await rename(partial, target);
  return target;
}

/** Removes downloads for versions this copy already is (or is newer than). */
export async function removeInstalledDownloads(directory: string, currentVersion: string): Promise<void> {
  let names: string[];
  try { names = await readdir(directory); } catch { return; }
  await Promise.all(names.map(async (name) => {
    const version = DOWNLOAD_NAME.exec(name)?.[1];
    if (!version || !parseVersion(version) || isNewerVersion(version, currentVersion)) return;
    await rm(path.join(directory, name), { force: true }).catch(() => undefined);
  }));
}
