import { app, BrowserWindow, dialog } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { extractWorkbenchUrl, isAllowedWorkbenchNavigation, resolveDesktopRuntimeRoot } from "./runtime.js";
import { assertDesktopPlatform } from "./platform.js";
import { readDesktopLocale } from "./locale-preferences.js";
import { hostMessage } from "../../server/src/host-messages.js";
import { DEFAULT_LOCALE, type Locale } from "../../server/src/locale.js";
import { PRODUCT_DISPLAY_NAME } from "../../server/src/product-metadata.js";
import { canUpdateInApp, registerInAppUpdate } from "./in-app-update.js";
import { IN_APP_UPDATE_ARGUMENT } from "./update-channels.js";

const STARTUP_TIMEOUT_MS = 15_000;
const MAX_STARTUP_DIAGNOSTIC_CHARS = 4_096;
const DESKTOP_TITLE_BAR_HEIGHT_PX = 34;
const DESKTOP_CHROME_BACKGROUND = "#1e1e1e";
const DESKTOP_CHROME_SYMBOL_COLOR = "#dedede";
const isSmokeTest = process.argv.includes("--desktop-smoke");
const isE2eTest = process.argv.includes("--desktop-e2e");

// Programs opened from SealSVN inherit its working directory and may outlive
// it. Inside the program directory they would block the next update.
try { process.chdir(app.getPath("home")); } catch { /* keep the current one */ }

let mainWindow: BrowserWindow | undefined;
let serviceProcess: ChildProcess | undefined;
let appIsQuitting = false;
let serviceReadyAtMs: number | undefined;
let windowCreatedAtMs: number | undefined;
let desktopLocale: Locale = DEFAULT_LOCALE;
let inAppUpdate: ReturnType<typeof registerInAppUpdate> | undefined;

function startupMilestones(firstReadyAtMs: number): Record<string, number> {
  const round = (value: number) => Number(value.toFixed(3));
  return {
    serviceReady: round(serviceReadyAtMs ?? firstReadyAtMs),
    windowCreated: round(windowCreatedAtMs ?? firstReadyAtMs),
    firstReady: round(firstReadyAtMs),
  };
}

function runtimeRoot(): string {
  return resolveDesktopRuntimeRoot({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    mainModulePath: fileURLToPath(import.meta.url),
  });
}

function desktopIconPath(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, "icon.ico");
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "resources", "icon.ico");
}

function stopService(): void {
  const child = serviceProcess;
  serviceProcess = undefined;
  // Closing this adapter's input releases only its runtime lease.
  if (child && !child.killed) child.stdin?.end();
}

async function startWorkbenchService(): Promise<string> {
  stopService();
  const root = runtimeRoot();
  const serverEntry = path.join(root, "server", "dist", "standalone.mjs");
  await access(serverEntry);

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const desktopE2eScope = isE2eTest ? process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_SCOPE : undefined;
    const child = spawn(
      process.execPath,
      desktopE2eScope
        ? [serverEntry, "--standalone", desktopE2eScope, "--parent-stdio"]
        : [serverEntry, "--checkout-base", app.getPath("home"), "--parent-stdio"],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    serviceProcess = child;
    let settled = false;
    let diagnostic = "";
    const finish = (error?: Error, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        if (serviceProcess === child) serviceProcess = undefined;
        if (!child.killed) child.kill();
        rejectPromise(error);
      } else if (url) {
        resolvePromise(url);
      }
    };
    const timeout = setTimeout(() => finish(new Error(hostMessage(desktopLocale, "native.service.startupTimeout"))), STARTUP_TIMEOUT_MS);
    child.once("error", (error) => finish(new Error(hostMessage(desktopLocale, "native.service.startupFailed", { message: error.message }))));
    child.once("exit", (code, signal) => {
      if (!settled) {
        finish(new Error(hostMessage(desktopLocale, "native.service.stoppedBeforeStartup", {
          code: code ?? "unknown",
          signal: signal ?? "none",
          diagnostic: diagnostic ? ` ${diagnostic}` : "",
        })));
      } else if (!appIsQuitting && serviceProcess === child) {
        serviceProcess = undefined;
        dialog.showErrorBox(PRODUCT_DISPLAY_NAME, hostMessage(desktopLocale, "native.service.stoppedUnexpectedly"));
        mainWindow?.close();
      }
    });
    if (child.stderr) {
      child.stderr.on("data", (chunk: Buffer | string) => {
        if (diagnostic.length >= MAX_STARTUP_DIAGNOSTIC_CHARS) return;
        diagnostic += Buffer.from(chunk).toString("utf8").slice(0, MAX_STARTUP_DIAGNOSTIC_CHARS - diagnostic.length);
      });
    }
    if (!child.stdout) {
      finish(new Error(hostMessage(desktopLocale, "native.service.startupOutputUnavailable")));
      return;
    }
    const output = createInterface({ input: child.stdout });
    output.on("line", (line) => {
      const url = extractWorkbenchUrl(line);
      if (url) finish(undefined, url);
    });
  });
}

