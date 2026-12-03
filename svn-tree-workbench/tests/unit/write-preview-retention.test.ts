import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnService } from "../../server/src/svn-service.js";
import type { SvnRunResult } from "../../server/src/svn-runner.js";
import type { AddPreview, CommitPreview } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

async function previewFixture(): Promise<{
  service: SvnService;
  scope: string;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-write-preview-retention-"));
  temporaryPaths.push(root);
  const scope = path.join(root, "trunk");
  const modifiedFile = path.join(scope, "modified.txt");
  const unversionedFile = path.join(scope, "new.txt");
  await mkdir(scope);
  await Promise.all([
    writeFile(modifiedFile, "modified content", "utf8"),
    writeFile(unversionedFile, "new content", "utf8"),
  ]);
  const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
  const statusXml = [
    `<status><target path="${scope}">`,
    `<entry path="${modifiedFile}"><wc-status item="modified" props="none" revision="1" /></entry>`,
    `<entry path="${unversionedFile}"><wc-status item="unversioned" props="none" /></entry>`,
    "</target></status>",
  ].join("");
  const runner = {
    executable: "svn-test",
    async run(args: readonly string[]): Promise<SvnRunResult> {
      if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
      if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
      if (args[0] === "diff" && args.includes("--properties-only")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      throw new Error(`Unexpected command: ${args[0]}`);
    },
  };
  return { service: new SvnService(runner), scope };
}

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("Commit and Add preview retention", () => {
  it("caps each preview class at 64 and clears expired entries before evicting the oldest active entry", async () => {
    const { service, scope } = await previewFixture();
    const internal = service as unknown as {
      commitPreviews: Map<string, { expiresAt: string }>;
      addPreviews: Map<string, { expiresAt: string }>;
    };
    const commits: CommitPreview[] = [];
    for (let index = 0; index < 64; index += 1) {
      commits.push(await service.previewCommit("owner", scope, ["modified.txt"], `Commit ${index}`));
    }
    internal.commitPreviews.get(commits[1]!.previewId)!.expiresAt = new Date(Date.now() - 1).toISOString();

    const latestCommit = await service.previewCommit("owner", scope, ["modified.txt"], "Commit 64");

    expect(internal.commitPreviews).toHaveLength(64);
    expect(service.writeApprovalRequest("owner", commits[0]!.previewId, "commit")).toMatchObject({
      previewId: commits[0]!.previewId,
    });
    expect(() => service.writeApprovalRequest("owner", commits[1]!.previewId, "commit")).toThrow(/invalid/i);
    expect(service.writeApprovalRequest("owner", latestCommit.previewId, "commit")).toMatchObject({
      previewId: latestCommit.previewId,
    });

    const adds: AddPreview[] = [];
    for (let index = 0; index < 65; index += 1) {
      adds.push(await service.previewAdd("owner", scope, ["new.txt"]));
    }

    expect(internal.addPreviews).toHaveLength(64);
    expect(() => service.writeApprovalRequest("owner", adds[0]!.previewId, "add")).toThrow(/invalid/i);
    expect(service.writeApprovalRequest("owner", adds[1]!.previewId, "add")).toMatchObject({
      previewId: adds[1]!.previewId,
    });
    expect(service.writeApprovalRequest("owner", adds[64]!.previewId, "add")).toMatchObject({
      previewId: adds[64]!.previewId,
    });
  });

  it("lets only the owner discard an expired Commit or Add preview during approval lookup", async () => {
    const { service, scope } = await previewFixture();
    const internal = service as unknown as {
      commitPreviews: Map<string, { expiresAt: string }>;
      addPreviews: Map<string, { expiresAt: string }>;
    };
    const commit = await service.previewCommit("owner", scope, ["modified.txt"], "Expired commit");
    const add = await service.previewAdd("owner", scope, ["new.txt"]);
    internal.commitPreviews.get(commit.previewId)!.expiresAt = new Date(Date.now() - 1).toISOString();
    internal.addPreviews.get(add.previewId)!.expiresAt = new Date(Date.now() - 1).toISOString();

    for (const [category, previewId, previews] of [
      ["commit", commit.previewId, internal.commitPreviews],
      ["add", add.previewId, internal.addPreviews],
    ] as const) {
      expect(() => service.writeApprovalRequest("foreign", previewId, category)).toThrow(/another session/i);
      expect(previews.has(previewId)).toBe(true);
      expect(() => service.writeApprovalRequest("owner", previewId, category)).toThrow(/expired/i);
      expect(previews.has(previewId)).toBe(false);
      expect(() => service.writeApprovalRequest("owner", previewId, category)).toThrow(/invalid/i);
    }
  });
});
