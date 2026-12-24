/**
 * The GitHub release feed SealSVN updates from, read by the workbench's update
 * check and by the desktop's in-app installer. Pure parsing only: nothing here
 * touches the network or the disk.
 */

/** The only repository SealSVN reads release information from. */
export const RELEASE_REPOSITORY = "Gaaaamu/SealSVN";
export const RELEASE_PAGE_PREFIX = `https://github.com/${RELEASE_REPOSITORY}/releases/`;
export const LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`;

/** Strict `major.minor.patch`, optionally prefixed with `v`. */
export function parseVersion(value: unknown): [number, number, number] | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/u.exec(value.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== now[index]) return next[index]! > now[index]!;
  }
  return false;
}

const UNSAFE_URL = /["\s\u0000-\u001f]/u;

/** Reads only the version tag and the release page from the GitHub response. */
export function parseLatestRelease(body: unknown): { version: string; url: string } | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { tag_name: tag, html_url: url, draft, prerelease } = body as Record<string, unknown>;
  if (draft === true || prerelease === true) return undefined;
  const version = parseVersion(tag);
  if (!version || typeof url !== "string" || !url.startsWith(RELEASE_PAGE_PREFIX) || UNSAFE_URL.test(url)) return undefined;
  return { version: version.join("."), url };
}

/**
 * The asset name every release carries. Installed copies look it up by this
 * exact name, so it is a contract with every shipped version.
 */
export function portableAssetName(version: string): string {
  return `SealSVN-${version}-portable.exe`;
}

export interface PortableAsset {
  version: string;
  name: string;
  url: string;
  size: number;
  /** Lowercase hex SHA-256 that GitHub computed for the uploaded file. */
  sha256: string;
}

/**
 * The portable installer of the latest release, or undefined when the release
 * has none with a GitHub digest: without a digest it is never installed.
 */
export function parsePortableAsset(body: unknown): PortableAsset | undefined {
  const release = parseLatestRelease(body);
  const assets = (body as { assets?: unknown }).assets;
  if (!release || !Array.isArray(assets)) return undefined;
  const name = portableAssetName(release.version);
  const tag = (body as { tag_name: string }).tag_name.trim();
  const expectedUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/download/${encodeURIComponent(tag)}/${name}`;
  for (const candidate of assets) {
    if (!candidate || typeof candidate !== "object") continue;
    const { name: assetName, browser_download_url: url, size, digest } = candidate as Record<string, unknown>;
    if (assetName !== name) continue;
    const sha256 = typeof digest === "string" ? /^sha256:([0-9a-f]{64})$/iu.exec(digest)?.[1]?.toLowerCase() : undefined;
    if (url !== expectedUrl || typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 || !sha256) return undefined;
    return { version: release.version, name, url, size, sha256 };
  }
  return undefined;
}

/** Checks an asset SealSVN recorded on disk as strictly as one from the feed. */
export function parseRecordedPortable(value: unknown): PortableAsset | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { version, name, url, size, sha256 } = value as Record<string, unknown>;
  if (typeof version !== "string" || parseVersion(version)?.join(".") !== version || name !== portableAssetName(version)) return undefined;
  const base = `https://github.com/${RELEASE_REPOSITORY}/releases/download`;
  if (url !== `${base}/v${version}/${name}` && url !== `${base}/${version}/${name}`) return undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return undefined;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) return undefined;
  return { version, name, url, size, sha256 };
}

/** Hosts a release download may be served from after GitHub's redirect. */
export function isReleaseDownloadHost(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (url.hostname === "github.com" || url.hostname.endsWith(".githubusercontent.com"));
  } catch {
    return false;
  }
}
