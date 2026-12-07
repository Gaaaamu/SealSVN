import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("extended SVN operation previews in an isolated repository", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let trunkUrl = "";
  let workingCopy = "";
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-extended-e2e-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "workbench checkout 中文");

    await mkdir(path.join(seed, "trunk", "assets"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "lock.txt"), "lockable\n", "utf8");
    await writeFile(path.join(seed, "trunk", "revert.txt"), "pristine content\n", "utf8");
    await writeFile(path.join(seed, "trunk", "conflict.txt"), "base version\n", "utf8");
    await writeFile(path.join(seed, "trunk", "assets", "tracked.txt"), "tracked\n", "utf8");

    await run(svnadmin, ["create", repository]);
    repositoryUrl = pathToFileURL(repository).href;
    trunkUrl = `${repositoryUrl}/trunk`;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed extended operation fixtures", "--non-interactive"]);
    service = new SvnService(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("checks out to an explicit absolute destination and consumes its preview once", async () => {
    expect(path.isAbsolute(workingCopy)).toBe(true);

    const preview = await service.previewOperation("checkout-session", temporaryRoot, undefined, {
      kind: "checkout",
      repositoryUrl: trunkUrl,
      destination: workingCopy,
      revision: "HEAD",
      depth: "infinity",
    });

    expect(preview).toMatchObject({ kind: "checkout", paths: [workingCopy] });
    expect(preview.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "revision", label: "Revision", value: "HEAD (resolved after confirmation)" }),
      expect.objectContaining({ id: "depth", label: "Depth", value: "infinity" }),
      expect.objectContaining({ id: "remote-validation", label: "Remote validation", value: "Runs after final confirmation", tone: "warning" }),
    ]));

    const result = await service.executeOperation("checkout-session", preview.previewId);
    expect(result.kind).toBe("checkout");
    expect(await readFile(path.join(workingCopy, "revert.txt"), "utf8")).toBe("pristine content\n");
    expect((await service.info(workingCopy)).repositoryUrl).toBe(trunkUrl);

    await expect(service.executeOperation("checkout-session", preview.previewId))
      .rejects.toThrow(/invalid or has already been used/i);
  }, 60_000);

  it("reports a lock held by another user even when the local file has uncommitted changes", async () => {
    const otherWorkingCopy = path.join(temporaryRoot, "other-user-checkout");
    await run(svn, ["checkout", trunkUrl, otherWorkingCopy, "--non-interactive"]);
    const target = path.join(otherWorkingCopy, "lock.txt");
    await run(svn, ["lock", target, "--username", "qa_lock_owner", "-m", "Asset editing", "--non-interactive"]);
    await writeFile(path.join(workingCopy, "lock.txt"), "local uncommitted changes\n", "utf8");
    const local = await service.status(workingCopy);
    expect(local.items.find((item) => item.path === "lock.txt")).toMatchObject({ itemStatus: "modified" });
    expect(local.items.find((item) => item.path === "lock.txt")?.lock).toBeUndefined();
    const remote = await service.repositoryStatus(workingCopy);
    expect(remote.groups[0]?.items.find((item) => item.path === "lock.txt"))
      .toMatchObject({ itemStatus: "modified", repositoryLock: { owner: "qa_lock_owner", comment: "Asset editing" }, outOfDate: false });
    await expect(service.previewOperation("other-lock-session", temporaryRoot, workingCopy, { kind: "lock", paths: ["lock.txt"] }))
      .rejects.toMatchObject({ code: "SVN_LOCK_ALREADY_HELD", args: { owners: "qa_lock_owner" } });
    await run(svn, ["unlock", target, "--username", "qa_lock_owner", "--non-interactive"]);
    await writeFile(path.join(workingCopy, "lock.txt"), "lockable\n", "utf8");
  });

  it("locks and unlocks a versioned file without stealing or breaking locks", async () => {
    const lockPreview = await service.previewOperation("lock-session", temporaryRoot, workingCopy, {
      kind: "lock",
      paths: ["lock.txt"],
      message: "Extended operation integration test",
    });
    const lockResult = await service.executeOperation("lock-session", lockPreview.previewId);
    expect(lockResult).toMatchObject({ kind: "lock", paths: ["lock.txt"] });

    const lockedInfo = await run(svn, ["info", "--xml", "--non-interactive", "--", path.join(workingCopy, "lock.txt")], workingCopy);
    expect(lockedInfo.stdout).toContain("<lock>");
    expect(lockedInfo.stdout).toContain("Extended operation integration test");
    await expect(service.executeOperation("lock-session", lockPreview.previewId))
      .rejects.toThrow(/invalid or has already been used/i);

    const unlockPreview = await service.previewOperation("unlock-session", temporaryRoot, workingCopy, {
      kind: "unlock",
      paths: ["lock.txt"],
    });
    const unlockResult = await service.executeOperation("unlock-session", unlockPreview.previewId);
    expect(unlockResult).toMatchObject({ kind: "unlock", paths: ["lock.txt"] });

    const unlockedInfo = await run(svn, ["info", "--xml", "--non-interactive", "--", path.join(workingCopy, "lock.txt")], workingCopy);
    expect(unlockedInfo.stdout).not.toContain("<lock>");
    await expect(service.previewOperation("unlock-again", temporaryRoot, workingCopy, {
      kind: "unlock",
      paths: ["lock.txt"],
    })).rejects.toThrow(/does not own a lock/i);
  }, 60_000);

  it("runs plain cleanup without removing unversioned files", async () => {
    const unversionedPath = path.join(workingCopy, "cleanup-kept.txt");
    await writeFile(unversionedPath, "must survive cleanup\n", "utf8");

    const preview = await service.previewOperation("cleanup-session", temporaryRoot, workingCopy, { kind: "cleanup" });
    expect(preview).toMatchObject({ kind: "cleanup", paths: [workingCopy] });
    const result = await service.executeOperation("cleanup-session", preview.previewId);
    expect(result.kind).toBe("cleanup");
    expect(await readFile(unversionedPath, "utf8")).toBe("must survive cleanup\n");
    expect((await service.status(workingCopy)).items.find((item) => item.path === "cleanup-kept.txt")?.itemStatus)
      .toBe("unversioned");
  }, 60_000);

  it("reverts exact modified and added paths, retaining the added local file, and consumes its preview once", async () => {
    const revertPath = path.join(workingCopy, "revert.txt");
    const addedPath = path.join(workingCopy, "scheduled-revert.txt");
    await writeFile(revertPath, "local content that must be discarded\n", "utf8");
    await writeFile(addedPath, "keep this local file\n", "utf8");
    await run(svn, ["add", "--non-interactive", "--", addedPath], workingCopy);

    const preview = await service.previewOperation("revert-session", temporaryRoot, workingCopy, {
      kind: "revert",
      paths: ["revert.txt", "scheduled-revert.txt"],
    });
    expect(preview).toMatchObject({ kind: "revert", paths: ["revert.txt", "scheduled-revert.txt"] });
    const result = await service.executeOperation("revert-session", preview.previewId);
    expect(result).toMatchObject({ kind: "revert", paths: ["revert.txt", "scheduled-revert.txt"] });
    expect(await readFile(revertPath, "utf8")).toBe("pristine content\n");
    expect(await readFile(addedPath, "utf8")).toBe("keep this local file\n");
    const status = await service.status(workingCopy);
    expect(status.items.some((item) => item.path === "revert.txt")).toBe(false);
    expect(status.items.find((item) => item.path === "scheduled-revert.txt")?.itemStatus).toBe("unversioned");

    await expect(service.executeOperation("revert-session", preview.previewId))
      .rejects.toThrow(/invalid or has already been used/i);
  }, 60_000);

  it("adds an exact svn:ignore pattern while retaining the unversioned file", async () => {
    const ignoredPath = path.join(workingCopy, "assets", "generated.cache");
    await writeFile(ignoredPath, "generated but retained\n", "utf8");

    const preview = await service.previewOperation("ignore-session", temporaryRoot, workingCopy, {
      kind: "ignore",
      paths: ["assets/generated.cache"],
      mode: "exact",
    });
    expect(preview).toMatchObject({ kind: "ignore", paths: ["assets/generated.cache"] });
    const result = await service.executeOperation("ignore-session", preview.previewId);
    expect(result).toMatchObject({ kind: "ignore", paths: ["assets/generated.cache"] });

    const property = await run(
      svn,
      ["propget", "svn:ignore", "--non-interactive", "--", path.join(workingCopy, "assets")],
      workingCopy,
    );
    expect(property.stdout.split(/\r?\n/)).toContain("generated.cache");
    expect(await readFile(ignoredPath, "utf8")).toBe("generated but retained\n");
    expect((await service.status(workingCopy)).items.some((item) => item.path === "assets/generated.cache")).toBe(false);
  }, 60_000);

  it("adds an extension svn:ignore pattern while retaining matching local files", async () => {
    const firstPath = path.join(workingCopy, "generated-one.tmp");
    const secondPath = path.join(workingCopy, "generated-two.tmp");
    await writeFile(firstPath, "first generated file\n", "utf8");
    await writeFile(secondPath, "second generated file\n", "utf8");

    const preview = await service.previewOperation("ignore-extension-session", temporaryRoot, workingCopy, {
      kind: "ignore",
      paths: ["generated-one.tmp"],
      mode: "extension",
    });
    expect(preview.details.some((detail) => detail.value === "*.tmp" && detail.tone === "warning")).toBe(true);
    await service.executeOperation("ignore-extension-session", preview.previewId);

    const property = await run(svn, ["propget", "svn:ignore", "--non-interactive", "--", workingCopy], workingCopy);
    expect(property.stdout.split(/\r?\n/)).toContain("*.tmp");
    expect(await readFile(firstPath, "utf8")).toContain("first generated");
    expect(await readFile(secondPath, "utf8")).toContain("second generated");
    const status = await service.status(workingCopy);
    expect(status.items.some((item) => item.path.endsWith(".tmp"))).toBe(false);
  }, 60_000);

  it("resolves a real text conflict through preview and execute", async () => {
    const otherWorkingCopy = path.join(temporaryRoot, "incoming-author");
    await run(svn, ["checkout", trunkUrl, otherWorkingCopy, "--non-interactive"]);
    await writeFile(path.join(otherWorkingCopy, "conflict.txt"), "incoming version\n", "utf8");
    await run(svn, ["commit", path.join(otherWorkingCopy, "conflict.txt"), "-m", "Create incoming conflict side", "--non-interactive"], otherWorkingCopy);

    const conflictedPath = path.join(workingCopy, "conflict.txt");
    await writeFile(conflictedPath, "local version\n", "utf8");
    await run(svn, ["update", "--non-interactive", "--", conflictedPath], workingCopy);

    let snapshot = await service.status(workingCopy);
    expect(snapshot.items.find((item) => item.path === "conflict.txt")?.itemStatus).toBe("conflicted");

    const preview = await service.previewOperation("resolve-session", temporaryRoot, workingCopy, {
      kind: "resolve",
      paths: ["conflict.txt"],
      accept: "working",
    });
    expect(preview).toMatchObject({ kind: "resolve", paths: ["conflict.txt"], plan: { risks: [], confirmationTier: "in-task" } });
    const result = await service.executeOperation("resolve-session", preview.previewId);
    expect(result).toMatchObject({ kind: "resolve", paths: ["conflict.txt"] });

    snapshot = await service.status(workingCopy);
    const resolved = snapshot.items.find((item) => item.path === "conflict.txt");
    expect(resolved?.itemStatus).toBe("modified");
    expect(resolved?.propertyStatus).not.toBe("conflicted");
    expect(resolved?.treeConflicted).toBe(false);
    expect(await readFile(conflictedPath, "utf8")).toContain("<<<<<<<");
  }, 60_000);

  const commitFromAnotherCheckout = async (name: string, files: Record<string, string>) => {
    const author = path.join(temporaryRoot, `${name}-author`);
    await run(svn, ["checkout", trunkUrl, author, "--non-interactive"]);
    for (const [relative, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(author, relative)), { recursive: true });
      await writeFile(path.join(author, relative), content, "utf8");
    }
    const top = path.join(author, Object.keys(files)[0]!.split("/")[0]!);
    await run(svn, ["add", "--non-interactive", "--", top], author);
    await run(svn, ["commit", "-m", `Add ${name}`, "--non-interactive", "--", top], author);
  };
  const itemStatus = async (itemPath: string) =>
    (await service.status(workingCopy)).items.find((item) => item.path === itemPath);

  it("takes an incoming directory over an unversioned local one and keeps every local file", async () => {
    const localDirectory = path.join(workingCopy, "tree-merge");
    await mkdir(localDirectory, { recursive: true });
    await writeFile(path.join(localDirectory, "local-only.txt"), "local\n", "utf8");
    await writeFile(path.join(localDirectory, "shared.txt"), "local shared\n", "utf8");
    await writeFile(path.join(localDirectory, "same.txt"), "same\n", "utf8");
    await commitFromAnotherCheckout("tree-merge", {
      "tree-merge/incoming.txt": "incoming\n",
      "tree-merge/shared.txt": "incoming shared\n",
      "tree-merge/same.txt": "same\n",
    });

    // A plain svn update stops at the unversioned directory.
    await run(svn, ["update", "--non-interactive", "--", localDirectory], workingCopy);
    expect(await itemStatus("tree-merge")).toMatchObject({ treeConflicted: true });

    const preview = await service.previewOperation("merge-directories-session", temporaryRoot, workingCopy, {
      kind: "resolve",
      paths: ["tree-merge"],
      accept: "merge-directories",
    });
    expect(preview).toMatchObject({
      kind: "resolve",
      paths: ["tree-merge"],
      details: expect.arrayContaining([expect.objectContaining({ value: "merge-directories" })]),
      plan: { risks: [], confirmationTier: "in-task" },
    });
    await expect(service.executeOperation("merge-directories-session", preview.previewId)).resolves.toMatchObject({
      kind: "resolve",
      paths: ["tree-merge"],
    });

    expect(await readFile(path.join(localDirectory, "local-only.txt"), "utf8")).toBe("local\n");
    expect(await readFile(path.join(localDirectory, "shared.txt"), "utf8")).toBe("local shared\n");
    expect(await readFile(path.join(localDirectory, "incoming.txt"), "utf8")).toBe("incoming\n");
    expect(await itemStatus("tree-merge")).toBeUndefined();
    expect(await itemStatus("tree-merge/shared.txt")).toMatchObject({ itemStatus: "modified" });
    expect(await itemStatus("tree-merge/same.txt")).toBeUndefined();
    expect(await itemStatus("tree-merge/local-only.txt")).toMatchObject({ itemStatus: "unversioned" });
    const leftovers = (await readdir(workingCopy)).filter((name) => name.startsWith(".sealsvn-kept-"));
    expect(leftovers).toEqual([]);
  }, 60_000);

  it("takes an incoming file over an unversioned local file without overwriting it", async () => {
    const localFile = path.join(workingCopy, "obstructed.bin");
    await writeFile(localFile, "local bytes\n", "utf8");
    await commitFromAnotherCheckout("obstructed", { "obstructed.bin": "incoming bytes\n" });
    await run(svn, ["update", "--non-interactive", "--", localFile], workingCopy);
    expect(await itemStatus("obstructed.bin")).toMatchObject({ treeConflicted: true });

    const preview = await service.previewOperation("take-incoming-file", temporaryRoot, workingCopy, {
      kind: "resolve",
      paths: ["obstructed.bin"],
      accept: "merge-directories",
    });
    await service.executeOperation("take-incoming-file", preview.previewId);

    expect(await readFile(localFile, "utf8")).toBe("local bytes\n");
    expect(await itemStatus("obstructed.bin")).toMatchObject({ itemStatus: "modified", treeConflicted: false });
  }, 60_000);

  it("updates over unversioned local items without a conflict and keeps their content", async () => {
    await mkdir(path.join(workingCopy, "taken-over"), { recursive: true });
    await writeFile(path.join(workingCopy, "taken-over", "differs.txt"), "local version\n", "utf8");
    await writeFile(path.join(workingCopy, "taken-over", "same.txt"), "same\n", "utf8");
    await commitFromAnotherCheckout("taken-over", {
      "taken-over/differs.txt": "incoming version\n",
      "taken-over/same.txt": "same\n",
      "taken-over/new.txt": "new\n",
    });

    const preview = await service.previewOperation("update-over-unversioned", temporaryRoot, workingCopy, {
      kind: "update",
      revision: "HEAD",
      depth: "working",
    });
    await service.executeOperation("update-over-unversioned", preview.previewId);

    expect((await service.status(workingCopy)).items.filter((item) => item.treeConflicted)).toEqual([]);
    expect(await readFile(path.join(workingCopy, "taken-over", "differs.txt"), "utf8")).toBe("local version\n");
    expect(await readFile(path.join(workingCopy, "taken-over", "new.txt"), "utf8")).toBe("new\n");
    expect(await itemStatus("taken-over/differs.txt")).toMatchObject({ itemStatus: "modified" });
    expect(await itemStatus("taken-over/same.txt")).toBeUndefined();
  }, 60_000);
});
