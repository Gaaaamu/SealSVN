import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import packageMetadata from "../package.json" with { type: "json" };
import { requireDesktopArtifact } from "./desktop-artifact.mjs";
import { ICO_SIZES, inspectIco } from "./generate-desktop-icon.mjs";
import { inspectWindowsExecutableFile } from "./inspect-windows-exe.mjs";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseDirectory = path.join(pluginRoot, "release");
const iconPath = path.join(pluginRoot, "desktop", "resources", "icon.ico");

function normalizeVersion(value) {
  const parts = String(value).split(".").map((part) => Number.parseInt(part, 10));
  if (parts.some((part) => !Number.isInteger(part) || part < 0)) {
    throw new Error(`Invalid Windows version value: ${value}`);
  }
  while (parts.length > 3 && parts.at(-1) === 0) parts.pop();
  return parts.join(".");
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function selectSealIconGroup(executable, expectedPayloads) {
  const expectedSizes = [...ICO_SIZES].sort((left, right) => left - right);
  const group = executable.iconGroups.find((candidate) => {
    const sizes = candidate.entries.map((entry) => entry.size).sort((left, right) => left - right);
    return JSON.stringify(sizes) === JSON.stringify(expectedSizes);
  });
  if (!group) throw new Error("Windows executable does not contain the full SealSVN icon size set.");
  for (const entry of group.entries) {
    const expectedDigest = expectedPayloads.get(entry.size);
    if (!entry.isPng || entry.sha256 !== expectedDigest) {
      throw new Error(`Windows executable icon resource ${entry.size}px does not match the approved SealSVN PNG payload.`);
    }
  }
  return group;
}

export async function validateDesktopResources({
  packageInfo = packageMetadata,
  releaseDir = releaseDirectory,
  sourceIcoPath = iconPath,
} = {}) {
  const productName = packageInfo?.build?.productName;
  if (typeof productName !== "string" || !productName) throw new Error("Desktop package productName is missing.");
  const portablePath = await requireDesktopArtifact(releaseDir, packageInfo);
  const unpackedPath = path.join(releaseDir, "win-unpacked", `${productName}.exe`);
  const sourceEntries = inspectIco(await readFile(sourceIcoPath));
  const expectedPayloads = new Map(sourceEntries.map((entry) => [entry.size, digest(entry.bytes)]));
  const targets = [portablePath, unpackedPath];
  const expectedVersion = normalizeVersion(packageInfo.version);
  const results = [];
  for (const targetPath of targets) {
    const executable = await inspectWindowsExecutableFile(targetPath);
    if (normalizeVersion(executable.version.fileVersion) !== expectedVersion
      || normalizeVersion(executable.version.productVersion) !== expectedVersion) {
      throw new Error(`Windows executable version metadata does not match ${packageInfo.version}: ${targetPath}`);
    }
    for (const key of ["ProductName", "FileDescription"]) {
      if (executable.version.strings[key] !== productName) {
        throw new Error(`Windows executable ${key} is not ${productName}: ${targetPath}`);
      }
    }
    if (executable.version.strings.FileVersion && normalizeVersion(executable.version.strings.FileVersion) !== expectedVersion) {
      throw new Error(`Windows executable FileVersion string does not match ${packageInfo.version}: ${targetPath}`);
    }
    if (executable.version.strings.ProductVersion && normalizeVersion(executable.version.strings.ProductVersion) !== expectedVersion) {
      throw new Error(`Windows executable ProductVersion string does not match ${packageInfo.version}: ${targetPath}`);
    }
    const group = selectSealIconGroup(executable, expectedPayloads);
    results.push({
      path: targetPath,
      version: executable.version,
      iconSizes: group.entries.map((entry) => entry.size),
    });
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await validateDesktopResources();
  process.stdout.write(`Windows resource validation passed: ${results.map((result) => result.path).join(", ")}\n`);
}
