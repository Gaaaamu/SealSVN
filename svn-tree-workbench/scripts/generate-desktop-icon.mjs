import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appAssetsDirectory = resolve(pluginRoot, "brand", "sealsvn", "app");
const defaultOutputPath = resolve(pluginRoot, "desktop", "resources", "icon.ico");
export const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngChunks(buffer, sourcePath) {
  if (!buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new Error(`SealSVN icon is not a PNG file: ${sourcePath}`);
  }
  let offset = PNG_SIGNATURE.length;
  const chunks = [];
  while (offset < buffer.length) {
    if (offset + 12 > buffer.length) throw new Error(`SealSVN PNG is truncated: ${sourcePath}`);
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const nextOffset = offset + 12 + length;
    if (nextOffset > buffer.length) throw new Error(`SealSVN PNG is truncated: ${sourcePath}`);
    chunks.push({ type, data: buffer.subarray(offset + 8, offset + 8 + length) });
    offset = nextOffset;
    if (type === "IEND") break;
  }
  if (chunks.at(-1)?.type !== "IEND") throw new Error(`SealSVN PNG is missing IEND: ${sourcePath}`);
  return chunks;
}

export function inspectPng(buffer, sourcePath = "<buffer>") {
  const chunks = readPngChunks(buffer, sourcePath);
  const header = chunks[0];
  if (header?.type !== "IHDR" || header.data.length !== 13) {
    throw new Error(`SealSVN PNG has no valid IHDR: ${sourcePath}`);
  }
  const width = header.data.readUInt32BE(0);
  const height = header.data.readUInt32BE(4);
  const colorType = header.data[9];
  const supportsAlpha = colorType === 4 || colorType === 6 || chunks.some((chunk) => chunk.type === "tRNS");
  if (!supportsAlpha) throw new Error(`SealSVN PNG cannot express transparency: ${sourcePath}`);
  return { width, height, colorType, supportsAlpha };
}

export function createIcoPayload(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  for (const [index, image] of images.entries()) {
    const entryOffset = 6 + index * 16;
    header[entryOffset] = image.size === 256 ? 0 : image.size;
    header[entryOffset + 1] = image.size === 256 ? 0 : image.size;
    header.writeUInt16LE(1, entryOffset + 4);
    header.writeUInt16LE(32, entryOffset + 6);
    header.writeUInt32LE(image.bytes.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += image.bytes.length;
  }
  return Buffer.concat([header, ...images.map((image) => image.bytes)]);
}

export function inspectIco(buffer) {
  if (buffer.length < 6 || buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    throw new Error("SealSVN ICO has an invalid header.");
  }
  const imageCount = buffer.readUInt16LE(4);
  if (buffer.length < 6 + imageCount * 16) throw new Error("SealSVN ICO is truncated.");
  return Array.from({ length: imageCount }, (_, index) => {
    const offset = 6 + index * 16;
    const size = buffer[offset] || 256;
    const height = buffer[offset + 1] || 256;
    const byteLength = buffer.readUInt32LE(offset + 8);
    const imageOffset = buffer.readUInt32LE(offset + 12);
    if (size !== height || imageOffset + byteLength > buffer.length) {
      throw new Error("SealSVN ICO has an invalid image entry.");
    }
    return { size, bytes: buffer.subarray(imageOffset, imageOffset + byteLength) };
  });
}

export async function generateDesktopIcon({
  assetsDirectory = appAssetsDirectory,
  outputPath = defaultOutputPath,
} = {}) {
  const images = await Promise.all(ICO_SIZES.map(async (size) => {
    const sourcePath = resolve(assetsDirectory, `icon-${size}.png`);
    const bytes = await readFile(sourcePath);
    const metadata = inspectPng(bytes, sourcePath);
    if (metadata.width !== size || metadata.height !== size) {
      throw new Error(`SealSVN icon dimensions must be ${size}x${size}: ${sourcePath}`);
    }
    return { size, bytes };
  }));
  if (new Set(images.map((image) => image.size)).size !== ICO_SIZES.length || !images.some((image) => image.size === 256)) {
    throw new Error("SealSVN ICO source sizes must be unique and include 256.");
  }
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, createIcoPayload(images));
  return { outputPath, sizes: images.map((image) => image.size) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await generateDesktopIcon();
  process.stdout.write(`Generated ${result.outputPath} with ${result.sizes.join(", ")}.\n`);
}
