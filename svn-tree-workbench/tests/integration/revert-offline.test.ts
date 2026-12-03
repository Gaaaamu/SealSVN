import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

// reverting restores pristine content from the working copy's own
// pristine store, so the whole chain — preview, precondition hash, and execute
// — must keep working when the repository itself is unreachable. The S1 probe
// pinned the command layer; this suite pins the real preview/execute service
// chain that the UI actually calls.

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-revert-offline-", seedFiles });
  fixtures.push(fixture);
  return {
    fixture,
    scope: fixture.workingCopy,
    base: fixture.root,
    service: new SvnService(new SvnRunner(svn)),
  };
}

async function pathExists(candidate: string): Promise<boolean> {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

/** Moves the repository aside so every remote URL stops resolving. */
async function takeRepositoryOffline(fixture: IsolatedSvnFixture): Promise<void> {
  await rename(fixture.repositoryPath, path.join(fixture.root, "repository-offline"));
}

describe.skipIf(!toolsAvailable)("Revert without a reachable repository", () => {
  it("previews and reverts modified, added, and deleted paths while the repository is offline", async () => {
    const { fixture, scope, base, service } = await createFixture({
      "modified.txt": "pristine\n",
      "removed.txt": "pristine\n",
      "kept.txt": "pristine\n",
    });
    await writeFile(path.join(scope, "modified.txt"), "pristine\nlocal edit\n", "utf8");
    await writeFile(path.join(scope, "added.txt"), "scheduled for addition\n", "utf8");
    await fixture.svn(["add", "added.txt"], { cwd: scope });
    await fixture.svn(["rm", "removed.txt", "--quiet"], { cwd: scope });

    await takeRepositoryOffline(fixture);
    // The repository URL is genuinely dead, not merely unconfigured.
    expect(await pathExists(fixture.repositoryPath)).toBe(false);

    const preview = await service.previewOperation("revert-offline-session", base, scope, {
      kind: "revert",
      paths: ["modified.txt", "added.txt", "removed.txt"],
    });
    expect(preview.kind).toBe("revert");
    expect(preview.paths).toEqual(["added.txt", "modified.txt", "removed.txt"]);
    expect(preview.plan?.confirmationTier).toBe("consequence");
    expect(preview.plan?.effects).toEqual(expect.arrayContaining([
      { target: "modified.txt", kind: "content-write", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["content"], localFile: "restored-from-base" } },
      { target: "added.txt", kind: "schedule-add", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-add"], localFile: "kept-unversioned" } },
      { target: "removed.txt", kind: "structure", scope: "working-copy", appliesTo: "node",
        revert: { aspects: ["schedule-delete"], localFile: "restored-from-base" } },
    ]));

    const result = await service.executeOperation("revert-offline-session", preview.previewId);
    expect(result).toMatchObject({ kind: "revert", paths: preview.paths });
    expect(result.outcome).toEqual({
      planId: preview.previewId,
      commandState: "succeeded",
      verificationState: "complete",
      completedTargets: preview.paths,
      unresolvedTargets: [],
    });

    expect(await readFile(path.join(scope, "modified.txt"), "utf8")).toBe("pristine\n");
    expect(await readFile(path.join(scope, "removed.txt"), "utf8")).toBe("pristine\n");
    // A plain addition keeps the local file as an unversioned leftover.
    expect(await readFile(path.join(scope, "added.txt"), "utf8")).toBe("scheduled for addition\n");
    const status = await service.status(scope);
    expect(status.items.map((item) => `${item.path}:${item.itemStatus}`).sort())
      .toEqual(["added.txt:unversioned"]);
  }, 120_000);

  it("never consults the repository while previewing a revert", async () => {
    const { fixture, scope, base } = await createFixture({ "modified.txt": "pristine\n" });
    await writeFile(path.join(scope, "modified.txt"), "pristine\nlocal edit\n", "utf8");

    // Record every argv the service builds. A remote-capable flag (`-r`,
    // `--show-updates`, a repository URL argument) would mean the local restore
    // secretly depends on the server being up.
    const realRunner = new SvnRunner(svn);
    const commands: readonly string[][] = [];
    const service = new SvnService({
      executable: realRunner.executable,
      async run(args, options = {}) {
        (commands as string[][]).push([...args]);
        return realRunner.run(args, options);
      },
    });

    await takeRepositoryOffline(fixture);
    const preview = await service.previewOperation("revert-offline-audit-session", base, scope, {
      kind: "revert",
      paths: ["modified.txt"],
    });
    const result = await service.executeOperation("revert-offline-audit-session", preview.previewId);

    expect(result.outcome?.commandState).toBe("succeeded");
    // Every command the chain runs is a local one; the exact count of identity
    // re-reads is an implementation detail, the local-only set is the contract.
    const localCommands = new Set(["info", "status", "diff", "revert"]);
    expect(commands.length).toBeGreaterThan(0);
    for (const args of commands) {
      expect(localCommands.has(args[0] ?? "")).toBe(true);
      expect(args).not.toContain("--show-updates");
      expect(args).not.toContain("-r");
      expect(args.join(" ")).not.toMatch(/file:\/\/|https?:\/\/|svn:\/\//u);
    }
    expect(commands.some((args) => args[0] === "revert")).toBe(true);
  }, 120_000);
});

describe("Revert offline guard", () => {
  it("still reports a missing working copy instead of silently succeeding offline", async () => {
    const { fixture, scope, base, service } = await createFixture({ "kept.txt": "pristine\n" });
    await rename(scope, path.join(fixture.root, "working-copy-gone"));
    await expect(service.previewOperation("revert-missing-scope", base, scope, {
      kind: "revert",
      paths: ["kept.txt"],
    })).rejects.toThrow();
  }, 60_000);
});
