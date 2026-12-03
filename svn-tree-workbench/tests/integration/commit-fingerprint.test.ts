import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function run(command: string, args: string[], cwd?: string) {
  return execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 });
}

async function createFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-commit-fingerprint-"));
  temporaryRoots.push(root);
  const repository = path.join(root, "repository");
  const seed = path.join(root, "seed");
  const workingCopy = path.join(root, "working-copy");
  const scope = path.join(workingCopy, "trunk");
  await mkdir(path.join(seed, "trunk"), { recursive: true });
  await writeFile(path.join(seed, "trunk", "file.txt"), "alpha", "utf8");
  await run(svnadmin, ["create", repository]);
  const repositoryUrl = pathToFileURL(repository).href;
  await run(svn, ["import", seed, repositoryUrl, "-m", "Seed commit fingerprint fixture", "--non-interactive"]);
  await run(svn, ["checkout", repositoryUrl, workingCopy, "--non-interactive"]);
  return { workingCopy, scope, service: new SvnService(new SvnRunner(svn)) };
}

async function revision(target: string): Promise<number> {
  return Number((await run(svn, ["info", "--show-item", "revision", target, "--non-interactive"])).stdout.trim());
}

describe.skipIf(!toolsAvailable)("Commit fingerprint in an isolated SVN working copy", () => {
  it("adds required scheduled parent directories when only a new child is selected", async () => {
    const { scope, service } = await createFixture();
    const directory = path.join(scope, "Source", "Public", "Audio");
    const file = path.join(directory, "ExampleAudioSubsystem.h");
    await mkdir(directory, { recursive: true });
    await writeFile(file, "#pragma once\n", "utf8");
    await run(svn, ["add", path.join(scope, "Source"), "--non-interactive"], scope);

    const preview = await service.previewCommit(
      "session",
      scope,
      ["Source/Public/Audio/ExampleAudioSubsystem.h"],
      "Commit a new file with its required parents",
    );

    expect(preview.paths).toEqual([
      "Source",
      "Source/Public",
      "Source/Public/Audio",
      "Source/Public/Audio/ExampleAudioSubsystem.h",
    ]);
    await expect(service.executeCommit("session", preview.previewId)).resolves.toMatchObject({ revision: 2 });
    expect(await revision(file)).toBe(2);
  }, 60_000);

  it("commits after a same-byte rewrite with a different mtime", async () => {
    const { scope, service } = await createFixture();
    const file = path.join(scope, "file.txt");
    await writeFile(file, "alpha revised", "utf8");
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Same-byte rewrite accepted");
    const reviewedBytes = await readFile(file);
    const beforeRewrite = await stat(file);
    await writeFile(file, reviewedBytes);
    const changedTime = new Date(beforeRewrite.mtimeMs + 4_000);
    await utimes(file, changedTime, changedTime);

    const result = await service.executeCommit("session", preview.previewId);

    expect(result.revision).toBe(2);
    expect(await revision(file)).toBe(2);
  }, 60_000);

  it("rejects a same-length content change without calling svn commit", async () => {
    const { scope, service } = await createFixture();
    const file = path.join(scope, "file.txt");
    await writeFile(file, "alpha revised", "utf8");
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Content change rejected");
    await writeFile(file, "bravo revised", "utf8");

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);

    expect(await revision(scope)).toBe(1);
    expect((service as unknown as { commitPreviews: Map<string, unknown>; activeWrites: Set<string> }).commitPreviews).toHaveLength(0);
    expect((service as unknown as { commitPreviews: Map<string, unknown>; activeWrites: Set<string> }).activeWrites).toHaveLength(0);
  }, 60_000);

  it("rejects a selected directory mtime change", async () => {
    const { scope, service } = await createFixture();
    const directory = path.join(scope, "added-directory");
    await mkdir(directory);
    await run(svn, ["add", directory, "--non-interactive"], scope);
    const preview = await service.previewCommit("session", scope, ["added-directory"], "Directory change rejected");
    const beforeChange = await stat(directory);
    const changedTime = new Date(beforeChange.mtimeMs + 4_000);
    await utimes(directory, changedTime, changedTime);

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);

    expect(await revision(scope)).toBe(1);
  }, 60_000);
});
