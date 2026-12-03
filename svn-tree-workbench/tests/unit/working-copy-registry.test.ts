import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { WorkingCopyInfo } from "../../server/src/types.js";
import {
  WorkingCopyRegistryStore,
  workingCopyRegistryId,
} from "../../server/src/working-copy-registry.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

async function fixtureRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryPaths.push(root);
  return root;
}

function info(
  workingCopyRoot: string,
  options: Partial<WorkingCopyInfo> = {},
): WorkingCopyInfo {
  return {
    scopePath: workingCopyRoot,
    workingCopyRoot,
    repositoryRoot: "svn://example.test/project",
    repositoryUrl: "svn://example.test/project/trunk",
    repositoryUuid: "shared-repository-uuid",
    revision: 7,
    ...options,
  };
}

describe("working-copy registry", () => {
  it("uses the local working-copy root as identity instead of repository identity", async () => {
    const root = await fixtureRoot("svn-tree-registry-identity-");
    const firstRoot = path.join(root, "first-copy");
    const secondRoot = path.join(root, "second-copy");
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)]);
    const store = new WorkingCopyRegistryStore(path.join(root, "state"));

    const first = await store.register(info(firstRoot));
    const second = await store.register(info(secondRoot));
    const entries = await store.list();

    expect(entries).toHaveLength(2);
    expect(first.id).not.toBe(second.id);
    expect(first.repositoryUuid).toBe(second.repositoryUuid);
    expect(first.repositoryUrl).toBe(second.repositoryUrl);
  });

  it("deduplicates repeated host-approved scopes within one local working copy", async () => {
    const root = await fixtureRoot("svn-tree-registry-dedupe-");
    const workingCopyRoot = path.join(root, "working-copy");
    const nestedScope = path.join(workingCopyRoot, "Source", "Audio");
    await mkdir(nestedScope, { recursive: true });
    const store = new WorkingCopyRegistryStore(path.join(root, "state"));

    const first = await store.register(info(`${workingCopyRoot}${path.sep}`));
    const second = await store.register(info(workingCopyRoot, { scopePath: nestedScope, revision: 8 }));

    expect(second.id).toBe(first.id);
    expect(second.scopePath).toBe(path.normalize(nestedScope));
    expect(await store.list()).toEqual([second]);
  });

  it("keeps user metadata while refreshing last-known repository identity", async () => {
    const root = await fixtureRoot("svn-tree-registry-metadata-");
    const workingCopyRoot = path.join(root, "working-copy");
    await mkdir(workingCopyRoot);
    const store = new WorkingCopyRegistryStore(path.join(root, "state"));

    const registered = await store.register(info(workingCopyRoot));
    await store.update(registered.id, { label: "Audio Main", pinned: true });
    const refreshed = await store.register(info(workingCopyRoot, {
      repositoryRoot: "svn://new.example.test/project",
      repositoryUrl: "svn://new.example.test/project/branches/audio",
      revision: 9,
    }));

    expect(refreshed).toMatchObject({
      id: registered.id,
      label: "Audio Main",
      pinned: true,
      repositoryRoot: "svn://new.example.test/project",
      repositoryUrl: "svn://new.example.test/project/branches/audio",
    });
    expect(refreshed.createdAt).toBe(registered.createdAt);
  });

  it("strips URL userinfo and never restores unknown secret-shaped fields", async () => {
    const root = await fixtureRoot("svn-tree-registry-secrets-");
    const workingCopyRoot = path.join(root, "working-copy");
    const directory = path.join(root, "state");
    await mkdir(workingCopyRoot);
    const id = workingCopyRegistryId(workingCopyRoot);
    await mkdir(directory);
    await writeFile(path.join(directory, `${id}.json`), JSON.stringify({
      id,
      label: "Working Copy",
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://user:password@example.test/project",
      repositoryUrl: "https://token@example.test/project/trunk",
      repositoryUuid: "uuid",
      pinned: false,
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
      token: "must-not-survive",
      password: "must-not-survive",
    }));
    const store = new WorkingCopyRegistryStore(directory);

    const [entry] = await store.list();
    if (!entry) throw new Error("Expected the sanitized registry entry.");
    expect(entry.repositoryRoot).toBe("svn://example.test/project");
    expect(entry.repositoryUrl).toBe("https://example.test/project/trunk");
    expect(entry).not.toHaveProperty("token");
    expect(entry).not.toHaveProperty("password");

    await store.update(id, { pinned: true });
    const persisted = await readFile(path.join(directory, `${id}.json`), "utf8");
    expect(persisted).not.toContain("must-not-survive");
  });

  it("forgets only registry metadata and leaves the working copy untouched", async () => {
    const root = await fixtureRoot("svn-tree-registry-forget-");
    const workingCopyRoot = path.join(root, "working-copy");
    const sentinel = path.join(workingCopyRoot, "unversioned-sentinel.txt");
    await mkdir(path.join(workingCopyRoot, ".svn"), { recursive: true });
    await writeFile(sentinel, "keep me", "utf8");
    const store = new WorkingCopyRegistryStore(path.join(root, "state"));
    const registered = await store.register(info(workingCopyRoot));

    expect(await store.forget(registered.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await readFile(sentinel, "utf8")).toBe("keep me");
    expect((await stat(path.join(workingCopyRoot, ".svn"))).isDirectory()).toBe(true);
  });

  it("persists metadata updates and forgets across independent store instances", async () => {
    const root = await fixtureRoot("svn-tree-registry-restart-");
    const workingCopyRoot = path.join(root, "working-copy");
    const directory = path.join(root, "state");
    const sentinel = path.join(workingCopyRoot, "local-only.txt");
    await mkdir(workingCopyRoot);
    await writeFile(sentinel, "survives registry restarts", "utf8");

    const firstProcess = new WorkingCopyRegistryStore(directory);
    const registered = await firstProcess.register(info(workingCopyRoot));
    const updated = await firstProcess.update(registered.id, {
      label: "Persistent working copy",
      pinned: true,
    });

    const secondProcess = new WorkingCopyRegistryStore(directory);
    expect(await secondProcess.get(registered.id)).toEqual(updated);
    expect(await secondProcess.list()).toEqual([updated]);
    expect(await secondProcess.forget(registered.id)).toBe(true);

    const thirdProcess = new WorkingCopyRegistryStore(directory);
    expect(await thirdProcess.get(registered.id)).toBeUndefined();
    expect(await thirdProcess.list()).toEqual([]);
    expect(await readFile(sentinel, "utf8")).toBe("survives registry restarts");
  });

  it("serializes read-modify-write metadata updates across store instances", async () => {
    const root = await fixtureRoot("svn-tree-registry-concurrent-");
    const workingCopyRoot = path.join(root, "working-copy");
    const directory = path.join(root, "state");
    await mkdir(workingCopyRoot);
    const firstProcess = new WorkingCopyRegistryStore(directory);
    const secondProcess = new WorkingCopyRegistryStore(directory);
    const registered = await firstProcess.register(info(workingCopyRoot));

    await Promise.all([
      firstProcess.update(registered.id, { label: "Shared label" }),
      secondProcess.update(registered.id, { pinned: true }),
    ]);

    expect(await new WorkingCopyRegistryStore(directory).get(registered.id)).toMatchObject({
      label: "Shared label",
      pinned: true,
    });
  });

  it("rejects invalid rename input without resetting existing metadata", async () => {
    const root = await fixtureRoot("svn-tree-registry-label-");
    const workingCopyRoot = path.join(root, "working-copy");
    await mkdir(workingCopyRoot);
    const store = new WorkingCopyRegistryStore(path.join(root, "state"));
    const registered = await store.register(info(workingCopyRoot));
    await store.update(registered.id, { label: "Keep this name" });

    await expect(store.update(registered.id, { label: "   " })).rejects.toThrow(/label is invalid/i);
    await expect(store.update(registered.id, { label: "x".repeat(121) })).rejects.toThrow(/label is invalid/i);
    await expect(store.update(registered.id, { label: "line\nbreak" })).rejects.toThrow(/label is invalid/i);
    expect(await store.get(registered.id)).toMatchObject({ label: "Keep this name" });
  });

  it("recovers the newest interrupted replacement backup before reading", async () => {
    const root = await fixtureRoot("svn-tree-registry-recovery-");
    const workingCopyRoot = path.join(root, "working-copy");
    const directory = path.join(root, "state");
    await mkdir(workingCopyRoot);
    const store = new WorkingCopyRegistryStore(directory);
    const registered = await store.register(info(workingCopyRoot));
    const target = path.join(directory, `${registered.id}.json`);
    const backup = path.join(directory, `.${registered.id}.${process.pid}.recovery-fixture.bak`);
    await rename(target, backup);

    expect(await new WorkingCopyRegistryStore(directory).get(registered.id)).toEqual(registered);
    expect(await stat(target)).toBeDefined();
    await expect(stat(backup)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rolls back a prepared relink and restores an existing target entry", async () => {
    const root = await fixtureRoot("svn-tree-registry-relink-rollback-");
    const previousRoot = path.join(root, "previous-copy");
    const nextRoot = path.join(root, "existing-next-copy");
    const directory = path.join(root, "state");
    await Promise.all([mkdir(previousRoot), mkdir(nextRoot)]);
    const store = new WorkingCopyRegistryStore(directory);
    const previous = await store.register(info(previousRoot));
    const preservedPrevious = await store.update(previous.id, {
      label: "Previous metadata",
      pinned: true,
    });
    const existingNext = await store.register(info(nextRoot, {
      repositoryUrl: "svn://example.test/project/branches/existing",
    }));
    const transactionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const previousBackup =
      `.relink-${transactionId}.${previous.id}.previous.bak`;
    const nextBackup =
      `.relink-${transactionId}.${existingNext.id}.next.bak`;
    await rename(
      path.join(directory, `${previous.id}.json`),
      path.join(directory, previousBackup),
    );
    await rename(
      path.join(directory, `${existingNext.id}.json`),
      path.join(directory, nextBackup),
    );
    await writeFile(
      path.join(directory, `${existingNext.id}.json`),
      `${JSON.stringify({
        ...existingNext,
        label: preservedPrevious.label,
        pinned: preservedPrevious.pinned,
        repositoryUrl: "svn://example.test/project/branches/relinked",
      }, null, 2)}\n`,
      "utf8",
    );
    const marker = path.join(directory, `.relink-${transactionId}.prepared.json`);
    await writeFile(marker, `${JSON.stringify({
      version: 1,
      transactionId,
      previousId: previous.id,
      nextId: existingNext.id,
      previousBackup,
      nextBackup,
    })}\n`, "utf8");

    const recovered = await new WorkingCopyRegistryStore(directory).list();

    expect(recovered).toHaveLength(2);
    expect(recovered).toEqual(expect.arrayContaining([preservedPrevious, existingNext]));
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(directory, previousBackup))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(directory, nextBackup))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("finalizes a committed relink and keeps only the replacement entry", async () => {
    const root = await fixtureRoot("svn-tree-registry-relink-finalize-");
    const previousRoot = path.join(root, "previous-copy");
    const nextRoot = path.join(root, "replacement-copy");
    const directory = path.join(root, "state");
    await Promise.all([mkdir(previousRoot), mkdir(nextRoot)]);
    const store = new WorkingCopyRegistryStore(directory);
    const previous = await store.register(info(previousRoot));
    const preservedPrevious = await store.update(previous.id, {
      label: "Relinked metadata",
      pinned: true,
    });
    const stagedNext = await store.register(info(nextRoot, {
      repositoryUrl: "svn://example.test/project/branches/replacement",
    }));
    const replacement = {
      ...stagedNext,
      label: preservedPrevious.label,
      pinned: preservedPrevious.pinned,
    };
    await store.forget(stagedNext.id);
    const transactionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const previousBackup =
      `.relink-${transactionId}.${previous.id}.previous.bak`;
    await rename(
      path.join(directory, `${previous.id}.json`),
      path.join(directory, previousBackup),
    );
    await writeFile(
      path.join(directory, `${replacement.id}.json`),
      `${JSON.stringify(replacement, null, 2)}\n`,
      "utf8",
    );
    const marker = path.join(directory, `.relink-${transactionId}.committed.json`);
    await writeFile(marker, `${JSON.stringify({
      version: 1,
      transactionId,
      previousId: previous.id,
      nextId: replacement.id,
      previousBackup,
    })}\n`, "utf8");

    expect(await new WorkingCopyRegistryStore(directory).list()).toEqual([replacement]);
    await expect(stat(path.join(directory, `${previous.id}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(path.join(directory, previousBackup))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("ignores malformed and identity-mismatched registry files", async () => {
    const root = await fixtureRoot("svn-tree-registry-invalid-");
    const directory = path.join(root, "state");
    const validRoot = path.join(root, "working-copy");
    await mkdir(directory);
    await mkdir(validRoot);
    await writeFile(path.join(directory, "wc_000000000000000000000000.json"), "not-json", "utf8");
    await writeFile(path.join(directory, "wc_111111111111111111111111.json"), JSON.stringify({
      id: "wc_111111111111111111111111",
      label: "Forged",
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      pinned: false,
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
    }));
    const escapedId = workingCopyRegistryId(validRoot);
    await writeFile(path.join(directory, `${escapedId}.json`), JSON.stringify({
      id: escapedId,
      label: "Escaped scope",
      scopePath: path.dirname(validRoot),
      workingCopyRoot: validRoot,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      pinned: false,
      createdAt: new Date().toISOString(),
      lastOpenedAt: new Date().toISOString(),
    }));

    expect(await new WorkingCopyRegistryStore(directory).list()).toEqual([]);
  });
});
