/**
 * The GitHub release feed SealSVN updates from, read by the workbench's update
 * check and by the desktop's in-app installer. Pure parsing only: nothing here
 * touches the network or the disk.
 */

/** The only repository SealSVN reads release information from. */
export const RELEASE_REPOSITORY = "Gaaaamu/SealSVN";
/** GitHub's page for the newest release; opens without knowing its version. */
export const LATEST_RELEASE_PAGE = `https://github.com/${RELEASE_REPOSITORY}/releases/latest`;
/**
 * A small file every release carries (scripts/publish-github-release.mjs). It
 * is an ordinary download: api.github.com allows 60 requests an hour per
 * public address, which people behind one proxy use up together.
 */
export const LATEST_RELEASE_MANIFEST = `${LATEST_RELEASE_PAGE}/download/latest.json`;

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
  /** Lowercase hex SHA-256 of the published file. */
  sha256: string;
}

/** The installer a release manifest describes; its address follows from the version. */
export function parseReleaseManifest(body: unknown): PortableAsset | undefined {
  if (!body || typeof body !== "object") return undefined;
  const { version, size, sha256 } = body as Record<string, unknown>;
  if (typeof version !== "string" || parseVersion(version)?.join(".") !== version) return undefined;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return undefined;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) return undefined;
  const name = portableAssetName(version);
  return { version, name, url: `https://github.com/${RELEASE_REPOSITORY}/releases/download/v${version}/${name}`, size, sha256 };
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
