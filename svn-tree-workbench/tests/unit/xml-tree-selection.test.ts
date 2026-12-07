import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyStatusPathKinds,
  parseInfoXml,
  parseLogXml,
  parsePathInfoXml,
  parseRepositoryStatusXml,
  parseStatusPathKindsXml,
  parseStatusXml,
  statusStructureFingerprint,
} from "../../server/src/xml.js";
import { buildDirectoryTree } from "../../server/src/tree.js";
import type { StatusItem } from "../../server/src/types.js";
import {
  allChangedPaths,
  changedPaths,
  filterTree,
  selectionStateForPaths,
  selectTreePaths,
  toggleSelectionPaths,
} from "../../ui/src/lib/tree.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("SVN XML parsing", () => {
  it("reads the real working-copy root from svn info instead of looking for a local .svn folder", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-xml-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    const info = parseInfoXml(
      `<info><entry kind="dir" path="${scope}" revision="42"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>test-uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`,
      scope,
    );
    expect(info.scopePath).toBe(path.resolve(scope));
    expect(info.workingCopyRoot).toBe(path.resolve(root));
    expect(info.revision).toBe(42);
  });

  it("filters normal verbose entries and preserves Unicode changed paths", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const changed = path.join(scope, "音频", "测试.txt");
    const normal = path.join(scope, "normal.txt");
    await mkdir(path.dirname(changed), { recursive: true });
    await writeFile(changed, "changed", "utf8");
    await writeFile(normal, "normal", "utf8");
    const info = {
      scopePath: scope,
      workingCopyRoot: root,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    const xml = `<status><target path="${scope}">
      <entry path="${changed}"><wc-status item="modified" props="none" revision="5" /></entry>
      <entry path="${normal}"><wc-status item="normal" props="none" revision="5" /></entry>
    </target></status>`;
    const snapshot = await parseStatusXml(xml, info);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]).toMatchObject({ path: "音频/测试.txt", itemStatus: "modified", isVersioned: true });
    expect(snapshot.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("resolves move paths against the target each entry was reported under", async () => {
    const scope = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-move-"));
    temporaryPaths.push(scope);
    const directory = path.join(scope, "d");
    const moved = path.join(directory, "e", "new.txt");
    const source = path.join(directory, "e", "x.txt");
    await mkdir(path.dirname(moved), { recursive: true });
    await writeFile(moved, "moved", "utf8");
    const info = {
      scopePath: scope,
      workingCopyRoot: scope,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    // As SVN 1.15 writes them: relative to a file target itself, or to a
    // directory target, when that target is not the working-copy root.
    const xml = `<status>
      <target path="${moved}">
        <entry path="${moved}"><wc-status item="added" props="none" copied="true" moved-from="..${path.sep}..${path.sep}..${path.sep}old.txt" /></entry>
      </target>
      <target path="${directory}">
        <entry path="${source}"><wc-status item="deleted" props="none" revision="5" moved-to="..${path.sep}moved.txt" /></entry>
      </target>
    </status>`;
    const snapshot = await parseStatusXml(xml, info);
    expect(snapshot.items).toEqual([
      expect.objectContaining({ path: "d/e/new.txt", movedFrom: "old.txt" }),
      expect.objectContaining({ path: "d/e/x.txt", movedTo: "moved.txt" }),
    ]);
  });

  it("fingerprints verbose status semantically while retaining switched and mixed-revision state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-structure-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope, { recursive: true });
    const info = {
      scopePath: scope,
      workingCopyRoot: scope,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    const first = statusStructureFingerprint(
      `<status><target path="${scope}"><entry path="${scope}"><wc-status item="normal" props="none" revision="5"><commit revision="4"><author>first</author><date>2026-01-01T00:00:00Z</date></commit></wc-status></entry></target></status>`,
      info,
    );
    const sameSemantics = statusStructureFingerprint(
      `<status>\n <target path="ignored-serialization-detail">\n  <entry path="${scope}"><wc-status revision="5" props="none" item="normal"><commit revision="4"><author>different serialization text</author><date>2026-07-22T00:00:00Z</date></commit></wc-status></entry>\n </target>\n</status>`,
      info,
    );
    const switched = statusStructureFingerprint(
      `<status><target path="${scope}"><entry path="${scope}"><wc-status item="normal" props="none" revision="5" switched="true"><commit revision="4" /></wc-status></entry></target></status>`,
      info,
    );
    const mixedRevision = statusStructureFingerprint(
      `<status><target path="${scope}"><entry path="${scope}"><wc-status item="normal" props="none" revision="6"><commit revision="4" /></wc-status></entry></target></status>`,
      info,
    );

    expect(sameSemantics.hash).toBe(first.hash);
    expect(first.hasSwitched).toBe(false);
    expect(switched.hasSwitched).toBe(true);
    expect(switched.hash).not.toBe(first.hash);
    expect(mixedRevision.hash).not.toBe(first.hash);
  });

  it("keeps property-only changes, tree conflicts, and lock metadata", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-kinds-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const propertyOnly = path.join(scope, "property-only.txt");
    const treeConflict = path.join(scope, "tree-conflict.txt");
    const locked = path.join(scope, "locked.txt");
    await mkdir(scope, { recursive: true });
    await Promise.all([
      writeFile(propertyOnly, "property", "utf8"),
      writeFile(treeConflict, "conflict", "utf8"),
      writeFile(locked, "locked", "utf8"),
    ]);
    const info = {
      scopePath: scope,
      workingCopyRoot: root,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    const snapshot = await parseStatusXml(
      `<status><target path="${scope}">
        <entry path="${propertyOnly}"><wc-status item="normal" props="modified" revision="5" /></entry>
        <entry path="${treeConflict}"><wc-status item="normal" props="none" revision="5" tree-conflicted="true" /></entry>
        <entry path="${locked}"><wc-status item="modified" props="none" revision="5"><lock><token>opaquelocktoken:test</token><owner>alice</owner><comment>Editing</comment><created>2026-07-21T01:02:03Z</created></lock></wc-status></entry>
      </target></status>`,
      info,
    );

    expect(snapshot.items.find((item) => item.path === "property-only.txt")).toMatchObject({
      itemStatus: "modified",
      propertyStatus: "modified",
      treeConflicted: false,
    });
    expect(snapshot.items.find((item) => item.path === "tree-conflict.txt")).toMatchObject({
      itemStatus: "conflicted",
      propertyStatus: "none",
      treeConflicted: true,
    });
    expect(snapshot.items.find((item) => item.path === "locked.txt")?.lock).toEqual({
      owner: "alice",
      comment: "Editing",
      created: "2026-07-21T01:02:03Z",
    });
  });

  it("parses repository changes and separates included external working copies", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-status-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const external = path.join(scope, "vendor");
    const mainFile = path.join(scope, "main.txt");
    const externalFile = path.join(external, "dependency.txt");
    await mkdir(external, { recursive: true });
    await writeFile(mainFile, "main", "utf8");
    await writeFile(path.join(scope, "z-clean-locked.txt"), "unchanged", "utf8");
    await writeFile(externalFile, "dependency", "utf8");
    const info = {
      scopePath: scope,
      workingCopyRoot: scope,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    const xml = `<status>
      <target path="${scope}">
        <entry path="${mainFile}"><wc-status item="normal" props="none" revision="5"/><repos-status item="modified" props="none" revision="8"><lock><owner>alice</owner><comment>Remote edit</comment><created>2026-07-22T00:00:00Z</created></lock></repos-status></entry>
        <entry path="${path.join(scope, "z-clean-locked.txt")}"><wc-status item="normal" props="none" revision="5"/><repos-status item="none" props="none"><lock><owner>bob</owner></lock></repos-status></entry>
        <entry path="${external}"><wc-status item="external" props="none"/></entry>
        <against revision="8"/>
      </target>
      <target path="${external}">
        <entry path="${externalFile}"><wc-status item="modified" props="none" revision="4"/><repos-status item="none" props="modified"/></entry>
        <against revision="7"/>
      </target>
    </status>`;

    const snapshot = await parseRepositoryStatusXml(xml, info, true);
    expect(snapshot.hasRemoteChanges).toBe(true);
    expect(snapshot.groups).toHaveLength(2);
    expect(snapshot.groups[0]).toMatchObject({ kind: "working-copy", path: ".", againstRevision: 8 });
    expect(snapshot.groups[0]?.items.find((item) => item.path === "z-clean-locked.txt"))
      .toMatchObject({ itemStatus: "normal", repositoryLock: { owner: "bob" }, outOfDate: false });
    expect(snapshot.groups[0]?.items[0]).toMatchObject({
      path: "main.txt",
      itemStatus: "normal",
      repositoryItemStatus: "modified",
      repositoryPropertyStatus: "none",
      repositoryRevision: 8,
      outOfDate: true,
      repositoryLock: { owner: "alice" },
    });
    expect(snapshot.groups[1]).toMatchObject({ kind: "external", path: "vendor", againstRevision: 7 });
    expect(snapshot.groups[1]?.items[0]).toMatchObject({
      path: "vendor/dependency.txt",
      itemStatus: "modified",
      repositoryPropertyStatus: "modified",
      outOfDate: true,
    });

    const withoutExternals = await parseRepositoryStatusXml(xml, info, false);
    expect(withoutExternals.groups).toHaveLength(1);
    expect(withoutExternals.groups[0]?.kind).toBe("working-copy");
  });

  it("parses path-level lock details returned by svn info", () => {
    const parsed = parsePathInfoXml(`<info><entry kind="file" path="locked.txt" revision="9">
      <url>file:///repo/trunk/locked.txt</url>
      <repository><root>file:///repo</root><uuid>repo-uuid</uuid></repository>
      <lock><token>opaquelocktoken:123</token><owner>alice</owner><comment>In progress</comment><created>2026-07-21T01:02:03Z</created></lock>
    </entry></info>`);

    expect(parsed).toMatchObject({
      kind: "file",
      url: "file:///repo/trunk/locked.txt",
      repositoryUuid: "repo-uuid",
      revision: 9,
      lock: {
        token: "opaquelocktoken:123",
        owner: "alice",
        comment: "In progress",
        created: "2026-07-21T01:02:03Z",
      },
    });
  });

  it("applies SVN node kinds for deleted or missing directories that no longer exist on disk", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-directory-kind-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope, { recursive: true });
    const missingDirectory = path.join(scope, "removed-directory");
    const info = {
      scopePath: scope,
      workingCopyRoot: root,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 5,
    };
    const snapshot = await parseStatusXml(
      `<status><target path="${scope}"><entry path="${missingDirectory}"><wc-status item="missing" props="none" revision="5" /></entry></target></status>`,
      info,
    );
    const originalHash = snapshot.hash;
    expect(snapshot.items[0]).toMatchObject({ path: "removed-directory", isDirectory: false });

    const kinds = parseStatusPathKindsXml(
      `<info><entry kind="dir" path="${missingDirectory}" revision="5"><url>file:///repo/trunk/removed-directory</url></entry></info>`,
      info,
    );
    const enriched = applyStatusPathKinds(snapshot, kinds);
    expect(enriched.items[0]).toMatchObject({ path: "removed-directory", isDirectory: true });
    expect(enriched.hash).not.toBe(originalHash);
    expect(buildDirectoryTree(enriched.items)[0]).toMatchObject({ kind: "directory", status: { path: "removed-directory" } });
  });

  it("parses log changed-path metadata", () => {
    const entries = parseLogXml(`<log><logentry revision="8"><author>tester</author><date>2026-07-21T00:00:00Z</date><paths><path action="M" kind="file" text-mods="true" prop-mods="false">/trunk/src/a.ts</path></paths><msg>Update parser</msg></logentry></log>`);
    expect(entries[0]).toMatchObject({ revision: 8, author: "tester", message: "Update parser" });
    expect(entries[0]?.changedPaths[0]).toEqual({
      path: "/trunk/src/a.ts",
      action: "M",
      kind: "file",
      textModified: true,
      propertiesModified: false,
    });
  });

  it("recovers a lossless GB18030 message that an older client stored as Latin-1 text", () => {
    const entries = parseLogXml(`<log><logentry revision="9"><author>tester</author><date>2026-07-21T00:00:00Z</date><msg>½¨Á¢ UE Editor ×îÐ¡¶þ½øÖÆ SVN ·Ö·¢»ùÏß</msg></logentry></log>`);
    expect(entries[0]?.message).toBe("建立 UE Editor 最小二进制 SVN 分发基线");
  });

  it("preserves ordinary non-Chinese Latin messages instead of applying a speculative legacy decode", () => {
    const entries = parseLogXml(`<log><logentry revision="10"><author>tester</author><date>2026-07-21T00:00:00Z</date><msg>À bientôt, déjà café</msg></logentry></log>`);
    expect(entries[0]?.message).toBe("À bientôt, déjà café");
  });
});

