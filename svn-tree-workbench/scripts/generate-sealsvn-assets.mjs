import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");
const brandRoot = path.join(projectRoot, "brand", "sealsvn");

const appIconSizes = [16, 24, 32, 48, 64, 128, 256];

function pngDataUrl(bytes) {
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

async function renderPng(page, sourceDataUrl, targetPath, size) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<!doctype html><html><body style="margin:0;width:${size}px;height:${size}px;overflow:hidden"><img id="seal-mark" src="${sourceDataUrl}" width="${size}" height="${size}" style="display:block;width:${size}px;height:${size}px;object-fit:contain" alt="" /></body></html>`);
  await page.locator("#seal-mark").screenshot({ path: targetPath, omitBackground: true });
}

async function launchRasterBrowser() {
  process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
  const { chromium } = await import("playwright");
  try {
    return await chromium.launch({ headless: true });
  } catch (localBrowserError) {
    try {
      return await chromium.launch({ channel: "chrome", headless: true });
    } catch (chromeError) {
      throw new AggregateError(
        [localBrowserError, chromeError],
        "SealSVN asset generation requires the project-local Playwright Chromium or an installed Chrome browser.",
      );
    }
  }
}

export async function generateSealSvnAssets({
  root = projectRoot,
} = {}) {
  const resolvedBrandRoot = path.join(root, "brand", "sealsvn");
  const source = await readFile(path.join(resolvedBrandRoot, "source", "sealsvn-v4-app-icon-clean.png"));
  const sourceDataUrl = pngDataUrl(source);
  const appRoot = path.join(resolvedBrandRoot, "app");
  const uiRoot = path.join(resolvedBrandRoot, "ui");
  await Promise.all([appRoot, uiRoot].map((directory) => mkdir(directory, { recursive: true })));

  const browser = await launchRasterBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 512, height: 512 } });
    for (const size of appIconSizes) {
      await renderPng(
        page,
        sourceDataUrl,
        path.join(appRoot, `icon-${size}.png`),
        size,
      );
    }
    await renderPng(page, sourceDataUrl, path.join(uiRoot, "seal-512.png"), 512);
    await renderPng(page, sourceDataUrl, path.join(uiRoot, "seal-mark.png"), 64);
  } finally {
    await browser.close();
  }

  return {
    appIcons: appIconSizes.map((size) => path.join(appRoot, `icon-${size}.png`)),
    uiAssets: [path.join(uiRoot, "seal-512.png"), path.join(uiRoot, "seal-mark.png")],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await generateSealSvnAssets();
  process.stdout.write(`Generated ${result.appIcons.length + result.uiAssets.length} SealSVN assets.\n`);
}
