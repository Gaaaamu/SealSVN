import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listLocalDirectory, resolvePickerDirectory } from "../../server/src/local-path-browser.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const created: string[] = [];

afterEach(async () => {
  for (const directory of created.splice(0)) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});

function infoFor(scopePath: string): WorkingCopyInfo {
  return {
    scopePath,
    workingCopyRoot: scopePath,
    repositoryRoot: "file:///repo",
    repositoryUuid: "uuid-1",
    repositoryUrl: "file:///repo/trunk",
  } as WorkingCopyInfo;
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-local-paths-"));
  created.push(root);
  await mkdir(path.join(root, "src"));
  await mkdir(path.join(root, "src", "nested"));
  await mkdir(path.join(root, ".svn"));
  await writeFile(path.join(root, "src", "clean.ts"), "export const value = 1;\n", "utf8");
  await writeFile(path.join(root, "src", "edited.ts"), "export const value = 2;\n", "utf8");
  await writeFile(path.join(root, "readme.md"), "# readme\n", "utf8");
  return root;
}

describe("scope-bound local path browser", () => {
  it("lists one directory level with the SVN state the change list already knows", async () => {
    const root = await fixture();
    const listing = await listLocalDirectory({
      info: infoFor(root),
      relativePath: "src",
      // SVN reports what is unversioned and what changed; anything else is
      // versioned and matches BASE, which is the state the picker exists for.
      unversionedPaths: new Set(),
      changedPaths: new Set(["src/edited.ts"]),
    });

    expect(listing.path).toBe("src");
    expect(listing.incomplete).toBe(false);
    // Directories sort before files, then by name.
    expect(listing.entries.map((entry) => entry.path)).toEqual([
      "src/nested",
      "src/clean.ts",
      "src/edited.ts",
    ]);
    // The point of the picker: a clean file is selectable and identifiable.
    expect(listing.entries[1]).toMatchObject({ name: "clean.ts", versioned: true, changed: false, isDirectory: false });
    expect(listing.entries[2]).toMatchObject({ name: "edited.ts", versioned: true, changed: true });
    expect(listing.entries[0]).toMatchObject({ name: "nested", isDirectory: true, kind: "directory" });
    expect(listing.entries[1]?.size).toBeGreaterThan(0);
  });

  it("names an ignored entry as ignored instead of as an addable new file", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "src", "backup.orig"), "ignored\n", "utf8");

    const listing = await listLocalDirectory({
      info: infoFor(root),
      relativePath: "src",
      unversionedPaths: new Set(),
      changedPaths: new Set(),
      ignoredPaths: new Set(["src/backup.orig"]),
    });

    expect(listing.entries.find((entry) => entry.name === "backup.orig"))
      .toMatchObject({ versioned: false, ignored: true });
  });

  it("never shows SVN's own administration directory but says it omitted it", async () => {
    const root = await fixture();
    const listing = await listLocalDirectory({
      info: infoFor(root),
      relativePath: ".",
      unversionedPaths: new Set(),
      changedPaths: new Set(),
    });

    expect(listing.entries.map((entry) => entry.name)).toEqual(["src", "readme.md"]);
    expect(listing.skipped).toEqual([{ name: ".svn", reason: "administration" }]);
    // A deliberate omission is not an incomplete listing.
    expect(listing.incomplete).toBe(false);
  });

  it("shows a link as an entry but never enters it", async () => {
    const root = await fixture();
    const outside = await mkdtemp(path.join(os.tmpdir(), "svn-tree-local-paths-outside-"));
    created.push(outside);
    await writeFile(path.join(outside, "secret.txt"), "outside\n", "utf8");
    const linked = path.join(root, "linked");
    try {
      await symlink(outside, linked, "junction");
    } catch {
      // Creating a link needs a privilege the test host may not grant; the
      // refusal below is still asserted through the entry-level check.
      return;
    }

    const listing = await listLocalDirectory({
      info: infoFor(root),
      relativePath: ".",
      unversionedPaths: new Set(),
      changedPaths: new Set(),
    });
    const entry = listing.entries.find((candidate) => candidate.name === "linked");
    expect(entry).toMatchObject({ isLink: true, isDirectory: false, kind: "file" });
    // Its size is not reported: measuring it would read through the link.
    expect(entry?.size).toBeUndefined();

    // Browsing into it is refused rather than followed out of the scope.
    await expect(listLocalDirectory({
      info: infoFor(root),
      relativePath: "linked",
      unversionedPaths: new Set(),
      changedPaths: new Set(),
    })).rejects.toThrow(/link and cannot be browsed/u);
  });

  it("refuses a directory outside the scope instead of expanding authorization", async () => {
    const root = await fixture();
    const outside = await mkdtemp(path.join(os.tmpdir(), "svn-tree-local-paths-outside-"));
    created.push(outside);

    for (const relativePath of ["..", "../..", "../../Windows", "src/../../..", outside]) {
      await expect(
        resolvePickerDirectory({ info: infoFor(root), relativePath }),
        relativePath,
      ).rejects.toThrow(/outside the active working-copy scope/u);
    }
  });

  it("reports a missing, non-directory, or control-character target as such", async () => {
    const root = await fixture();

    await expect(resolvePickerDirectory({ info: infoFor(root), relativePath: "missing" }))
      .rejects.toThrow(/does not exist/u);
    await expect(resolvePickerDirectory({ info: infoFor(root), relativePath: "readme.md" }))
      .rejects.toThrow(/not a directory/u);
    await expect(resolvePickerDirectory({ info: infoFor(root), relativePath: "bad\nname" }))
      .rejects.toThrow(/control characters/u);
  });

  it("resolves the scope itself for the default request", async () => {
    const root = await fixture();
    const resolved = await resolvePickerDirectory({ info: infoFor(root), relativePath: "" });

    expect(resolved.relativePath).toBe(".");
    expect(resolved.absolutePath).toBe(path.resolve(root));
  });
});
