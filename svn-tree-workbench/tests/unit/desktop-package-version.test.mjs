import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  bumpDesktopPackageVersion,
  nextPatchVersion,
} from "../../scripts/bump-desktop-package-version.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

async function createFixture(versions = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-package-version-"));
  temporaryDirectories.push(root);
  await writeFile(path.join(root, "package.json"), JSON.stringify({
    name: "svn-tree-workbench",
    version: versions.package ?? "0.8.0",
  }, null, 2));
  await writeFile(path.join(root, "package-lock.json"), JSON.stringify({
    name: "svn-tree-workbench",
    version: versions.lock ?? "0.8.0",
    packages: {
      "": {
        name: "svn-tree-workbench",
        version: versions.lockRoot ?? "0.8.0",
      },
      "node_modules/example": {
        version: "0.8.0",
      },
    },
  }, null, 2));
  return root;
}

describe("desktop package version bump", () => {
  it("increments the patch version for every package invocation", () => {
    expect(nextPatchVersion("0.8.0")).toBe("0.8.1");
    expect(nextPatchVersion("12.4.99")).toBe("12.4.100");
    expect(() => nextPatchVersion("0.8.0-beta.1")).toThrow(/plain semantic version/u);
  });

  it("keeps package.json and the lockfile aligned", async () => {
    const root = await createFixture();
    await expect(bumpDesktopPackageVersion(root)).resolves.toEqual({
      currentVersion: "0.8.0",
      nextVersion: "0.8.1",
    });

    const [packageMetadata, lockMetadata] = await Promise.all([
      readFile(path.join(root, "package.json"), "utf8").then(JSON.parse),
      readFile(path.join(root, "package-lock.json"), "utf8").then(JSON.parse),
    ]);
    expect(packageMetadata.version).toBe("0.8.1");
    expect(lockMetadata.version).toBe("0.8.1");
    expect(lockMetadata.packages[""].version).toBe("0.8.1");
    expect(lockMetadata.packages["node_modules/example"].version).toBe("0.8.0");
  });

  it("refuses to package from misaligned release metadata", async () => {
    const root = await createFixture({ lock: "0.7.9" });
    await expect(bumpDesktopPackageVersion(root)).rejects.toThrow(/must be aligned/u);
    const packageMetadata = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    expect(packageMetadata.version).toBe("0.8.0");
  });
});
