import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  renderDesktopArtifactName,
  requireDesktopArtifact,
  requireNonEmptyArtifact,
} from "../../scripts/desktop-artifact.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function temporaryReleaseDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-desktop-artifact-"));
  temporaryDirectories.push(directory);
  return directory;
}

const packageMetadata = {
  version: "2.3.4",
  build: {
    artifactName: "SealSVN-${version}-portable.${ext}",
  },
};

describe("desktop artifact selection", () => {
  it("does not accept an older portable EXE for the current version", async () => {
    const releaseDirectory = await temporaryReleaseDirectory();
    await writeFile(
      path.join(releaseDirectory, "SealSVN-1.9.0-portable.exe"),
      "old",
    );

    await expect(requireDesktopArtifact(releaseDirectory, packageMetadata))
      .rejects.toThrow(/SealSVN-2\.3\.4-portable\.exe/u);
  });

  it("returns the exact current artifact when old and current versions coexist", async () => {
    const releaseDirectory = await temporaryReleaseDirectory();
    await writeFile(
      path.join(releaseDirectory, "SealSVN-1.9.0-portable.exe"),
      "old",
    );
    const currentArtifact = path.join(
      releaseDirectory,
      "SealSVN-2.3.4-portable.exe",
    );
    await writeFile(currentArtifact, "current");

    await expect(requireDesktopArtifact(releaseDirectory, packageMetadata))
      .resolves.toBe(currentArtifact);
  });

  it("rejects unsupported placeholders, paths, and non-EXE templates", () => {
    expect(() => renderDesktopArtifactName("artifact-${arch}.exe", "1.0.0"))
      .toThrow(/unsupported placeholder/u);
    expect(() => renderDesktopArtifactName("../artifact-${version}.exe", "1.0.0"))
      .toThrow(/one file name/u);
    expect(() => renderDesktopArtifactName("nested\\artifact-${version}.exe", "1.0.0"))
      .toThrow(/one file name/u);
    expect(() => renderDesktopArtifactName("artifact-${version}.zip", "1.0.0"))
      .toThrow(/\.exe file/u);
  });

  it("requires packaged license artifacts to exist and be non-empty", async () => {
    const releaseDirectory = await temporaryReleaseDirectory();
    const licensePath = path.join(releaseDirectory, "LICENSE.electron.txt");

    await expect(requireNonEmptyArtifact(licensePath, "Electron license"))
      .rejects.toThrow(/was not found/u);
    await writeFile(licensePath, "");
    await expect(requireNonEmptyArtifact(licensePath, "Electron license"))
      .rejects.toThrow(/not a non-empty file/u);
    await writeFile(licensePath, "MIT");
    await expect(requireNonEmptyArtifact(licensePath, "Electron license"))
      .resolves.toBe(licensePath);
  });
});
