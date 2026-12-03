import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { renderDesktopArtifactName } from "./desktop-artifact.mjs";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export async function finalizeDesktopPackageOutput(releaseDirectory, currentArtifactName) {
  if (path.basename(currentArtifactName) !== currentArtifactName) {
    throw new Error("Current desktop artifact name must not contain a directory.");
  }
  const currentArtifact = path.join(releaseDirectory, currentArtifactName);
  await access(currentArtifact);

  const archiveDirectory = path.join(releaseDirectory, "archive");
  await mkdir(archiveDirectory, { recursive: true });
  const entries = await readdir(releaseDirectory, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.isFile()
      && entry.name !== currentArtifactName
      && /-portable\.exe$/iu.test(entry.name)
    ) {
      try {
        await rename(
          path.join(releaseDirectory, entry.name),
          path.join(archiveDirectory, entry.name),
        );
      } catch (error) {
        // Windows keeps a running portable executable locked. Preserve it and
        // finish validating the new release without closing the user's app.
        if (error?.code !== "EBUSY" && error?.code !== "EPERM") throw error;
        process.stderr.write(`Previous portable remains in use: ${entry.name}\n`);
      }
    }
  }

  await Promise.all([
    rm(path.join(releaseDirectory, "win-unpacked"), { recursive: true, force: true }),
    rm(path.join(releaseDirectory, "builder-debug.yml"), { force: true }),
    rm(path.join(releaseDirectory, "builder-effective-config.yaml"), { force: true }),
  ]);
}

export async function finalizeDesktopPackageProject(root = projectRoot) {
  const packageMetadata = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  const artifactName = renderDesktopArtifactName(
    packageMetadata.build?.artifactName,
    packageMetadata.version,
  );
  const releaseDirectory = path.join(root, packageMetadata.build?.directories?.output);
  await finalizeDesktopPackageOutput(releaseDirectory, artifactName);
  return path.join(releaseDirectory, artifactName);
}

async function run() {
  const artifact = await finalizeDesktopPackageProject();
  process.stdout.write(`Desktop package output finalized: ${artifact}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await run();
}
