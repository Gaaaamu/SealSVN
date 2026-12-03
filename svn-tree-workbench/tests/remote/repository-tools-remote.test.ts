import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import {
  createRemoteQaNamespaceName,
  reapStaleRemoteQaNamespaces,
} from "../support/remote-qa-namespaces.js";
import { areSvnToolsAvailable, svn } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn]);
const configuredRemoteRoot = process.env.SVN_TREE_WORKBENCH_REMOTE_QA_URL?.replace(/\/+$/u, "");

describe.skipIf(!toolsAvailable || !configuredRemoteRoot)("Repository Tools opt-in remote repository QA", () => {
  const remoteRoot = configuredRemoteRoot!;
  let temporaryRoot = "";
  let namespaceUrl = "";
  let trunkUrl = "";
  let branchUrl = "";
  let trunkWorkingCopy = "";
  let branchWorkingCopy = "";
  let namespaceCreated = false;
  let service: SvnService;

  const run = (args: string[], cwd?: string) => execFileAsync(svn, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  const headRevision = async (url: string) => {
    const result = await run(["info", "--show-item", "revision", "--revision", "HEAD", "--non-interactive", "--", url]);
    const revision = Number(result.stdout.trim());
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Remote QA HEAD revision is invalid.");
    return revision;
  };

  beforeAll(async () => {
    await reapStaleRemoteQaNamespaces({ remoteRoot, run });
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-remote-repository-tools-"));
    const namespace = createRemoteQaNamespaceName();
    namespaceUrl = `${remoteRoot}/${namespace}`;
    trunkUrl = `${namespaceUrl}/trunk`;
    branchUrl = `${namespaceUrl}/branches/feature`;
    trunkWorkingCopy = path.join(temporaryRoot, "trunk working copy");
    branchWorkingCopy = path.join(temporaryRoot, "branch working copy 中文");

    await run([
      "mkdir",
      "--parents",
      "-m",
      "SVN Tree Workbench remote QA setup",
      "--non-interactive",
      "--",
      trunkUrl,
      `${namespaceUrl}/branches`,
      `${namespaceUrl}/tags`,
    ]);
    namespaceCreated = true;
    await run(["checkout", "--non-interactive", "--", trunkUrl, trunkWorkingCopy]);
    await mkdir(path.join(trunkWorkingCopy, "config"), { recursive: true });
    await writeFile(path.join(trunkWorkingCopy, "story @ 中文.txt"), "remote first line\nremote second line\n", "utf8");
    await run(["add", "--force", "--non-interactive", "--", "config", "story @ 中文.txt@"], trunkWorkingCopy);
    await run(["commit", "-m", "SVN Tree Workbench remote QA seed", "--non-interactive", "--", "."], trunkWorkingCopy);
    service = new SvnService(new SvnRunner(svn));
  }, 180_000);

  afterAll(async () => {
    try {
      if (namespaceCreated) {
        await run(["delete", "-m", "SVN Tree Workbench remote QA cleanup", "--non-interactive", "--", namespaceUrl]);
      }
    } finally {
      if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    }
  }, 180_000);

  it("runs Branch, Tag, Merge, Blame, Properties, and raw Patch against an isolated remote namespace", async () => {
    const trunkInfo = await service.info(trunkWorkingCopy);
    expect(trunkInfo.repositoryUrl).toBe(trunkUrl);
    expect(trunkInfo.repositoryRoot).toBe(remoteRoot);

    const branchPreview = await service.previewOperation("remote-branch", temporaryRoot, trunkWorkingCopy, {
      kind: "branch",
      sourceUrl: trunkUrl,
      targetUrl: branchUrl,
      sourceRevision: "HEAD",
      message: "SVN Tree Workbench remote QA branch",
    });
    expect(service.writeApprovalRequest("remote-branch", branchPreview.previewId, "operation").paths).toEqual([branchUrl]);
    const branchResult = await service.executeOperation("remote-branch", branchPreview.previewId);
    expect(branchResult).toMatchObject({ kind: "branch", paths: [branchUrl], revision: expect.any(Number) });

    const tagUrl = `${namespaceUrl}/tags/repository-tools`;
    const tagPreview = await service.previewOperation("remote-tag", temporaryRoot, trunkWorkingCopy, {
      kind: "tag",
      sourceUrl: trunkUrl,
      targetUrl: tagUrl,
      sourceRevision: "HEAD",
      message: "SVN Tree Workbench remote QA tag",
    });
    await service.executeOperation("remote-tag", tagPreview.previewId);

    await run(["checkout", "--non-interactive", "--", branchUrl, branchWorkingCopy]);
    const mergeStart = (branchResult as { revision: number }).revision;
    await appendFile(path.join(trunkWorkingCopy, "story @ 中文.txt"), "remote merge line 中文\n", "utf8");
    await run(["commit", "-m", "SVN Tree Workbench remote QA trunk change", "--non-interactive", "--", "story @ 中文.txt@"], trunkWorkingCopy);
    const mergeEnd = await headRevision(remoteRoot);

    const mergePreview = await service.previewOperation("remote-merge", temporaryRoot, branchWorkingCopy, {
      kind: "merge",
      sourceUrl: trunkUrl,
      targetPath: ".",
      revisionRange: `${mergeStart}:${mergeEnd}`,
    });
    expect(mergePreview.paths).toContain("story @ 中文.txt");
    expect(service.writeApprovalRequest("remote-merge", mergePreview.previewId, "operation").details).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: "Absolute merge target", value: branchWorkingCopy })]),
    );
    await service.executeOperation("remote-merge", mergePreview.previewId);
    expect(await readFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "utf8")).toContain("remote merge line 中文\n");
    await run(["commit", "-m", "SVN Tree Workbench remote QA merge", "--non-interactive", "--", "."], branchWorkingCopy);

    const blame = await service.blame(branchWorkingCopy, "story @ 中文.txt", { startRevision: 1, endRevision: "BASE" });
    expect(blame.lines.at(-1)).toMatchObject({ text: "remote merge line 中文" });

    const propertyPreview = await service.previewOperation("remote-property", temporaryRoot, branchWorkingCopy, {
      kind: "property-set",
      paths: ["config"],
      name: "workbench:remote-reviewed",
      value: "yes 中文",
    });
    await service.executeOperation("remote-property", propertyPreview.previewId);
    const properties = await service.properties(branchWorkingCopy, "config");
    expect(properties[0]?.properties).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "workbench:remote-reviewed", value: "yes 中文" }),
    ]));

    await appendFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "remote patch line\n", "utf8");
    const patch = await service.exportPatch(branchWorkingCopy, ["story @ 中文.txt"]);
    await run(["revert", "--non-interactive", "--", "story @ 中文.txt@"], branchWorkingCopy);
    const patchPreview = await service.previewOperation("remote-patch", temporaryRoot, branchWorkingCopy, {
      kind: "patch-apply",
      patch: patch.patchBase64,
      patchEncoding: "base64",
      strip: 0,
    });
    expect(patchPreview.paths).toEqual(["story @ 中文.txt"]);
    await service.executeOperation("remote-patch", patchPreview.previewId);
    expect(await readFile(path.join(branchWorkingCopy, "story @ 中文.txt"), "utf8")).toContain("remote patch line\n");
  }, 240_000);
});