describe("directory tree and tri-state selection", () => {
  const item = (itemPath: string, status = "modified"): StatusItem => ({
    path: itemPath,
    absolutePath: `C:\\wc\\${itemPath.replaceAll("/", "\\")}`,
    name: path.posix.basename(itemPath),
    itemStatus: status,
    propertyStatus: "none",
    isVersioned: status !== "unversioned",
    isDirectory: false,
    treeConflicted: false,
  });

  it("builds a real nested directory tree with stable counts", () => {
    const tree = buildDirectoryTree([
      item("Content/Audio/A.wav", "modified"),
      item("Content/Audio/B.wav", "added"),
      item("Source/Game/Main.cpp", "deleted"),
    ]);
    expect(tree.map((node) => node.name)).toEqual(["Content", "Source"]);
    expect(tree[0]?.children[0]?.name).toBe("Audio");
    expect(tree[0]?.descendantChangeCount).toBe(2);
  });

  it("computes unchecked, mixed, and checked directory states", () => {
    const root = buildDirectoryTree([item("src/a.ts"), item("src/b.ts")])[0]!;
    const paths = changedPaths(root);
    expect(selectionStateForPaths(paths, new Set())).toBe("unchecked");
    expect(selectionStateForPaths(paths, new Set(["src/a.ts"]))).toBe("mixed");
    expect(selectionStateForPaths(paths, new Set(["src/a.ts", "src/b.ts"]))).toBe("checked");
    expect(toggleSelectionPaths(paths, new Set(), true)).toEqual(new Set(["src/a.ts", "src/b.ts"]));
  });

  it("recomputes directory counts after filtering", () => {
    const tree = buildDirectoryTree([
      item("Content/Audio/Keep.wav", "modified"),
      item("Content/Audio/Hide.wav", "added"),
      item("Content/Other/Hide.wav", "deleted"),
    ]);
    const filtered = filterTree(tree, "Keep");

    expect(filtered[0]?.descendantChangeCount).toBe(1);
    expect(filtered[0]?.children[0]?.descendantChangeCount).toBe(1);
  });

  it("drops an unmatched ancestor directory status while keeping the directory as structure", () => {
    const tree = buildDirectoryTree([
      { ...item("Content", "modified"), isDirectory: true },
      item("Content/Added.txt", "added"),
    ]);

    const statusFiltered = selectTreePaths(tree, new Set(["Content/Added.txt"]));
    expect(statusFiltered[0]?.status).toBeUndefined();
    expect(statusFiltered[0]?.descendantChangeCount).toBe(1);
    expect(allChangedPaths(statusFiltered)).toEqual(["Content/Added.txt"]);

    const directoryOnly = selectTreePaths(tree, new Set(["Content"]));
    expect(directoryOnly[0]?.status?.path).toBe("Content");
    expect(directoryOnly[0]?.children).toEqual([]);
    expect(directoryOnly[0]?.descendantChangeCount).toBe(1);
    expect(allChangedPaths(directoryOnly)).toEqual(["Content"]);

    const textFiltered = filterTree(tree, "Added.txt");
    expect(textFiltered[0]?.status).toBeUndefined();
    expect(textFiltered[0]?.descendantChangeCount).toBe(1);
    expect(allChangedPaths(textFiltered)).toEqual(["Content/Added.txt"]);
  });
});
