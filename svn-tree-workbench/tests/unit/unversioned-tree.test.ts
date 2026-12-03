import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  effectiveUnversionedAddItems,
  enumerateUnversionedDescendants,
  matchesSvnGlobalIgnore,
  parseSvnGlobalIgnoresConfig,
  splitSvnGlobalIgnoreProperties,
} from "../../server/src/unversioned-tree.js";
import { SvnService } from "../../server/src/svn-service.js";
import { MAX_EXPANDED_STATUS_ITEMS } from "../../server/src/status-limits.js";
import type { StatusItem, StatusSnapshot, WorkingCopyInfo } from "../../server/src/types.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function item(itemPath: string, isDirectory: boolean): StatusItem {
  return {
    path: itemPath,
    absolutePath: path.win32.join("D:\\fixture", ...itemPath.split("/")),
    name: path.posix.basename(itemPath),
    itemStatus: "unversioned",
    propertyStatus: "none",
    isVersioned: false,
    isDirectory,
    treeConflicted: false,
  };
}

describe("unversioned directory expansion", () => {
  it("parses client and inherited global ignore patterns", () => {
    expect(parseSvnGlobalIgnoresConfig(`
      [miscellany]
      global-ignores = *.tmp "name with spaces.cache"
        workspace.json
    `)).toEqual(["*.tmp", "name with spaces.cache", "workspace.json"]);
    expect(splitSvnGlobalIgnoreProperties(["Binaries\nSaved\n", "workspace.json\r\n"]))
      .toEqual(["Binaries", "Saved", "workspace.json"]);
    expect(matchesSvnGlobalIgnore("workspace.json", ["*.tmp", "workspace.json"])).toBe(true);
    expect(matchesSvnGlobalIgnore("guide.md", ["*.tmp", "workspace.json"])).toBe(false);
  });

  it("enumerates visible descendants without ignored or nested-working-copy content", async () => {
    const scope = await mkdtemp(path.join(os.tmpdir(), "sealsvn-unversioned-tree-"));
    temporaryDirectories.push(scope);
    const rootPath = path.join(scope, "audio");
    await mkdir(path.join(rootPath, "guides"), { recursive: true });
    await mkdir(path.join(rootPath, "nested-wc", ".svn"), { recursive: true });
    await writeFile(path.join(rootPath, "README.md"), "audio docs\n", "utf8");
    await writeFile(path.join(rootPath, "workspace.json"), "{}\n", "utf8");
    await writeFile(path.join(rootPath, "guides", "mix.md"), "mix\n", "utf8");
    await writeFile(path.join(rootPath, "nested-wc", "hidden.md"), "nested\n", "utf8");
    const info: WorkingCopyInfo = {
      scopePath: scope,
      workingCopyRoot: scope,
      repositoryRoot: "https://example.test/svn/repo",
      repositoryUrl: "https://example.test/svn/repo/trunk",
      repositoryUuid: "11111111-1111-4111-8111-111111111111",
      revision: 1,
    };

    const descendants = await enumerateUnversionedDescendants(
      { ...item("audio", true), absolutePath: rootPath },
      info,
      ["workspace.json"],
      20,
    );

    expect(descendants.map((candidate) => candidate.path)).toEqual([
      "audio/guides",
      "audio/guides/mix.md",
      "audio/README.md",
    ]);
  });

  it("expands explicit directories and supplies only required parents for a child", () => {
    const items = [
      item("docs/audio", true),
      item("docs/audio/guides", true),
      item("docs/audio/guides/mix.md", false),
      item("docs/audio/README.md", false),
    ];
    expect(effectiveUnversionedAddItems(items, ["docs/audio"]).map((candidate) => candidate.path)).toEqual([
      "docs/audio",
      "docs/audio/guides",
      "docs/audio/README.md",
      "docs/audio/guides/mix.md",
    ]);
    expect(effectiveUnversionedAddItems(items, ["docs/audio/guides/mix.md"]).map((candidate) => candidate.path)).toEqual([
      "docs/audio",
      "docs/audio/guides",
      "docs/audio/guides/mix.md",
    ]);
  });

  it("isolates an oversized directory instead of failing the whole status snapshot", async () => {
    const scope = await mkdtemp(path.join(os.tmpdir(), "sealsvn-unversioned-limit-"));
    temporaryDirectories.push(scope);
    const rootPath = path.join(scope, "huge");
    await mkdir(rootPath, { recursive: true });
    await writeFile(path.join(rootPath, "first.txt"), "first\n", "utf8");
    await writeFile(path.join(rootPath, "second.txt"), "second\n", "utf8");
    const info: WorkingCopyInfo = {
      scopePath: scope,
      workingCopyRoot: scope,
      repositoryRoot: "https://example.test/svn/repo",
      repositoryUrl: "https://example.test/svn/repo/trunk",
      repositoryUuid: "11111111-1111-4111-8111-111111111111",
      revision: 1,
    };
    const snapshot: StatusSnapshot = {
      info,
      generatedAt: new Date(0).toISOString(),
      hash: "before",
      items: [
        { ...item("huge", true), absolutePath: rootPath },
        ...Array.from({ length: MAX_EXPANDED_STATUS_ITEMS - 2 }, (_, index) => ({
          ...item(`versioned/item-${index}.txt`, false),
          itemStatus: "modified",
          isVersioned: true,
        })),
      ],
    };
    const service = new SvnService({
      run: async () => ({ stdout: "<properties><target path=\".\" /></properties>", stderr: "", exitCode: 0 }),
    } as unknown as ConstructorParameters<typeof SvnService>[0]);
    const expanded = await (service as unknown as {
      expandUnversionedDirectories(value: StatusSnapshot): Promise<StatusSnapshot>;
    }).expandUnversionedDirectories(snapshot);

    expect(expanded.items).toHaveLength(MAX_EXPANDED_STATUS_ITEMS - 1);
    expect(expanded.items.some((candidate) => candidate.path === "huge/first.txt")).toBe(false);
    expect(expanded.unversionedExpansionIssues).toEqual([{ path: "huge", reason: "limit" }]);
  });

  it("refuses a recursive Add preview when a directory was not fully expanded", async () => {
    const service = new SvnService();
    // Any path on an existing volume works; the status read itself is mocked.
    const fixtureRoot = path.join(os.tmpdir(), "sealsvn-limited-add-fixture");
    const snapshot: StatusSnapshot = {
      info: {
        scopePath: fixtureRoot,
        workingCopyRoot: fixtureRoot,
        repositoryRoot: "https://example.test/svn/repo",
        repositoryUrl: "https://example.test/svn/repo/trunk",
        repositoryUuid: "11111111-1111-4111-8111-111111111111",
        revision: 1,
      },
      generatedAt: new Date(0).toISOString(),
      hash: "limited",
      items: [item("huge", true)],
      unversionedExpansionIssues: [{ path: "huge", reason: "limit" }],
    };
    vi.spyOn(service, "status").mockResolvedValue(snapshot);

    await expect(service.previewAdd("session", snapshot.info.scopePath, ["huge"]))
      .rejects.toThrow("Directory contents could not be fully reviewed for Add to SVN: huge");
  });
});