async function createMainWindow(showWindow: boolean): Promise<BrowserWindow> {
  const workbenchUrl = await startWorkbenchService();
  serviceReadyAtMs = performance.now();
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: DESKTOP_CHROME_BACKGROUND,
    icon: desktopIconPath(),
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: DESKTOP_CHROME_BACKGROUND,
      symbolColor: DESKTOP_CHROME_SYMBOL_COLOR,
      height: DESKTOP_TITLE_BAR_HEIGHT_PX,
    },
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      ...(inAppUpdate ? { additionalArguments: [IN_APP_UPDATE_ARGUMENT] } : {}),
    },
  });
  windowCreatedAtMs = performance.now();
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-prevent-unload", (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: "warning", title: PRODUCT_DISPLAY_NAME,
      message: hostMessage(desktopLocale, "native.unsaved.message"),
      buttons: [hostMessage(desktopLocale, "native.unsaved.stay"), hostMessage(desktopLocale, "native.unsaved.leave")],
      defaultId: 0, cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
    else {
      appIsQuitting = false;
      inAppUpdate?.cancelPendingInstall();
    }
  });
  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isAllowedWorkbenchNavigation(targetUrl, workbenchUrl)) event.preventDefault();
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  try {
    await window.loadURL(workbenchUrl);
    if (showWindow) window.show();
    return window;
  } catch (error) {
    window.destroy();
    stopService();
    throw error;
  }
}

function focusMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

async function launch(showWindow: boolean): Promise<void> {
  assertDesktopPlatform();
  if (mainWindow) {
    focusMainWindow();
    return;
  }
  mainWindow = await createMainWindow(showWindow);
}

async function captureDesktopE2eWindow(
  window: BrowserWindow,
  capturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_SCREENSHOT,
): Promise<void> {
  if (!capturePath) return;
  window.show();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 750));
  const image = await window.webContents.capturePage();
  if (image.isEmpty()) throw new Error("Desktop E2E could not capture the SealSVN window.");
  await mkdir(path.dirname(capturePath), { recursive: true });
  await writeFile(capturePath, image.toPNG());
}

