import { stat } from "node:fs/promises";
import path from "node:path";

export function renderDesktopArtifactName(artifactTemplate, version) {
  if (typeof artifactTemplate !== "string" || artifactTemplate.length === 0) {
    throw new Error("Desktop artifactName must be a non-empty string.");
  }
  if (typeof version !== "string" || version.length === 0) {
    throw new Error("Desktop package version must be a non-empty string.");
  }

  const values = { version, ext: "exe" };
  const artifactName = artifactTemplate.replace(/\$\{([^}]+)\}/gu, (_match, key) => {
    if (!(key in values)) {
      throw new Error(`Desktop artifactName contains unsupported placeholder \${${key}}.`);
    }
    return values[key];
  });

  if (artifactName.includes("${")) {
    throw new Error("Desktop artifactName contains an incomplete placeholder.");
  }
  if (
    artifactName === "."
    || artifactName === ".."
    || artifactName.includes("/")
    || artifactName.includes("\\")
    || path.basename(artifactName) !== artifactName
  ) {
    throw new Error("Desktop artifactName must resolve to one file name.");
  }
  if (!artifactName.toLocaleLowerCase("en-US").endsWith(".exe")) {
    throw new Error("Desktop portable artifactName must resolve to an .exe file.");
  }
  return artifactName;
}

export async function requireDesktopArtifact(releaseDirectory, packageMetadata) {
  const artifactName = renderDesktopArtifactName(
    packageMetadata?.build?.artifactName,
    packageMetadata?.version,
  );
  const executable = path.resolve(releaseDirectory, artifactName);
  let artifactStat;
  try {
    artifactStat = await stat(executable);
  } catch {
    throw new Error(
      `Current desktop portable EXE was not found at ${executable}. Run npm run package:desktop first.`,
    );
  }
  if (!artifactStat.isFile()) {
    throw new Error(`Current desktop portable artifact is not a file: ${executable}`);
  }
  return executable;
}

export async function requireNonEmptyArtifact(filePath, description) {
  let fileStat;
  try {
    fileStat = await stat(filePath);
  } catch {
    throw new Error(`${description} was not found at ${filePath}.`);
  }
  if (!fileStat.isFile() || fileStat.size === 0) {
    throw new Error(`${description} is not a non-empty file: ${filePath}`);
  }
  return filePath;
}
