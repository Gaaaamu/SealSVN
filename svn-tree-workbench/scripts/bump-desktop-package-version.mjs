import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(version);
  if (!match) {
    throw new Error(`Desktop packaging requires a plain semantic version, received: ${version}`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export async function bumpDesktopPackageVersion(root = projectRoot) {
  const packagePath = path.join(root, "package.json");
  const lockPath = path.join(root, "package-lock.json");
  const [packageText, lockText] = await Promise.all([readFile(packagePath, "utf8"), readFile(lockPath, "utf8")]);
  const packageMetadata = JSON.parse(packageText);
  const lockMetadata = JSON.parse(lockText);
  const currentVersion = packageMetadata.version;
  if (
    typeof currentVersion !== "string"
    || lockMetadata.version !== currentVersion
    || lockMetadata.packages?.[""]?.version !== currentVersion
  ) {
    throw new Error("package.json and package-lock.json versions must be aligned before desktop packaging.");
  }

  const nextVersion = nextPatchVersion(currentVersion);
  const escapedVersion = currentVersion.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const nextPackageText = packageText.replace(new RegExp(`("version"\\s*:\\s*)"${escapedVersion}"`, "u"), `$1"${nextVersion}"`);
  lockMetadata.version = nextVersion;
  lockMetadata.packages[""].version = nextVersion;
  try {
    await writeFile(packagePath, nextPackageText, "utf8");
    await writeFile(lockPath, `${JSON.stringify(lockMetadata, null, 2)}\n`, "utf8");
  } catch (error) {
    await Promise.all([writeFile(packagePath, packageText, "utf8"), writeFile(lockPath, lockText, "utf8")]);
    throw error;
  }
  return { currentVersion, nextVersion };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { currentVersion, nextVersion } = await bumpDesktopPackageVersion();
  process.stdout.write(`Desktop package version: ${currentVersion} -> ${nextVersion}\n`);
}
