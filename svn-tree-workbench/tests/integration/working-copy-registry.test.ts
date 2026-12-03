import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { WorkingCopyRegistryStore } from "../../server/src/working-copy-registry.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("working-copy registry with real SVN identities", () => {
  let temporaryRoot = "";
  let firstCopy = "";
  let secondCopy = "";
  let otherCopy = "";
  let service: SvnService;
  let registry: WorkingCopyRegistryStore;

  const run = (command: string, args: string[]) =>
    execFileAsync(command, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-registry-e2e-"));
    const firstRepository = path.join(temporaryRoot, "first-repository");
    const secondRepository = path.join(temporaryRoot, "second-repository");
    const seed = path.join(temporaryRoot, "seed");
    firstCopy = path.join(temporaryRoot, "first-copy");
    secondCopy = path.join(temporaryRoot, "second-copy");
    otherCopy = path.join(temporaryRoot, "other-copy");
    await mkdir(path.join(seed, "trunk", "nested"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "nested", "tracked.txt"), "tracked\n", "utf8");
    await run(svnadmin, ["create", firstRepository]);
    await run(svnadmin, ["create", secondRepository]);
    await run(svn, ["import", seed, pathToFileURL(firstRepository).href, "-m", "seed", "--non-interactive"]);
    await run(svn, ["import", seed, pathToFileURL(secondRepository).href, "-m", "seed", "--non-interactive"]);
    await run(svn, ["checkout", pathToFileURL(firstRepository).href, firstCopy, "--non-interactive"]);
    await run(svn, ["checkout", pathToFileURL(firstRepository).href, secondCopy, "--non-interactive"]);
    await run(svn, ["checkout", pathToFileURL(secondRepository).href, otherCopy, "--non-interactive"]);
    await writeFile(path.join(secondCopy, "sentinel.tmp"), "keep", "utf8");
    service = new SvnService(new SvnRunner(svn));
    registry = new WorkingCopyRegistryStore(path.join(temporaryRoot, "registry"));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("keeps separate local checkouts even when their repository identity is identical", async () => {
    const [firstInfo, secondInfo, otherInfo] = await Promise.all([
      service.info(firstCopy),
      service.info(secondCopy),
      service.info(otherCopy),
    ]);
    expect(firstInfo.repositoryUuid).toBe(secondInfo.repositoryUuid);
    expect(firstInfo.repositoryUuid).not.toBe(otherInfo.repositoryUuid);

    const [first, second, other] = await Promise.all([
      registry.register(firstInfo),
      registry.register(secondInfo),
      registry.register(otherInfo),
    ]);
    expect(new Set([first.id, second.id, other.id]).size).toBe(3);
    expect(await registry.list()).toHaveLength(3);

    const nested = await registry.register(await service.info(path.join(firstCopy, "trunk", "nested")));
    expect(nested.id).toBe(first.id);
    expect(nested.scopePath).toBe(path.join(firstCopy, "trunk", "nested"));
    expect(await registry.list()).toHaveLength(3);

    const firstCopyAlias = path.join(temporaryRoot, "first-copy-alias");
    await symlink(firstCopy, firstCopyAlias, process.platform === "win32" ? "junction" : "dir");
    const aliased = await registry.register(
      await service.info(path.join(firstCopyAlias, "trunk", "nested")),
    );
    expect(aliased.id).toBe(first.id);
    expect(aliased.workingCopyRoot).toBe(firstInfo.workingCopyRoot);
    expect(await registry.list()).toHaveLength(3);

    expect(await registry.forget(second.id)).toBe(true);
    expect(await readFile(path.join(secondCopy, "sentinel.tmp"), "utf8")).toBe("keep");
    expect((await service.info(secondCopy)).workingCopyRoot).toBe(secondInfo.workingCopyRoot);
  }, 60_000);
});
