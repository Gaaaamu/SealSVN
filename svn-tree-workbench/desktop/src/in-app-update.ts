import { app, ipcMain, net, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { defaultUpdateStateFilePath, readRecordedPortable } from "../../server/src/update-check.js";
import {
  downloadPortable, findNewerPortable, matchesAsset, removeInstalledDownloads,
  UpdateDownloadError, type DownloadProgress, type FetchResponse, type UpdateFailure,
} from "./update-download.js";
import type { PortableAsset } from "../../server/src/release-feed.js";
import { UPDATE_CHANNELS } from "./update-channels.js";

/** The portable launcher's mode that waits for this process, installs, and restarts. */
const INSTALL_UPDATE_ARGUMENT = "--install-update";
/** Written by the portable launcher into every program directory it installs. */
const PORTABLE_MARKER = ".sealsvn-portable.json";

export type UpdateResult = { ok: true; version: string } | { ok: false; code: UpdateFailure };

function downloadsDirectory(): string {
  return path.join(path.dirname(defaultUpdateStateFilePath()), "updates");
}

/**
 * Only a packaged copy installed by the portable launcher can update in place;
 * a development build or an unpacked directory keeps the release-page link.
 */
export function canUpdateInApp(): boolean {
  return app.isPackaged && process.platform === "win32" && existsSync(path.join(path.dirname(process.execPath), PORTABLE_MARKER));
}

/**
 * Downloads the newest portable through Chromium's network stack (system
 * proxy and PAC apply), verifies it against GitHub's SHA-256, and on request
 * hands it to the launcher after this process exits.
 */
export function registerInAppUpdate(currentWindow: () => BrowserWindow | undefined): {
  /** The close was cancelled (for example to keep an unsaved draft). */
  cancelPendingInstall(): void;
  /** Called from `will-quit`: start the installer that waits for this process. */
  launchPendingInstall(): void;
} {
  let running: { promise: Promise<UpdateResult>; controller: AbortController } | undefined;
  let ready: { asset: PortableAsset; file: string } | undefined;
  let pendingInstall: string | undefined;
  const directory = downloadsDirectory();
  void removeInstalledDownloads(directory, app.getVersion());

  const trusted = (event: IpcMainInvokeEvent) => {
    const window = currentWindow();
    const frame = event.senderFrame;
    // The workbench's top frame only; that window cannot navigate off the loopback origin.
    return Boolean(window && !window.isDestroyed() && event.sender === window.webContents && frame && frame.parent === null);
  };
  const fetch = async (url: string, init: { headers: Record<string, string>; signal: AbortSignal }): Promise<FetchResponse> => {
    const response = await net.fetch(url, { headers: init.headers, signal: init.signal, redirect: "follow", cache: "no-store" });
    return {
      ok: response.ok, status: response.status, url: response.url, headers: response.headers,
      body: response.body as unknown as AsyncIterable<Uint8Array> | null,
      json: () => response.json(),
    };
  };
  const failure = (error: unknown): UpdateResult => ({ ok: false, code: error instanceof UpdateDownloadError ? error.code : "network" });

  const download = async (controller: AbortController): Promise<UpdateResult> => {
    let last = 0;
    const onProgress = (progress: DownloadProgress) => {
      const now = Date.now();
      if (now - last < 200 && progress.received < progress.total) return;
      last = now;
      currentWindow()?.webContents.send(UPDATE_CHANNELS.progress, progress);
    };
    try {
      const asset = await findNewerPortable(fetch, app.getVersion(), { signal: controller.signal, recorded: readRecordedPortable });
      const file = await downloadPortable({ fetch, asset, directory, currentVersion: app.getVersion(), signal: controller.signal, onProgress });
      ready = { asset, file };
      return { ok: true, version: asset.version };
    } catch (error) {
      return failure(error);
    }
  };

  ipcMain.handle(UPDATE_CHANNELS.download, (event) => {
    if (!trusted(event)) return { ok: false, code: "unavailable" } satisfies UpdateResult;
    if (!running) {
      const controller = new AbortController();
      running = { controller, promise: download(controller).finally(() => { running = undefined; }) };
    }
    return running.promise;
  });
  ipcMain.handle(UPDATE_CHANNELS.cancel, (event) => {
    if (trusted(event)) running?.controller.abort();
  });
  ipcMain.handle(UPDATE_CHANNELS.install, async (event): Promise<UpdateResult> => {
    if (!trusted(event) || !ready) return { ok: false, code: "unavailable" };
    // Checked again: the file sat on disk since the download finished.
    if (!(await matchesAsset(ready.file, ready.asset))) {
      ready = undefined;
      return { ok: false, code: "verify" };
    }
    pendingInstall = ready.file;
    setImmediate(() => app.quit());
    return { ok: true, version: ready.asset.version };
  });

  return {
    cancelPendingInstall() { pendingInstall = undefined; },
    launchPendingInstall() {
      const file = pendingInstall;
      pendingInstall = undefined;
      if (!file) return;
      const child = spawn(file, [INSTALL_UPDATE_ARGUMENT, String(process.pid)], {
        // Never the program directory: a working directory cannot be replaced.
        cwd: directory, detached: true, stdio: "ignore", shell: false, windowsHide: false,
      });
      child.once("error", () => undefined);
      child.unref();
    },
  };
}
