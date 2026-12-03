import { access, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { XMLParser } from "fast-xml-parser";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

// Probe suite: pins the measured revert semantics of the real SVN 1.14.5
// client so the revert plan matrix (`compileRevertPlan`) and the
// preview/execute flow stand on observed behavior, not svnbook memory.
// Every case names the matrix row it feeds. Where the measured behavior
// contradicts the plan's expectation, the assertion follows the measurement
// and the comment says so.

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-revert-semantics-", seedFiles });
  fixtures.push(fixture);
  return fixture;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  parseAttributeValue: false,
  parseTagValue: false,
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

interface StatusEntry {
  path: string;
  item: string;
  props: string;
  copied: boolean;
  movedFrom?: string;
  movedTo?: string;
}

async function statusEntries(fixture: IsolatedSvnFixture): Promise<StatusEntry[]> {
  const xml = await fixture.svn(["status", "--xml"], { cwd: fixture.workingCopy });
  const document = xmlParser.parse(xml) as Record<string, any>;
  const target = asArray(document.status?.target)[0];
  return asArray(target?.entry).map((entry) => {
    const wcStatus = entry?.["wc-status"] ?? {};
    return {
      path: String(entry?.path ?? ""),
      item: String(wcStatus.item ?? ""),
      props: String(wcStatus.props ?? ""),
      copied: wcStatus.copied === "true",
      ...(wcStatus["moved-from"] === undefined ? {} : { movedFrom: String(wcStatus["moved-from"]) }),
      ...(wcStatus["moved-to"] === undefined ? {} : { movedTo: String(wcStatus["moved-to"]) }),
    };
  });
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await access(absolutePath);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!toolsAvailable)("SVN 1.14.5 revert semantics probe", () => {
  it("lists children of a plainly added directory individually and requires bottom-up depth-empty reverts", async () => {
    // Matrix row "added, not copied, directory". Measured facts that CONTRADICT the
    // plan's premise: `svn add newdir` schedules children individually (they
    // appear as their own `A` status entries), and `revert --depth empty` on
    // ANY directory with scheduled children fails with E155038 — even when
    // every child is an exact target in the same command. Only bottom-up
    // order (files, then child directories, then the parent) succeeds.
    const fixture = await createFixture({ "existing.txt": "base\n" });
    const scope = fixture.workingCopy;
    await mkdir(path.join(scope, "newdir", "sub"), { recursive: true });
    await writeFile(path.join(scope, "newdir", "a.txt"), "a\n", "utf8");
    await writeFile(path.join(scope, "newdir", "sub", "b.txt"), "b\n", "utf8");
    await fixture.svn(["add", "newdir"], { cwd: scope });

    const added = await statusEntries(fixture);
    expect(added.filter((entry) => entry.path.startsWith("newdir")).map((entry) => [entry.path, entry.item]))
      .toEqual([
        ["newdir", "added"],
        [path.join("newdir", "a.txt"), "added"],
        [path.join("newdir", "sub"), "added"],
        [path.join("newdir", "sub", "b.txt"), "added"],
      ]);
    expect(added.every((entry) => !entry.copied)).toBe(true);

    // One command carrying the directory and every scheduled child still
    // fails atomically at depth empty: nothing is reverted.
    await expect(fixture.svn(
      ["revert", "--depth", "empty", "newdir", "newdir/a.txt", "newdir/sub", "newdir/sub/b.txt"],
      { cwd: scope },
    )).rejects.toThrow(/E155038/u);
    expect((await statusEntries(fixture)).filter((entry) => entry.path.startsWith("newdir"))).toHaveLength(4);

    // Bottom-up exact-path order succeeds and keeps every local file.
    await fixture.svn(["revert", "--depth", "empty", "newdir/a.txt", "newdir/sub/b.txt"], { cwd: scope });
    await fixture.svn(["revert", "--depth", "empty", "newdir/sub"], { cwd: scope });
    await fixture.svn(["revert", "--depth", "empty", "newdir"], { cwd: scope });
    // After the revert only the unversioned root is listed — children of an
    // unversioned directory are implicit in status, unlike scheduled adds.
    const remaining = await statusEntries(fixture);
    expect(remaining.filter((entry) => entry.path.startsWith("newdir")))
      .toEqual([{ path: "newdir", item: "unversioned", props: "none", copied: false }]);
    expect(await pathExists(path.join(scope, "newdir", "a.txt"))).toBe(true);
    expect(await pathExists(path.join(scope, "newdir", "sub", "b.txt"))).toBe(true);
  }, 60_000);

  it("deletes the local copy when reverting copied files and directories", async () => {
    // Matrix rows "added + copied file" and "copied directory". Confirms the plan's
    // expectation: unlike a plain add (local file kept unversioned), reverting
    // a copied item deletes the local copy. Copied directories reject
    // --depth empty with E155038 and require --depth infinity.
    const fixture = await createFixture({ "g.txt": "base\n", "d/f.txt": "inner\n" });
    const scope = fixture.workingCopy;

    await fixture.svn(["cp", "g.txt", "gcopy.txt"], { cwd: scope });
    const copyEntry = (await statusEntries(fixture)).find((entry) => entry.path === "gcopy.txt");
    expect(copyEntry).toMatchObject({ item: "added", copied: true });
    expect(copyEntry?.movedFrom).toBeUndefined();
    await fixture.svn(["revert", "--depth", "empty", "gcopy.txt"], { cwd: scope });
    expect(await pathExists(path.join(scope, "gcopy.txt"))).toBe(false);

    await fixture.svn(["cp", "d", "dcopy"], { cwd: scope });
    await expect(fixture.svn(["revert", "--depth", "empty", "dcopy"], { cwd: scope }))
      .rejects.toThrow(/E155038/u);
    await fixture.svn(["revert", "--depth", "infinity", "dcopy"], { cwd: scope });
    expect(await pathExists(path.join(scope, "dcopy"))).toBe(false);
    expect((await statusEntries(fixture))).toEqual([]);
  }, 60_000);

  it("restores the post-update BASE and removes side files when reverting a text conflict", async () => {
    // Matrix row "conflicted". The fixture builds local edit vs incoming edit;
    // update raises BASE to the incoming revision, so revert restores the
    // INCOMING content (the current BASE), clears the conflict marker, and
    // deletes the .mine/.rN side files.
    const fixture = await createFixture({ "conflicted.txt": "base\n" });
    const scope = fixture.workingCopy;
    const conflictedPath = await fixture.createTextConflict("conflicted.txt", {
      mine: "mine\n",
      incoming: "incoming\n",
    });
    const before = await statusEntries(fixture);
    expect(before.find((entry) => entry.path === "conflicted.txt")?.item).toBe("conflicted");
    expect(await pathExists(`${conflictedPath}.mine`)).toBe(true);

    await fixture.svn(["revert", "--depth", "empty", "conflicted.txt"], { cwd: scope });
    expect((await statusEntries(fixture))).toEqual([]);
    expect(await readFile(conflictedPath, "utf8")).toBe("incoming\n");
    expect((await readdir(scope)).filter((name) => /\.(?:mine|r\d+)$/u.test(name))).toEqual([]);
  }, 60_000);

  it("clears a tree conflict marker when reverting the victim", async () => {
    // Matrix row "treeConflicted". Local delete vs incoming edit on update;
    // revert of the victim clears the tree-conflict marker and restores the
    // file from the post-update BASE (which carries the incoming edit).
    const fixture = await createFixture({ "tc.txt": "base\n" });
    const scope = fixture.workingCopy;
    await fixture.svn(["rm", "tc.txt", "--quiet"], { cwd: scope });
    const second = await fixture.checkoutSecondWorkingCopy();
    await writeFile(path.join(second, "tc.txt"), "incoming edit\n", "utf8");
    await fixture.svn(["commit", second, "-m", "Incoming edit for the tree conflict"], { cwd: second });
    await fixture.svn(["update", "--accept", "postpone"], { cwd: scope });

    const conflicted = await statusEntries(fixture);
    const victim = conflicted.find((entry) => entry.path === "tc.txt");
    expect(victim?.item).toBe("deleted");
    const statusText = await fixture.svn(["status", "tc.txt"], { cwd: scope });
    expect(statusText).toMatch(/local file delete, incoming file edit upon update/u);

    await fixture.svn(["revert", "--depth", "empty", "tc.txt"], { cwd: scope });
    expect((await statusEntries(fixture))).toEqual([]);
    expect(await readFile(path.join(scope, "tc.txt"), "utf8")).toBe("incoming edit\n");
  }, 60_000);

  it("overwrites an unversioned obstruction when reverting a deleted file", async () => {
    // Matrix row "deleted file". Measured behavior CONTRADICTS the plan's
    // obstruction assumption: SVN 1.14.5 does NOT refuse — revert silently
    // destroys the unversioned same-name file and restores the pristine
    // content. Any obstruction protection for a deleted file must therefore live in the
    // application layer; SVN itself gives no error to lean on.
    const fixture = await createFixture({ "victim.txt": "pristine\n" });
    const scope = fixture.workingCopy;
    await fixture.svn(["rm", "victim.txt", "--quiet"], { cwd: scope });
    await writeFile(path.join(scope, "victim.txt"), "unversioned impostor\n", "utf8");

    await fixture.svn(["revert", "--depth", "empty", "victim.txt"], { cwd: scope });
    expect(await readFile(path.join(scope, "victim.txt"), "utf8")).toBe("pristine\n");
    expect((await statusEntries(fixture))).toEqual([]);
  }, 60_000);

  it("reports move endpoints as wc-status moved-from/moved-to attributes in status XML", async () => {
    // StatusItem extension input. Measured shape on 1.14.5 (no child
    // elements involved):
    //   <entry path="g.txt"><wc-status moved-to="gmoved.txt" item="deleted" .../></entry>
    //   <entry path="gmoved.txt"><wc-status item="added" copied="true" moved-from="g.txt" .../></entry>
    // Plain `svn cp` copies carry copied="true" WITHOUT moved-from.
    const fixture = await createFixture({ "g.txt": "base\n" });
    await fixture.svn(["mv", "g.txt", "gmoved.txt"], { cwd: fixture.workingCopy });
    const entries = await statusEntries(fixture);
    expect(entries.find((entry) => entry.path === "g.txt"))
      .toMatchObject({ item: "deleted", movedTo: "gmoved.txt" });
    expect(entries.find((entry) => entry.path === "gmoved.txt"))
      .toMatchObject({ item: "added", copied: true, movedFrom: "g.txt" });
  }, 60_000);

  it("restores the BASE node when reverting a replaced path", async () => {
    // Matrix row "replaced". svn rm + fresh add on the same path yields item
    // "replaced"; revert restores the BASE content and the new local content
    // is discarded.
    const fixture = await createFixture({ "rep.txt": "original\n" });
    const scope = fixture.workingCopy;
    await fixture.svn(["rm", "rep.txt", "--quiet"], { cwd: scope });
    await writeFile(path.join(scope, "rep.txt"), "replacement\n", "utf8");
    await fixture.svn(["add", "rep.txt"], { cwd: scope });
    expect((await statusEntries(fixture)).find((entry) => entry.path === "rep.txt")?.item).toBe("replaced");

    await fixture.svn(["revert", "--depth", "empty", "rep.txt"], { cwd: scope });
    expect(await readFile(path.join(scope, "rep.txt"), "utf8")).toBe("original\n");
    expect((await statusEntries(fixture))).toEqual([]);
  }, 60_000);

  it("keeps the whole revert chain local when the file:// repository becomes unreachable", async () => {
    // Offline basis. Renaming the repository directory
    // simulates an unreachable file:// remote; status, info,
    // diff --properties-only and revert must all succeed against the local
    // administrative area alone.
    const fixture = await createFixture({ "offline.txt": "base\n" });
    const scope = fixture.workingCopy;
    await writeFile(path.join(scope, "offline.txt"), "base\nlocal edit\n", "utf8");
    await fixture.svn(["propset", "review:flag", "yes", "offline.txt"], { cwd: scope });
    await mkdir(path.join(scope, "pending"), { recursive: true });
    await writeFile(path.join(scope, "pending", "child.txt"), "child\n", "utf8");
    await fixture.svn(["add", "pending"], { cwd: scope });
    await rename(fixture.repositoryPath, `${fixture.repositoryPath}-hidden`);

    expect(await statusEntries(fixture)).not.toEqual([]);
    await fixture.svn(["info", "offline.txt"], { cwd: scope });
    const propertyDiff = await fixture.svn(
      ["diff", "--properties-only", "--depth", "empty", "offline.txt"],
      { cwd: scope },
    );
    expect(propertyDiff).toContain("review:flag");
    await fixture.svn(["revert", "--depth", "empty", "pending/child.txt"], { cwd: scope });
    await fixture.svn(["revert", "--depth", "empty", "pending"], { cwd: scope });
    await fixture.svn(["revert", "--depth", "empty", "offline.txt"], { cwd: scope });
    expect(await readFile(path.join(scope, "offline.txt"), "utf8")).toBe("base\n");
    const remaining = await statusEntries(fixture);
    expect(remaining.filter((entry) => entry.item !== "unversioned")).toEqual([]);
  }, 60_000);
});