async function runDesktopE2e(): Promise<void> {
  await launch(false);
  const window = mainWindow;
  if (!window) throw new Error("Desktop E2E did not create a BrowserWindow.");
  const changesBeforeCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_BEFORE_SCREENSHOT;
  const changesConfirmCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_CONFIRM_SCREENSHOT;
  const changesPreparedCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT;
  const oversizedCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_OVERSIZED_SCREENSHOT;
  const changesCaptureRequested = Boolean(changesBeforeCapturePath || changesConfirmCapturePath || changesPreparedCapturePath);
  try {
    const result = await window.webContents.executeJavaScript(`
      (async () => {
        const deadline = Date.now() + 15000;
        const waitFor = async (predicate, description) => {
          while (Date.now() < deadline) {
            if (predicate()) return;
            await new Promise((resolve) => window.setTimeout(resolve, 50));
          }
          throw new Error(description);
        };
        await waitFor(
          () => Array.from(document.querySelectorAll("button")).some((button) => ["Refresh", "刷新"].includes(button.getAttribute("title") ?? "")),
          "Desktop workbench UI did not become ready.",
        );
        const refresh = Array.from(document.querySelectorAll("button"))
          .find((button) => ["Refresh", "刷新"].includes(button.getAttribute("title") ?? ""));
        if (!(refresh instanceof HTMLButtonElement)) throw new Error("Desktop refresh control was unavailable.");
        refresh.click();
        await waitFor(
          () => document.body.textContent?.includes("ordinary-000.txt") === true,
          "Desktop refresh did not render the isolated working-copy change.",
        );
        if (document.title !== "SealSVN") {
          throw new Error("Desktop window title did not settle to the product name: " + document.title);
        }
        const menubar = document.querySelector(".app-menubar");
        const header = document.querySelector(".app-header");
        const toolbar = document.querySelector(".app-toolbar");
        const overlay = navigator.windowControlsOverlay;
        if (!(menubar instanceof HTMLElement) || !(header instanceof HTMLElement) || !(toolbar instanceof HTMLElement)) {
          throw new Error("Desktop application chrome was unavailable.");
        }
        if (!overlay?.visible) throw new Error("Desktop window controls overlay was not visible.");
        const titlebarArea = overlay.getTitlebarAreaRect();
        const menubarRect = menubar.getBoundingClientRect();
        const toolbarRect = toolbar.getBoundingClientRect();
        if (Math.abs(titlebarArea.y - menubarRect.y) > 1 || Math.abs(titlebarArea.height - menubarRect.height) > 1) {
          throw new Error("Desktop window controls are not aligned to the application menu row.");
        }
        const toolbarStyle = getComputedStyle(toolbar);
        if (Math.abs(toolbarRect.top - (titlebarArea.y + titlebarArea.height)) > 1
          || toolbarStyle.borderTopWidth !== "1px"
          || toolbarStyle.borderTopStyle !== "solid") {
          throw new Error("Desktop chrome separator is not continuous below the window controls overlay.");
        }
        const appRegion = getComputedStyle(menubar).getPropertyValue("-webkit-app-region").trim();
        if (appRegion !== "drag") throw new Error("Desktop application menu row is not draggable.");
        const headerBackground = getComputedStyle(header).backgroundColor;
        if (headerBackground !== "rgb(30, 30, 30)") {
          throw new Error("Desktop application chrome does not use the shared background surface: " + headerBackground);
        }
        if (${changesCaptureRequested ? "true" : "false"}) {
          return {
            title: document.title,
            refreshRendered: true,
            changesCaptureReady: true,
            headerBackground,
            appRegion,
          };
        }
        const helpMenu = Array.from(menubar.querySelectorAll("button"))
          .find((button) => ["Help", "帮助"].includes(button.textContent?.trim() ?? ""));
        if (!(helpMenu instanceof HTMLButtonElement)) throw new Error("Desktop Help menu was unavailable.");
        helpMenu.click();
        await waitFor(
          () => Array.from(document.querySelectorAll('[role="menuitem"]'))
            .some((item) => /^(About|关于) SealSVN$/u.test(item.textContent?.trim() ?? "")),
          "Desktop About menu item did not open.",
        );
        const aboutMenuItem = Array.from(document.querySelectorAll('[role="menuitem"]'))
          .find((item) => /^(About|关于) SealSVN$/u.test(item.textContent?.trim() ?? ""));
        if (!(aboutMenuItem instanceof HTMLButtonElement)) throw new Error("Desktop About menu item was unavailable.");
        aboutMenuItem.click();
        await waitFor(() => document.querySelector(".about-page") instanceof HTMLElement, "Desktop SVN environment page did not open.");
        const aboutPage = document.querySelector(".about-page");
        const aboutSeal = document.querySelector(".about-page__brand-mark");
        const environmentStatus = document.querySelector(".about-page .svn-environment--ready");
        if (!(aboutPage instanceof HTMLElement) || !(aboutSeal instanceof HTMLImageElement)) {
          throw new Error("Desktop SVN environment page was incomplete.");
        }
        if (!aboutSeal.complete || aboutSeal.naturalWidth < 1) throw new Error("Desktop SVN environment seal did not load.");
        if (!(environmentStatus instanceof HTMLElement)
          || !aboutPage.textContent?.includes("svn.exe")
          || aboutPage.textContent.includes("svn-tree-workbench")
          || aboutPage.textContent.includes("常用入口")
          || aboutPage.textContent.includes("Main areas")) {
          throw new Error("Desktop SVN environment status was missing or retained obsolete guide content.");
        }
        const aboutRect = aboutPage.getBoundingClientRect();
        if (aboutRect.left < 0 || aboutRect.top < 0 || aboutRect.right > innerWidth || aboutRect.bottom > innerHeight) {
          throw new Error("Desktop SVN environment page exceeded the viewport.");
        }
        const closeAbout = aboutPage.querySelector(".about-page__close");
        if (!(closeAbout instanceof HTMLButtonElement)) throw new Error("Desktop About close control was unavailable.");
        closeAbout.click();
        await waitFor(() => !document.querySelector(".about-page"), "Desktop About page did not close.");
        const update = Array.from(document.querySelectorAll("button"))
          .find((button) => ["Update", "更新"].includes(button.getAttribute("title") ?? ""));
        if (!(update instanceof HTMLButtonElement)) throw new Error("Desktop Update control was unavailable.");
        update.click();
        await waitFor(
          () => Array.from(document.querySelectorAll("h2"))
            .some((heading) => /^(Update completed|更新已完成)$/u.test(heading.textContent?.trim() ?? "")),
          "Desktop Update did not complete.",
        );
        const updateGrid = document.querySelector('[data-testid="operation-result-grid"]');
        if (!(updateGrid instanceof HTMLElement)) throw new Error("Desktop Update result grid was unavailable.");
        await waitFor(
          () => Number(updateGrid.getAttribute("aria-rowcount")) >= 40,
          "Desktop Update did not stream the dense result fixture.",
        );
        const updateRowCount = Number(updateGrid.getAttribute("aria-rowcount"));
        const latestRenderedRow = Array.from(updateGrid.querySelectorAll('[role="row"][aria-rowindex]'))
          .find((row) => Number(row.getAttribute("aria-rowindex")) === updateRowCount);
        const latestViewportDelta = updateGrid.scrollHeight - updateGrid.scrollTop - updateGrid.clientHeight;
        if (!(latestRenderedRow instanceof HTMLElement) || latestViewportDelta > 1) {
          throw new Error("Desktop Update result did not remain pinned to the latest row: rows=" + updateRowCount + ", delta=" + latestViewportDelta + ".");
        }
        return {
          title: document.title,
          refreshRendered: true,
          updateLatestViewport: {
            rowCount: updateRowCount,
            bottomDelta: latestViewportDelta,
            latestRow: latestRenderedRow.textContent?.trim() ?? "",
          },
          windowControlsOverlay: {
            visible: overlay.visible,
            x: titlebarArea.x,
            y: titlebarArea.y,
            width: titlebarArea.width,
            height: titlebarArea.height,
            menubarHeight: menubarRect.height,
          },
          chromeSeparator: {
            y: toolbarRect.top,
            width: toolbarRect.width,
            borderTopWidth: toolbarStyle.borderTopWidth,
            borderTopColor: toolbarStyle.borderTopColor,
          },
          headerBackground,
          appRegion,
          aboutPage: {
            x: aboutRect.x,
            y: aboutRect.y,
            width: aboutRect.width,
            height: aboutRect.height,
            sealNaturalWidth: aboutSeal.naturalWidth,
          },
        };
      })()
    `, true);
    await captureDesktopE2eWindow(window);
    const adjacentCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_ADJACENT_SCREENSHOT;
    if (adjacentCapturePath) {
      await window.webContents.executeJavaScript(`
        (() => {
          const progress = document.querySelector(".operation-progress");
          const close = progress && Array.from(progress.querySelectorAll("button"))
            .find((button) => ["Close", "关闭"].includes(button.textContent?.trim() ?? ""));
          if (!(close instanceof HTMLButtonElement)) throw new Error("Desktop Update result close control was unavailable.");
          close.click();
        })()
      `, true);
      await captureDesktopE2eWindow(window, adjacentCapturePath);
    }
    if (oversizedCapturePath) {
      const oversizedWarningText = await window.webContents.executeJavaScript(`
        (async () => {
          const deadline = Date.now() + 30000;
          const waitFor = async (predicate, description) => {
            while (Date.now() < deadline) {
              if (predicate()) return;
              await new Promise((resolve) => window.setTimeout(resolve, 50));
            }
            throw new Error(description);
          };
          await waitFor(() => {
            const progress = document.querySelector(".operation-progress");
            const close = progress && Array.from(progress.querySelectorAll("button"))
              .find((button) => ["Close", "关闭"].includes(button.textContent?.trim() ?? ""));
            if (!(close instanceof HTMLButtonElement) || close.disabled) return false;
            close.click();
            return true;
          }, "Desktop Update result did not become dismissible before oversized capture.");
          await waitFor(() => !document.querySelector('[role="dialog"]'), "Desktop Update result did not close before oversized capture.");
          const scopeSubtitle = document.querySelector(".working-copy-switcher__copy small");
          if (scopeSubtitle instanceof HTMLElement) scopeSubtitle.textContent = "C:\\QA\\SealSVN\\working-copy";
          const unversionedFilter = Array.from(document.querySelectorAll(".status-summary__item"))
            .find((button) => (button.getAttribute("aria-label") ?? "").startsWith("未版本控制，"));
          if (!(unversionedFilter instanceof HTMLButtonElement)) throw new Error("Desktop Unversioned filter was unavailable.");
          if (unversionedFilter.getAttribute("aria-pressed") !== "true") unversionedFilter.click();
          await waitFor(() => document.querySelector(".changes-expansion-warning")?.textContent?.includes("oversized-generated") === true,
            "Oversized directory warning did not identify the skipped path.");
          return document.querySelector(".changes-expansion-warning")?.textContent ?? "";
        })()
      `, true);
      process.stdout.write(`desktop E2E oversized warning: ${oversizedWarningText}\n`);
      await captureDesktopE2eWindow(window, oversizedCapturePath);
    }
    const gearCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_GEAR_SCREENSHOT;
    if (gearCapturePath) {
      for (const area of ["rest", "staged"]) {
        await window.webContents.executeJavaScript(`
          (async () => {
            const progress = document.querySelector(".operation-progress");
            const close = progress && Array.from(progress.querySelectorAll("button")).find((button) => ["Close", "关闭"].includes(button.textContent?.trim() ?? ""));
            if (close) close.click();
            await new Promise((resolve) => setTimeout(resolve, 100));
            const trigger = document.querySelector('.changes-area--${area} .action-menu__trigger');
            if (!trigger) throw new Error("Missing staging gear");
            const before = trigger.getBoundingClientRect();
            trigger.click();
            await new Promise((resolve) => setTimeout(resolve, 150));
            const menu = document.querySelector('.action-menu__popover');
            if (!menu || menu.parentElement !== document.body) throw new Error("Desktop menu did not escape the clipping area");
            if (!menu.contains(document.activeElement)) throw new Error("Desktop menu did not focus its enabled action");
            const anchor = trigger.getBoundingClientRect();
            const bounds = menu.getBoundingClientRect();
            if (Math.abs(before.top - anchor.top) > 1) throw new Error("Desktop gear scrolled out of place");
            if (bounds.left < 0 || bounds.top < 0 || bounds.right > innerWidth || bounds.bottom > innerHeight) throw new Error("Desktop menu overflowed viewport");
            for (const item of menu.querySelectorAll('[role="menuitem"]')) {
              item.scrollIntoView({ block: "nearest" });
              const rect = item.getBoundingClientRect();
              if (!item.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) throw new Error("Desktop menu item clipped: " + item.textContent);
            }
            menu.scrollTop = 0;
          })()
        `);
        await captureDesktopE2eWindow(window, gearCapturePath.replace(/\.png$/iu, `-${area}.png`));
        await window.webContents.executeJavaScript(`document.querySelector('.action-menu__popover').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
      }
    }
    if (changesBeforeCapturePath || changesConfirmCapturePath || changesPreparedCapturePath) {
      await window.webContents.executeJavaScript(`
        (async () => {
          const deadline = Date.now() + 10000;
          const waitFor = async (predicate, description) => {
            while (Date.now() < deadline) {
              if (predicate()) return;
              await new Promise((resolve) => window.setTimeout(resolve, 50));
            }
            throw new Error(description);
          };
          const progress = document.querySelector(".operation-progress");
          const close = progress && Array.from(progress.querySelectorAll("button"))
            .find((button) => ["Close", "关闭"].includes(button.textContent?.trim() ?? ""));
          if (close instanceof HTMLButtonElement) close.click();
          await waitFor(() => !document.querySelector('[role="dialog"]'), "Desktop Update result did not close before Changes capture.");
          await waitFor(() => document.querySelectorAll(".tree-panel").length === 1, "Desktop single Changes panel was unavailable.");
          const scopeSubtitle = document.querySelector(".working-copy-switcher__copy small");
          if (scopeSubtitle instanceof HTMLElement) scopeSubtitle.textContent = "C:\\QA\\SealSVN\\working-copy";
          const unversionedFilter = Array.from(document.querySelectorAll(".status-summary__item"))
            .find((button) => (button.getAttribute("aria-label") ?? "").startsWith("未版本控制，"));
          if (!(unversionedFilter instanceof HTMLButtonElement)) throw new Error("Desktop Unversioned filter was unavailable.");
          if (unversionedFilter.getAttribute("aria-pressed") !== "true") unversionedFilter.click();
          await waitFor(() => document.body.textContent?.includes("audio-docs") === true
            && document.body.textContent?.includes("README.md") === true
            && document.body.textContent?.includes("mix.md") === true, "Desktop unversioned directory descendants did not render.");
          const workingPanel = document.querySelectorAll(".tree-panel")[0];
          if (!(workingPanel instanceof HTMLElement)) throw new Error("Desktop Working Copy Changes panel was unavailable.");
          const checkPath = async (name) => {
            const checkbox = Array.from(workingPanel.querySelectorAll("input.tree-checkbox"))
              .find((input) => (input.getAttribute("aria-label") ?? "").endsWith(name));
            if (!(checkbox instanceof HTMLInputElement)) throw new Error("Desktop change checkbox was unavailable: " + name);
            if (!checkbox.checked) {
              checkbox.click();
              await new Promise((resolve) => window.setTimeout(resolve, 100));
            }
          };
          await checkPath("ordinary-000.txt");
          await checkPath("audio-docs");
          if (${Boolean(process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT)}) {
            await checkPath("added-child.txt");
          }
          // Staging model: the checked rows are the area selection; the
          // explicit move button stages them into the commit area.
          const stageButton = Array.from(workingPanel.querySelectorAll("button"))
            .find((button) => button.textContent?.trim() === ${JSON.stringify(process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT ? "加入本次提交（6）" : "加入本次提交（5）")});
          if (!(stageButton instanceof HTMLButtonElement)) throw new Error("Desktop Move to this commit action was unavailable.");
          stageButton.click();
          await waitFor(() => {
            // In the staging model the composer counts the staged set; its
            // Add to SVN button covers the unversioned subset.
            const add = Array.from(document.querySelectorAll(".commit-composer button"))
              .find((button) => button.textContent?.trim() === "加入 SVN（4）");
            return add instanceof HTMLButtonElement && !add.disabled;
          }, "Desktop composer Add to SVN action did not enable.");
        })()
      `, true);
      if (changesBeforeCapturePath) await captureDesktopE2eWindow(window, changesBeforeCapturePath);
      const revertCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_REVERT_SCREENSHOT;
      if (revertCapturePath) {
        await window.webContents.executeJavaScript(`
          (async () => {
            const waitFor = async (test) => {
              for (let i = 0; i < 200; i++) {
                if (test()) return;
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              throw new Error("Desktop Revert did not reach its review state");
            };
            const row = Array.from(document.querySelectorAll('.changes-area--staged .tree-row__name')).find((item) => item.textContent.trim() === "ordinary-000.txt");
            if (!row) throw new Error("Desktop Revert target not found");
            row.click();
            await new Promise((resolve) => setTimeout(resolve, 50));
            document.querySelector('.changes-area--staged button[aria-label="SVN 操作"]').click();
            await waitFor(() => document.querySelector('[role="menuitem"]'));
            Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) => item.textContent.trim() === "还原所选变更…").click();
            await waitFor(() => document.querySelector('.revert-dialog .revert-row'));
            const dialog = document.querySelector('.revert-dialog');
            if (dialog.querySelector('.local-approval-notice, .revert-group__hint, .revert-dialog__recovery, .revert-dialog__technical')) throw new Error("Desktop Revert still shows routine explanations");
            if (dialog.getBoundingClientRect().height > 240) throw new Error("Desktop single-file Revert is too tall");
            if (dialog.querySelector('h2').textContent !== "还原 1 项变更？") throw new Error("Desktop Revert copy is stale");
          })()
        `, true);
        await captureDesktopE2eWindow(window, revertCapturePath);
        await window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.revert-dialog button')).find((button) => button.textContent.trim() === "取消").click();`, true);
      }
      const densityCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_DENSITY_SCREENSHOT;
      if (densityCapturePath) {
        window.maximize();
        await new Promise((resolve) => setTimeout(resolve, 200));
        await window.webContents.executeJavaScript(`
          (() => {
            const panel = document.querySelector(".changes-task-panel");
            if (Math.abs(panel.getBoundingClientRect().bottom - panel.parentElement.getBoundingClientRect().bottom) > 1) throw new Error("Desktop Changes panel does not fill the maximized window");
            if (panel.querySelector(".virtual-tree").getBoundingClientRect().top - panel.getBoundingClientRect().top > 81) throw new Error("Desktop Changes header still occupies three rows");
            for (const area of panel.querySelectorAll(".changes-area")) {
              const title = area.querySelector(".changes-area__heading").getBoundingClientRect();
              const actions = area.querySelector(".changes-area__actions").getBoundingClientRect();
              if (actions.left - title.right > 12) throw new Error("Desktop staging action drifted to the right edge");
            }
            const input = panel.querySelector("textarea");
            const action = panel.querySelector("[data-commit-review]").getBoundingClientRect();
            const box = input.getBoundingClientRect();
            if (Math.abs(action.left - box.left) > 1 || action.top < box.bottom || action.top - box.bottom > 12) throw new Error("Desktop review action is detached from the message");
            input.focus();
            if (getComputedStyle(input).boxShadow !== "none") throw new Error("Desktop message input has redundant focus rings");
          })()
        `, true);
        await captureDesktopE2eWindow(window, densityCapturePath);
        window.unmaximize();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const taskRecoveryCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_TASK_RECOVERY_SCREENSHOT;
      if (taskRecoveryCapturePath) {
        await window.webContents.executeJavaScript(`
          (async () => {
            const waitFor = async (predicate) => {
              const deadline = Date.now() + 10000;
              while (Date.now() < deadline) {
                if (predicate()) return;
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              throw new Error("Desktop task recovery did not reach the expected state");
            };
            const action = (text, root = document) => Array.from(root.querySelectorAll("button")).find((button) => button.textContent.trim() === text);
            let input = document.querySelector(".commit-composer textarea");
            input.value = "桌面复核草稿";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            await new Promise((resolve) => setTimeout(resolve, 50));
            const original = window.fetch;
            window.fetch = (url, init) => {
              if (String(url).endsWith("/api/add/preview")) {
                window.fetch = original;
                return Promise.reject(new Error("Temporary Add precheck failure"));
              }
              return original(url, init);
            };
            action("加入 SVN（4）").click();
            await waitFor(() => document.querySelector(".commit-review [role=alert]"));
            if (document.querySelector("#commit-review-title").textContent !== "确认加入 SVN") throw new Error("Desktop Add task lost its intent after failure");
            action("重新检查").click();
            await waitFor(() => document.querySelector(".modal__path-list"));
            const dialog = document.querySelector('[role=dialog]');
            if (dialog.querySelector("h2").textContent !== "确认加入 SVN" || !action("加入 SVN", dialog) || dialog.querySelector("textarea")) throw new Error("Desktop Add retry turned into a commit");
            action("取消", dialog).click();
            await waitFor(() => !document.querySelector('[role=dialog]'));
            if (document.querySelector(".commit-review")) throw new Error("Desktop task cancellation failed");
            action("添加并提交 5 项").click();
            await waitFor(() => document.querySelector(".commit-review") && action("添加并提交 5 项", document.querySelector(".commit-review")));
            input = document.querySelector(".commit-review textarea");
            const rect = input.getBoundingClientRect();
            input.focus();
            input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
            input.value += "，修改说明";
            input.setSelectionRange(input.value.length, input.value.length);
            const caret = input.selectionStart;
            input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true, data: "，修改说明" }));
            await waitFor(() => document.querySelector(".commit-review__dismissed"));
            const next = input.getBoundingClientRect();
            if (document.querySelector(".commit-review textarea") !== input || document.activeElement !== input || input.selectionStart !== caret || Math.abs(next.top - rect.top) > 1 || Math.abs(next.height - rect.height) > 1) throw new Error("Desktop edit disturbed input or layout");
            if (action("添加并提交 5 项", document.querySelector(".commit-review"))) throw new Error("Desktop expired approval remained executable");
            input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "，修改说明" }));
          })()
        `, true);
        await captureDesktopE2eWindow(window, taskRecoveryCapturePath);
        const commitReviewCapturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_COMMIT_REVIEW_SCREENSHOT;
        if (commitReviewCapturePath) {
          await window.webContents.executeJavaScript(`
            (async () => {
              const review = document.querySelector(".commit-review");
              Array.from(review.querySelectorAll("button")).find((button) => button.textContent.trim() === "重新检查").click();
              const deadline = Date.now() + 10000;
              while (Date.now() < deadline) {
                const execute = Array.from(review.querySelectorAll("button")).find((button) => button.textContent.trim() === "添加并提交 5 项");
                if (execute && !execute.disabled) {
                  const box = review.getBoundingClientRect();
                  if (box.width > 620 || box.height > 500 || box.bottom > innerHeight || review.scrollHeight > review.clientHeight + 1) throw new Error("Desktop commit review is not compact or clips its actions");
                  return;
                }
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              throw new Error("Desktop commit recheck did not finish");
            })()
          `, true);
          await captureDesktopE2eWindow(window, commitReviewCapturePath);
        }
        await window.webContents.executeJavaScript(`
          Array.from(document.querySelectorAll(".commit-review button")).find((button) => button.textContent.trim() === "取消").click();
        `, true);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await window.webContents.executeJavaScript(`
        (async () => {
          const deadline = Date.now() + 10000;
          const waitFor = async (predicate, description) => {
            while (Date.now() < deadline) {
              if (predicate()) return;
              await new Promise((resolve) => window.setTimeout(resolve, 50));
            }
            throw new Error(description);
          };
          const add = Array.from(document.querySelectorAll(".commit-composer button"))
            .find((button) => button.textContent?.trim() === "加入 SVN（4）");
          if (!(add instanceof HTMLButtonElement)) throw new Error("Desktop composer Add to SVN action was unavailable.");
          add.click();
          await waitFor(() => document.querySelector('.modal__path-list') instanceof HTMLElement, "Desktop Add to SVN preview did not finish.");
          const dialog = document.querySelector('[role="dialog"]');
          const paths = dialog instanceof HTMLElement
            ? Array.from(dialog.querySelectorAll(".modal__path-list li")).map((item) => item.textContent?.trim() ?? "")
            : [];
          const expectedPaths = ["audio-docs", "audio-docs/guides", "audio-docs/README.md", "audio-docs/guides/mix.md"];
          if (JSON.stringify(paths) !== JSON.stringify(expectedPaths)) {
            throw new Error("Desktop Add confirmation did not list the exact unversioned directory paths: " + JSON.stringify(paths));
          }
        })()
      `, true);
      if (changesConfirmCapturePath) await captureDesktopE2eWindow(window, changesConfirmCapturePath);
      await window.webContents.executeJavaScript(`
        (async () => {
          const deadline = Date.now() + 10000;
          const waitFor = async (predicate, description) => {
            while (Date.now() < deadline) {
              if (predicate()) return;
              await new Promise((resolve) => window.setTimeout(resolve, 50));
            }
            throw new Error(description);
          };
          const dialog = document.querySelector('[role="dialog"]');
          const cancel = dialog && Array.from(dialog.querySelectorAll("button"))
            .find((button) => button.textContent?.trim() === "取消");
          if (!(cancel instanceof HTMLButtonElement)) throw new Error("Desktop Add confirmation cancel action was unavailable.");
          cancel.click();
          await waitFor(() => !document.querySelector('[role="dialog"]'), "Desktop Add confirmation did not close.");
          // Staging model: cancelling the Add preview keeps the staged set —
          // one Changes panel with two areas, membership unchanged.
          const panels = Array.from(document.querySelectorAll(".tree-panel"));
          if (panels.length !== 1 || !(panels[0] instanceof HTMLElement)) {
            throw new Error("Desktop single Changes panel was unavailable after the Add preview cancel.");
          }
          const workingPanel = panels[0];
          const flatButton = Array.from(workingPanel.querySelectorAll("button"))
            .find((button) => button.textContent?.trim() === "平铺视图");
          if (!(flatButton instanceof HTMLButtonElement)) {
            throw new Error("Desktop Flat View control was unavailable.");
          }
          if (flatButton.getAttribute("aria-pressed") !== "true") flatButton.click();
          await waitFor(() => flatButton.getAttribute("aria-pressed") === "true", "Desktop Flat View control did not engage.");
          const workingText = workingPanel.textContent ?? "";
          const composer = document.querySelector(".commit-composer");
          const composerText = composer instanceof HTMLElement ? composer.textContent ?? "" : "";
          const expectedIncluded = ${JSON.stringify(process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT ? "6" : "5")};
          const includedCount = document.querySelector(".changes-area--staged .count-badge")?.textContent?.trim();
          if (!workingText.includes("ordinary-000.txt")
            || !workingText.includes("audio-docs/guides/mix.md")
            || (${Boolean(process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_CHANGES_PREPARED_SCREENSHOT)}
              && !workingText.includes("new-source/added-child.txt"))
            || includedCount !== expectedIncluded
            || !composerText.includes("加入 SVN（4）")) {
            throw new Error("Desktop staged commit inclusion did not survive the Add preview cancel.");
          }
          const workingTree = workingPanel.querySelector(".virtual-tree");
          if (workingTree instanceof HTMLElement) {
            workingTree.scrollTop = workingTree.scrollHeight;
            workingTree.dispatchEvent(new Event("scroll"));
            await new Promise((resolve) => window.setTimeout(resolve, 100));
          }
        })()
      `, true);
      if (changesPreparedCapturePath) await captureDesktopE2eWindow(window, changesPreparedCapturePath);
    }
    await checkDesktopUnsyncedMessageProtection(window);
    process.stdout.write(`SVN Tree Workbench desktop E2E passed: ${JSON.stringify({
      ...result,
      startupMilestonesMs: startupMilestones(performance.now()),
    })}\n`);
  } catch (error) {
    const failureScreenshot = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_FAILURE_SCREENSHOT;
    if (failureScreenshot) {
      await mkdir(path.dirname(failureScreenshot), { recursive: true });
      await writeFile(failureScreenshot, (await window.webContents.capturePage()).toPNG());
    }
    throw error;
  } finally {
    window.destroy();
    stopService();
  }
}

async function checkDesktopUnsyncedMessageProtection(window: BrowserWindow): Promise<void> {
  await window.webContents.executeJavaScript(`
    (async () => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = (input, init) => String(input).endsWith("/api/commit-list/message")
        ? Promise.reject(new Error("Injected draft save failure")) : originalFetch(input, init);
      const deadline = Date.now() + 5000;
      const action = (label) => Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.trim() === label);
      const resultClose = Array.from(document.querySelectorAll('[role="dialog"] button')).find((button) => button.textContent?.trim() === "关闭");
      resultClose?.click();
      while (document.querySelector('[role="dialog"]') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      if (document.querySelector('[role="dialog"]')) throw new Error("Result window still covers the commit input");
      action("本地变更")?.click();
      while (!document.querySelector(".commit-composer textarea") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const input = document.querySelector(".commit-composer textarea");
      if (!input) throw new Error("Commit message input was unavailable for close protection");
      input.value = "桌面关闭后应保留的说明";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      while (!document.querySelector(".commit-draft-status")?.textContent?.includes("Injected draft save failure") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      const status = document.querySelector(".commit-draft-status");
      if (!status?.textContent?.includes("Injected draft save failure")) throw new Error("Draft save failure did not remain visible");
    })()
  `, true);
  const capturePath = process.env.SVN_TREE_WORKBENCH_DESKTOP_E2E_DRAFT_SCREENSHOT;
  if (capturePath) await captureDesktopE2eWindow(window, capturePath);
  await window.webContents.executeJavaScript(`
    (async () => {
      Array.from(document.querySelectorAll("button")).find((button) => button.getAttribute("aria-label") === "修订日志")?.click();
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (document.querySelector(".commit-composer")) throw new Error("Close protection did not leave the Changes view");
    })()
  `, true);
  const originalDialog = dialog.showMessageBoxSync;
  let prompts = 0;
  dialog.showMessageBoxSync = () => { prompts += 1; return 0; };
  try {
    for (const quit of [false, true]) {
      const before = prompts;
      if (quit) app.quit(); else window.close();
      const deadline = Date.now() + 5000;
      while (prompts === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      if (prompts !== before + 1 || window.isDestroyed()) throw new Error("Desktop discarded an unsynced draft without respecting Keep Editing");
      await window.webContents.executeJavaScript(`(async () => {
        const token = sessionStorage.getItem("svn-tree-workbench:session-token");
        const response = await fetch("/api/session", { headers: { Authorization: "Bearer " + token } });
        if (!response.ok) throw new Error("Desktop stopped its service after cancelling close");
      })()`);
    }
  } finally { dialog.showMessageBoxSync = originalDialog; }
}

const obtainedSingleInstanceLock = isSmokeTest || isE2eTest || app.requestSingleInstanceLock();
if (!obtainedSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => focusMainWindow());
  app.on("before-quit", () => {
    appIsQuitting = true;
  });
  app.on("will-quit", () => {
    stopService();
    inAppUpdate?.launchPendingInstall();
  });
  app.on("window-all-closed", () => app.quit());
  app.on("activate", () => {
    if (!isSmokeTest && BrowserWindow.getAllWindows().length === 0) void launch(true);
  });
  void app.whenReady().then(async () => {
    desktopLocale = await readDesktopLocale();
    app.setAppUserModelId("com.local.svn-tree-workbench");
    if (!isSmokeTest && !isE2eTest && canUpdateInApp()) inAppUpdate = registerInAppUpdate(() => mainWindow);
    if (isSmokeTest) {
      await launch(false);
      const reportPath = process.env.SVN_TREE_WORKBENCH_DESKTOP_SMOKE_REPORT;
      if (reportPath) await writeFile(reportPath, JSON.stringify({ passed: true }));
      if (process.argv.includes("--desktop-smoke-hold")) await new Promise((resolveHold) => setTimeout(resolveHold, 2_000));
      mainWindow?.destroy();
      stopService();
      process.stdout.write("SVN Tree Workbench desktop smoke passed.\n");
      app.quit();
      return;
    }
    if (isE2eTest) {
      await runDesktopE2e();
      app.quit();
      return;
    }
    await launch(true);
  }).catch(async (error: unknown) => {
    const message = error instanceof Error ? error.message : hostMessage(desktopLocale, "native.service.desktopStartupFailed");
    const reportPath = isSmokeTest && process.env.SVN_TREE_WORKBENCH_DESKTOP_SMOKE_REPORT;
    if (reportPath) await writeFile(reportPath, JSON.stringify({ passed: false, message })).catch(() => undefined);
    if (isSmokeTest || isE2eTest) process.stderr.write(`SVN Tree Workbench desktop startup failed: ${message}\n`);
    else dialog.showErrorBox(PRODUCT_DISPLAY_NAME, message);
    app.exit(1);
  });
}
