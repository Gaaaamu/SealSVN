import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  finalizeDesktopPackageOutput,
  finalizeDesktopPackageProject,
} from "../../scripts/finalize-desktop-package-output.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("desktop package output finalization", () => {
  it("keeps only the current package in release root and archives older versions", async () => {
    const releaseDirectory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-release-output-"));
    temporaryDirectories.push(releaseDirectory);
    await mkdir(path.join(releaseDirectory, "win-unpacked"));
    await writeFile(path.join(releaseDirectory, "win-unpacked", "SealSVN.exe"), "inner");
    await writeFile(path.join(releaseDirectory, "builder-debug.yml"), "debug");
    await writeFile(path.join(releaseDirectory, "builder-effective-config.yaml"), "config");
    await writeFile(path.join(releaseDirectory, "SealSVN-0.8.0-portable.exe"), "old");
    await writeFile(path.join(releaseDirectory, "SealSVN-0.8.1-portable.exe"), "current");

    await finalizeDesktopPackageOutput(releaseDirectory, "SealSVN-0.8.1-portable.exe");

    expect((await readdir(releaseDirectory)).sort()).toEqual([
      "SealSVN-0.8.1-portable.exe",
      "archive",
    ]);
    expect(await readFile(
      path.join(releaseDirectory, "archive", "SealSVN-0.8.0-portable.exe"),
      "utf8",
    )).toBe("old");
  });

  it("refuses a missing or path-shaped current artifact", async () => {
    const releaseDirectory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-release-output-"));
    temporaryDirectories.push(releaseDirectory);
    await expect(finalizeDesktopPackageOutput(releaseDirectory, "nested/SealSVN.exe"))
      .rejects.toThrow(/must not contain a directory/u);
    await expect(finalizeDesktopPackageOutput(releaseDirectory, "SealSVN-9.9.9-portable.exe"))
      .rejects.toThrow();
  });

  it("derives the current artifact from real package metadata shape", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-package-project-"));
    temporaryDirectories.push(root);
    const releaseDirectory = path.join(root, "release");
    await mkdir(releaseDirectory);
    await writeFile(path.join(root, "package.json"), JSON.stringify({
      version: "3.2.1",
      build: {
        artifactName: "SealSVN-${version}-portable.${ext}",
        directories: { output: "release" },
      },
    }, null, 2));
    await writeFile(path.join(releaseDirectory, "SealSVN-3.2.1-portable.exe"), "current");

    await expect(finalizeDesktopPackageProject(root)).resolves.toBe(
      path.join(releaseDirectory, "SealSVN-3.2.1-portable.exe"),
    );
  });

  it("validates and smokes the package before deleting unpacked output", async () => {
    const packageMetadata = JSON.parse(await readFile(
      path.resolve(import.meta.dirname, "..", "..", "package.json"),
      "utf8",
    ));
    // The native portable owns one private extraction directory per process.
    // Both CLI/MCP and GUI smoke must finish before packaging deletes the input.
    expect(packageMetadata.build.win.target).toEqual(["dir"]);
    expect(packageMetadata.scripts["package:desktop"].split(" && ")).toEqual([
      "node scripts/bump-desktop-package-version.mjs",
      "npm run build",
      "electron-builder --win --dir",
      "node scripts/package-portable.mjs",
      "npm run validate:desktop-resources",
      "npm run smoke:desktop",
      "npm run smoke:app-cli",
      "npm run smoke:portable-cli",
      "node scripts/finalize-desktop-package-output.mjs",
    ]);
  });
});
