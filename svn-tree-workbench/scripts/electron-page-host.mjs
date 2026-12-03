// Runs UI pages in the project's own Electron Chromium instead of a downloaded
// Playwright browser, so scripted UI checks need no extra download and never
// open anything in the user's own browser. Each page is an offscreen
// BrowserWindow with its own sessionStorage, like a fresh tab.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const HOST_SOURCE = [
  "const { app } = require('electron');",
  "app.on('window-all-closed', () => {});",
  // Electron shows no beforeunload dialog; letting the unload proceed matches
  // a browser user confirming \"Leave\". Callers that care about the
  // protection assert it by dispatching beforeunload themselves.
  "app.on('web-contents-created', (_, contents) => contents.on('will-prevent-unload', (event) => event.preventDefault()));",
  "",
].join("\n");

export async function launchElectronPageHost(directory) {
  const { _electron } = await import("playwright");
  const entry = path.join(directory, "electron-page-host.cjs");
  await writeFile(entry, HOST_SOURCE, "utf8");
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ args: [entry], env: environment });
  await app.evaluate(({ app: electronApp }) => electronApp.whenReady());
  return {
    context: app.context(),
    async newPage(viewport = { width: 1280, height: 800 }) {
      const [page] = await Promise.all([
        app.waitForEvent("window"),
        app.evaluate(({ BrowserWindow }, size) => {
          // Offscreen rendering keeps the page "visible" to Chromium, so
          // requestAnimationFrame keeps ticking like headless Chromium; a
          // plain hidden window pauses frames and distorts timings.
          const window = new BrowserWindow({
            show: false,
            useContentSize: true,
            ...size,
            webPreferences: { offscreen: true, contextIsolation: true, sandbox: true, backgroundThrottling: false },
          });
          window.webContents.setFrameRate(60);
          void window.loadURL("about:blank");
        }, viewport),
      ]);
      await page.setViewportSize(viewport);
      // The host already lets unloads proceed; answering the CDP dialog event
      // as well would fail because Electron never shows one.
      page.on("dialog", () => undefined);
      return page;
    },
    close: () => app.close(),
  };
}
