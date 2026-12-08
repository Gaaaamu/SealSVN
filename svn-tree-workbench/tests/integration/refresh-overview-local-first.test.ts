import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import type { ConflictInventory, StatusSnapshot } from "../../server/src/types.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

const isRemoteStatus = (args: readonly string[]) => args[0] === "status" && args.includes("--show-updates");
const isLocalStatus = (args: readonly string[]) => args[0] === "status" && !args.includes("--show-updates");

/** Holds the remote `status -u` until the test releases it, like a slow server. */
class SlowRemoteRunner extends SvnRunner {
  remoteSignal: AbortSignal | undefined;
  remoteArgs: readonly string[] | undefined;
  remoteStarted = false;
  failLocal = false;
  /** Replaces the remote answer, like a server reply this client cannot use. */
  remoteStdout: string | undefined;
  private releaseRemote!: () => void;
  readonly remoteGate = new Promise<void>((resolve) => { this.releaseRemote = resolve; });

  release(): void {
    this.releaseRemote();
  }

  override async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    if (isLocalStatus(args) && this.failLocal) throw new Error("local scan failed");
    if (isRemoteStatus(args)) {
      this.remoteStarted = true;
      this.remoteSignal = options.signal;
      this.remoteArgs = args;
      await Promise.race([
        this.remoteGate,
        new Promise<void>((resolve) => options.signal?.addEventListener("abort", () => resolve(), { once: true })),
      ]);
      options.signal?.throwIfAborted();
      if (this.remoteStdout !== undefined) return { stdout: this.remoteStdout, stderr: "", exitCode: 0 } as SvnRunResult;
    }
    return super.run(args, options);
  }
}

describe.skipIf(!toolsAvailable)("Refresh shows local changes before the remote check", () => {
  let temporaryRoot = "";
  let workingCopy = "";
  let repositoryUrl = "";

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-refresh-local-first-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    workingCopy = path.join(temporaryRoot, "working copy");
    await mkdir(path.join(seed, "src"), { recursive: true });
    await writeFile(path.join(seed, "src", "main.txt"), "one\n", "utf8");
    await run(svnadmin, ["create", repository]);
    repositoryUrl = pathToFileURL(repository).href;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Initial import", "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, workingCopy, "--non-interactive"]);
    await appendFile(path.join(workingCopy, "src", "main.txt"), "two\n", "utf8");
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("hands over the local snapshot while the remote status is still running", async () => {
    const runner = new SlowRemoteRunner(svn);
    const service = new SvnService(runner);
    let local: StatusSnapshot | undefined;
    let resolveLocal!: () => void;
    const localSeen = new Promise<void>((resolve) => { resolveLocal = resolve; });
    let finished = false;

    const pending = service.refreshOverview(workingCopy, {}, undefined, undefined, {
      onLocal: (snapshot) => { local = snapshot; resolveLocal(); },
    }).finally(() => { finished = true; });

    await localSeen;
    expect(runner.remoteStarted).toBe(true);
    expect(finished).toBe(false);
    expect(local?.items).toEqual([expect.objectContaining({ path: "src/main.txt", itemStatus: "modified" })]);
    expect(local).not.toHaveProperty("tree");

    runner.release();
    const overview = await pending;
    expect(overview.local.snapshot).toBe(local);
    expect(overview.repository.state).toBe("complete");
    expect(overview.conflicts.state).toBe("complete");
  }, 60_000);

  it("hands over the conflict inventory before the remote status finishes", async () => {
    // A conflict made by another client, as when it is resolved or created outside SealSVN.
    const conflicted = path.join(temporaryRoot, "conflicted copy");
    const other = path.join(temporaryRoot, "other copy");
    await run(svn, ["checkout", repositoryUrl, conflicted, "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, other, "--non-interactive"]);
    await writeFile(path.join(other, "src", "main.txt"), "theirs\n", "utf8");
    await run(svn, ["commit", other, "-m", "Their change", "--non-interactive"]);
    await writeFile(path.join(conflicted, "src", "main.txt"), "mine\n", "utf8");
    await run(svn, ["update", conflicted, "--accept", "postpone", "--non-interactive"]);

    const runner = new SlowRemoteRunner(svn);
    const service = new SvnService(runner);
    let conflicts: ConflictInventory | undefined;
    let resolveConflicts!: () => void;
    const conflictsSeen = new Promise<void>((resolve) => { resolveConflicts = resolve; });
    let finished = false;
    const pending = service.refreshOverview(conflicted, {}, undefined, undefined, {
      onConflicts: (inventory) => { conflicts = inventory; resolveConflicts(); },
    }).finally(() => { finished = true; });

    await conflictsSeen;
    expect(finished).toBe(false);
    expect(conflicts).toMatchObject({ state: "complete", conflicts: [expect.objectContaining({ path: "src/main.txt" })] });
    // Incoming asks only for what changed or is locked, not for every clean file.
    expect(runner.remoteArgs).not.toContain("--verbose");

    // A repository answer that cannot be used fails Incoming only.
    runner.remoteStdout = "<status><target";
    runner.release();
    const overview = await pending;
    expect(overview.repository.state).toBe("failed");
    expect(overview.repository.issues).toEqual([expect.objectContaining({ component: "repository", ownerPath: "." })]);
    expect(overview.conflicts).toBe(conflicts);
    expect(overview.local.snapshot.items).toEqual(expect.arrayContaining([expect.objectContaining({ path: "src/main.txt" })]));
  }, 60_000);

  it("stops the remote status when the local scan fails", async () => {
    const runner = new SlowRemoteRunner(svn);
    runner.failLocal = true;
    const service = new SvnService(runner);

    await expect(service.refreshOverview(workingCopy)).rejects.toThrow("local scan failed");
    expect(runner.remoteSignal?.aborted).toBe(true);
  }, 60_000);
});
