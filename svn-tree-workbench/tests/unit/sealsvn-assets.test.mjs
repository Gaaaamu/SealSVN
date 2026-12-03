import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  ICO_SIZES,
  generateDesktopIcon,
  inspectIco,
  inspectPng,
} from "../../scripts/generate-desktop-icon.mjs";

const temporaryDirectories = [];
const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const appAssetsRoot = path.join(projectRoot, "brand", "sealsvn", "app");
const uiAssetsRoot = path.join(projectRoot, "brand", "sealsvn", "ui");

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function temporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-assets-"));
  temporaryDirectories.push(directory);
  return directory;
}

function decodedRgbaPixels(png, label) {
  if (png.readUInt8(25) !== 6 || png.readUInt8(24) !== 8) {
    throw new Error(`${label} must use 8-bit RGBA PNG pixels for the contrast contract.`);
  }
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const chunks = [];
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "IDAT") chunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const packed = inflateSync(Buffer.concat(chunks));
  const stride = width * 4;
  const pixels = Buffer.alloc(stride * height);
  let sourceOffset = 0;
  for (let row = 0; row < height; row += 1) {
    const filter = packed[sourceOffset++];
    const destinationOffset = row * stride;
    for (let column = 0; column < stride; column += 1) {
      const value = packed[sourceOffset++];
      const left = column >= 4 ? pixels[destinationOffset + column - 4] : 0;
      const up = row > 0 ? pixels[destinationOffset - stride + column] : 0;
      const upLeft = row > 0 && column >= 4 ? pixels[destinationOffset - stride + column - 4] : 0;
      const pa = Math.abs(up - upLeft);
      const pb = Math.abs(left - upLeft);
      const pc = Math.abs(left + up - (upLeft * 2));
      const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      const decoded = filter === 0 ? value
        : filter === 1 ? value + left
          : filter === 2 ? value + up
            : filter === 3 ? value + Math.floor((left + up) / 2)
              : filter === 4 ? value + predictor
                : (() => { throw new Error(`${label} uses unsupported PNG filter ${filter}.`); })();
      pixels[destinationOffset + column] = decoded & 0xff;
    }
  }
  return pixels;
}

function countDarkContrastPixels(pixels) {
  let count = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] >= 128 && pixels[index] < 100 && pixels[index + 1] < 120 && pixels[index + 2] < 140) count += 1;
  }
  return count;
}

function countBrightPixels(pixels) {
  let count = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] >= 200 && pixels[index] > 220 && pixels[index + 1] > 220 && pixels[index + 2] > 220) count += 1;
  }
  return count;
}

function countTransparentPixels(pixels) {
  let count = 0;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] === 0) count += 1;
  }
  return count;
}

describe("SealSVN brand assets", () => {
  it("ships the user-selected clean seal source mark and complete transparent PNG size set", async () => {
    const source = await readFile(path.join(projectRoot, "brand", "sealsvn", "source", "sealsvn-v4-app-icon-clean.png"));
    expect(inspectPng(source, "sealsvn-v4-app-icon-clean.png"))
      .toMatchObject({ width: 1254, height: 1254, supportsAlpha: true });
    expect(countTransparentPixels(decodedRgbaPixels(source, "sealsvn-v4-app-icon-clean.png"))).toBeGreaterThan(0);

    for (const size of ICO_SIZES) {
      const metadata = inspectPng(
        await readFile(path.join(appAssetsRoot, `icon-${size}.png`)),
        `icon-${size}.png`,
      );
      expect(metadata).toMatchObject({ width: size, height: size, supportsAlpha: true });
    }
    expect(inspectPng(await readFile(path.join(uiAssetsRoot, "seal-512.png")), "seal-512.png"))
      .toMatchObject({ width: 512, height: 512, supportsAlpha: true });
  });

  it("embeds each original PNG payload in the generated ICO", async () => {
    const outputDirectory = await temporaryDirectory();
    const outputPath = path.join(outputDirectory, "icon.ico");
    await expect(generateDesktopIcon({ outputPath })).resolves.toMatchObject({ sizes: ICO_SIZES });

    const entries = inspectIco(await readFile(outputPath));
    expect(entries.map((entry) => entry.size)).toEqual(ICO_SIZES);
    for (const entry of entries) {
      await expect(readFile(path.join(appAssetsRoot, `icon-${entry.size}.png`)))
        .resolves.toEqual(entry.bytes);
    }
  });

  it("keeps Windows icons legible against both light and dark shells", async () => {
    for (const filename of ["icon-16.png", "icon-64.png", "icon-256.png"]) {
      const pixels = decodedRgbaPixels(await readFile(path.join(appAssetsRoot, filename)), filename);
      expect(countTransparentPixels(pixels), `${filename} transparent background`).toBeGreaterThan(0);
      expect(countBrightPixels(pixels), `${filename} light seal body`).toBeGreaterThan(0);
      expect(countDarkContrastPixels(pixels), `${filename} seal outline`).toBeGreaterThan(0);
    }
  });

});
