import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runTargetedStatusScan } from "../../server/src/local-status-scan.js";
import type { RunSvnOptions, SvnRunnerClient, SvnRunResult } from "../../server/src/svn-runner.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

class FakeRunner implements SvnRunnerClient {
  readonly executable = "svn";
  readonly commands: string[][] = [];

  async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
    this.commands.push([...args]);
    return { stdout: "<status></status>", stderr: "" } as SvnRunResult;
  }
}

async function workingCopy(): Promise<WorkingCopyInfo> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-targeted-scan-"));
  temporaryRoots.push(root);
  await mkdir(path.join(root, ".svn"));
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "uuid",
    revision: 1,
  };
}

describe("targeted status scan", () => {
  it("reads each target and every ancestor up to the scope, nothing else", async () => {
    const info = await workingCopy();
    await mkdir(path.join(info.scopePath, "a", "b"), { recursive: true });
    const runner = new FakeRunner();
    const target = path.join(info.scopePath, "a", "b", "file.txt");

    await expect(runTargetedStatusScan(runner, info, [target])).resolves.toHaveLength(2);
    const [targetCommand, ancestorCommand] = runner.commands;
    expect(targetCommand).not.toContain("--depth");
    expect(targetCommand!.at(-1)).toBe(target);
    expect(ancestorCommand).toEqual(expect.arrayContaining(["--depth", "empty"]));
    expect(ancestorCommand!.slice(ancestorCommand!.indexOf("--") + 1).sort()).toEqual([
      info.scopePath,
      path.join(info.scopePath, "a"),
      path.join(info.scopePath, "a", "b"),
    ].sort());
  });

  it("leaves a path inside an external or nested checkout to the scope scan", async () => {
    const info = await workingCopy();
    await mkdir(path.join(info.scopePath, "vendor", ".svn"), { recursive: true });
    const runner = new FakeRunner();

    await expect(runTargetedStatusScan(runner, info, [path.join(info.scopePath, "vendor", "lib.c")]))
      .resolves.toBeUndefined();
    await expect(runTargetedStatusScan(runner, info, [path.join(info.scopePath, "vendor")]))
      .resolves.toBeUndefined();
    expect(runner.commands).toEqual([]);
  });

  it("leaves a default-depth read of the scope itself to the shared scope scan", async () => {
    const info = await workingCopy();
    const runner = new FakeRunner();

    await expect(runTargetedStatusScan(runner, info, [info.scopePath])).resolves.toBeUndefined();
    await expect(runTargetedStatusScan(runner, info, [info.scopePath], { depth: "immediates" }))
      .resolves.toHaveLength(1);
  });
});
