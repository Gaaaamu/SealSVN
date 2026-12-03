import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const RELEASE_BENCHMARK_FIXTURE = Object.freeze({
  ordinaryFileCount: 200,
  incomingRecordCount: 10_000,
  topLevelExternalCount: 5,
});

export function createIncomingRecordFixture(count = RELEASE_BENCHMARK_FIXTURE.incomingRecordCount) {
  return Array.from({ length: count }, (_, index) => ({
    ownerId: `owner-${String(index % 6).padStart(2, "0")}`,
    ownerLabel: index % 6 === 0 ? "Primary working copy" : `External ${index % 6}`,
    path: `src/generated/${String(index).padStart(5, "0")}.txt`,
    itemStatus: "modified",
    revision: index + 1,
    isDirectory: false,
  }));
}

/**
 * Candidate data for scheduler contracts. It is deliberately not configured as
 * live svn:externals: SVN itself would reject a real recursive loop before the
 * Workbench can exercise its duplicate/cycle handling.
 */
export function createExternalCandidateFixture() {
  return [
    { id: "primary", parentId: undefined, url: "https://example.test/primary", repositoryUuid: "primary" },
    { id: "external-a", parentId: "primary", url: "https://example.test/shared/a", repositoryUuid: "shared" },
    { id: "external-b", parentId: "primary", url: "https://example.test/shared/b", repositoryUuid: "shared" },
    { id: "nested-a", parentId: "external-a", url: "https://example.test/shared/nested", repositoryUuid: "shared" },
    { id: "duplicate-nested-a", parentId: "external-b", url: "https://example.test/shared/nested", repositoryUuid: "shared" },
    { id: "cycle-candidate", parentId: "nested-a", url: "https://example.test/primary", repositoryUuid: "primary" },
    { id: "foreign-owner", parentId: "primary", url: "https://other.test/foreign", repositoryUuid: "foreign" },
  ];
}

async function run(command, args, cwd) {
  await execFileAsync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    shell: false,
  });
}

export async function createIsolatedSvnBenchmarkFixture({
  svn,
  svnadmin,
  ordinaryFileCount = RELEASE_BENCHMARK_FIXTURE.ordinaryFileCount,
  topLevelExternalCount = RELEASE_BENCHMARK_FIXTURE.topLevelExternalCount,
  nestedExternalCount = 0,
} = {}) {
  if (!svn || !svnadmin) throw new Error("Both absolute svn and svnadmin executables are required.");
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-benchmark-"));
  const primaryRepository = path.join(root, "primary-repository");
  const externalRepository = path.join(root, "external-repository");
  const primarySeed = path.join(root, "primary-seed");
  const externalSeed = path.join(root, "external-seed");
  const workingCopy = path.join(root, "working-copy");

  try {
    await mkdir(path.join(primarySeed, "trunk", "src"), { recursive: true });
    await Promise.all(Array.from({ length: ordinaryFileCount }, (_, index) => writeFile(
      path.join(primarySeed, "trunk", "src", `ordinary-${String(index).padStart(3, "0")}.txt`),
      `ordinary benchmark file ${index}\n`,
      "utf8",
    )));
    await mkdir(path.join(externalSeed, "trunk", "nested-source"), { recursive: true });
    await writeFile(path.join(externalSeed, "trunk", "nested-source", "nested.txt"), "nested external benchmark file\n", "utf8");
    for (let index = 0; index < topLevelExternalCount; index += 1) {
      await writeFile(
        path.join(externalSeed, "trunk", `external-${index}.txt`),
        `external benchmark file ${index}\n`,
        "utf8",
      );
    }

    await run(svnadmin, ["create", primaryRepository]);
    await run(svnadmin, ["create", externalRepository]);
    const primaryUrl = pathToFileURL(primaryRepository).href;
    const externalUrl = pathToFileURL(externalRepository).href;
    await run(svn, ["import", primarySeed, primaryUrl, "-m", "Create primary benchmark fixture", "--non-interactive"]);
    await run(svn, ["import", externalSeed, externalUrl, "-m", "Create external benchmark fixture", "--non-interactive"]);
    if (nestedExternalCount > 0) {
      const externalConfiguration = path.join(root, "external-configuration");
      await run(svn, ["checkout", externalUrl, externalConfiguration, "--non-interactive"]);
      const nestedDefinitions = Array.from({ length: nestedExternalCount }, (_, index) => (
        `nested-${index} ${externalUrl}/trunk/nested-source`
      )).join("\n");
      await run(svn, ["propset", "svn:externals", nestedDefinitions, path.join(externalConfiguration, "trunk"), "--non-interactive"]);
      await run(svn, ["commit", externalConfiguration, "-m", "Add nested benchmark externals", "--non-interactive"]);
    }
    await run(svn, ["checkout", primaryUrl, workingCopy, "--non-interactive"]);

    const externalDefinitions = Array.from({ length: topLevelExternalCount }, (_, index) => (
      `external-${index} ${externalUrl}/trunk`
    )).join("\n");
    if (externalDefinitions) {
      await run(svn, ["propset", "svn:externals", externalDefinitions, path.join(workingCopy, "trunk"), "--non-interactive"]);
      await run(svn, ["commit", workingCopy, "-m", "Add benchmark externals", "--non-interactive"]);
      await run(svn, ["update", workingCopy, "--non-interactive"]);
    }

    return {
      root,
      workingCopy: path.join(workingCopy, "trunk"),
      primaryRepository,
      externalRepository,
      topLevelExternalCount,
      nestedExternalCount,
      incomingRecords: createIncomingRecordFixture(),
      externalCandidates: createExternalCandidateFixture(),
      async cleanup() {
        await rm(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
