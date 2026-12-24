import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import packageMetadata from "../../package.json" with { type: "json" };
import { windowsSystemRoot } from "./windows-powershell.js";
import {
  isNewerVersion, LATEST_RELEASE_API, parseLatestRelease, parsePortableAsset, parseRecordedPortable, parseVersion,
  RELEASE_PAGE_PREFIX, type PortableAsset,
} from "./release-feed.js";

/** Automatic checks run at most once per day. */
export const AUTOMATIC_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8_000;

export interface UpdateStatus {
  currentVersion: string;
  /** Newest published version, once a check has succeeded. */
  latestVersion?: string | undefined;
  releaseUrl?: string | undefined;
  /** A newer version than the running one is published. */
  available: boolean;
  /** `available`, and the user has not opened About since it was found. */
  unseen: boolean;
  checkedAt?: string | undefined;
  /** The most recent check could not reach or read the release feed. */
  failed: boolean;
}

interface UpdateState {
  checkedAt?: string | undefined;
  latestVersion?: string | undefined;
  releaseUrl?: string | undefined;
  /** The installer of `latestVersion`, for a download when the feed does not answer. */
  portable?: PortableAsset | undefined;
  seenVersion?: string | undefined;
  failed?: boolean | undefined;
}

export function defaultUpdateStateFilePath(): string {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  if (stateOverride) return path.join(path.resolve(stateOverride), "update-check.json");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "SVN Tree Workbench", "update-check.json");
}

/** The installer the last successful check found, as GitHub described it then. */
export async function readRecordedPortable(filePath = defaultUpdateStateFilePath()): Promise<PortableAsset | undefined> {
  try {
    return parseRecordedPortable((JSON.parse(await readFile(filePath, "utf8")) as UpdateState | null)?.portable);
  } catch {
    return undefined;
  }
}

export type ReleaseFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Opens the release page in the default browser; the URL is server-validated, never client text. */
export function openReleasePage(url: string): Promise<void> {
  if (process.platform !== "win32") return Promise.reject(new Error("Opening the release page is unavailable on this platform."));
  if (!url.startsWith(RELEASE_PAGE_PREFIX) || /["\s\u0000-\u001f]/u.test(url)) return Promise.reject(new Error("Release page address is invalid."));
  return new Promise((resolve, reject) => {
    const child = spawn(path.win32.join(windowsSystemRoot(process.env), "explorer.exe"), [url], {
      shell: false, windowsHide: false, stdio: "ignore", detached: true,
    });
    child.once("error", () => reject(new Error("Unable to open the release page.")));
    child.once("spawn", () => { child.unref(); resolve(); });
  });
}

/**
 * Checks GitHub for a newer SealSVN release. Only the desktop workbench asks
 * for checks; the CLI and MCP never do. A check sends no user data, and a
 * failure is recorded quietly instead of interrupting the user.
 */
export class UpdateChecker {
  private pending: Promise<UpdateStatus> | undefined;

  constructor(
    private readonly options: {
      currentVersion?: string;
      filePath?: string;
      fetch?: ReleaseFetch;
      now?: () => number;
      open?: (url: string) => Promise<void>;
    } = {},
  ) {}

  private get currentVersion(): string { return this.options.currentVersion ?? packageMetadata.version; }
  private get filePath(): string { return this.options.filePath ?? defaultUpdateStateFilePath(); }
  private now(): number { return (this.options.now ?? Date.now)(); }

  private async readState(): Promise<UpdateState> {
    try {
      const value = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) return {};
      const state = value as Record<string, unknown>;
      return {
        checkedAt: typeof state.checkedAt === "string" ? state.checkedAt : undefined,
        latestVersion: parseVersion(state.latestVersion) ? String(state.latestVersion) : undefined,
        releaseUrl: typeof state.releaseUrl === "string" && state.releaseUrl.startsWith(RELEASE_PAGE_PREFIX) ? state.releaseUrl : undefined,
        portable: parseRecordedPortable(state.portable),
        seenVersion: parseVersion(state.seenVersion) ? String(state.seenVersion) : undefined,
        failed: state.failed === true,
      };
    } catch {
      return {};
    }
  }

  private async writeState(state: UpdateState): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(temporary, this.filePath);
  }

  private present(state: UpdateState): UpdateStatus {
    const available = Boolean(state.latestVersion && isNewerVersion(state.latestVersion, this.currentVersion));
    return {
      currentVersion: this.currentVersion,
      latestVersion: state.latestVersion,
      releaseUrl: state.releaseUrl,
      available,
      unseen: available && state.seenVersion !== state.latestVersion,
      checkedAt: state.checkedAt,
      failed: state.failed === true,
    };
  }

  async status(): Promise<UpdateStatus> {
    return this.present(await this.readState());
  }

  /** `force` is the manual check; otherwise a recent result is reused. */
  check(force = false): Promise<UpdateStatus> {
    this.pending ??= this.runCheck(force).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async runCheck(force: boolean): Promise<UpdateStatus> {
    const state = await this.readState();
    const last = state.checkedAt ? Date.parse(state.checkedAt) : Number.NaN;
    if (!force && Number.isFinite(last) && this.now() - last < AUTOMATIC_CHECK_INTERVAL_MS) return this.present(state);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let release: { version: string; url: string } | undefined;
    let portable: PortableAsset | undefined;
    try {
      const response = await (this.options.fetch ?? (fetch as unknown as ReleaseFetch))(LATEST_RELEASE_API, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `SealSVN/${this.currentVersion}` },
        signal: controller.signal,
      });
      const body = response.ok ? await response.json() : undefined;
      release = parseLatestRelease(body);
      portable = release && parsePortableAsset(body);
    } catch {
      release = undefined;
    } finally {
      clearTimeout(timer);
    }
    const next: UpdateState = release
      ? { ...state, checkedAt: new Date(this.now()).toISOString(), latestVersion: release.version, releaseUrl: release.url, portable, failed: false }
      : { ...state, checkedAt: new Date(this.now()).toISOString(), failed: true };
    await this.writeState(next).catch(() => undefined);
    return this.present(next);
  }

  /** Opening About acknowledges the version it shows. */
  async markSeen(): Promise<UpdateStatus> {
    const state = await this.readState();
    if (state.latestVersion && state.seenVersion !== state.latestVersion) {
      state.seenVersion = state.latestVersion;
      await this.writeState(state).catch(() => undefined);
    }
    return this.present(state);
  }

  async openRelease(): Promise<void> {
    const { releaseUrl } = await this.readState();
    if (!releaseUrl) throw new Error("No release page is known yet.");
    await (this.options.open ?? openReleasePage)(releaseUrl);
  }
}
