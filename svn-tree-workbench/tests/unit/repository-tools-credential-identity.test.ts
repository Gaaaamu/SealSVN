import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import { SvnService, type RepositorySessionIdentity } from "../../server/src/svn-service.js";
import type { RunSvnOptions, SvnRunResult, SvnRunner } from "../../server/src/svn-runner.js";
import type { OperationRequest } from "../../server/src/types.js";

function infoXml(root: string): string {
  return `<info><entry kind="dir" path="${root}" revision="7"><url>https://other.example.test/repo/branches/switched</url><repository><root>https://other.example.test/repo</root><uuid>other-uuid</uuid></repository><wc-info><wcroot-abspath>${root}</wcroot-abspath></wc-info></entry></info>`;
}

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

class IdentityDriftRunner {
  readonly executable = "svn";
  readonly calls: Array<{ args: string[]; options?: RunSvnOptions }> = [];

  constructor(private readonly root: string) {}

  async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], ...(options ? { options } : {}) });
    return result(infoXml(this.root));
  }
}

describe("Repository Tools session credential identity", () => {
  it.each([
    ["blame", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.blame(root, "file.txt", {}, { credentials }, expected)],
    ["properties", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.properties(root, "file.txt", { credentials }, expected)],
    ["patch export", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.exportPatch(root, ["file.txt"], { credentials }, expected)],
  ] as const)("fails closed before forwarding an old credential lease for %s", async (_label, invoke) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-tools-identity-"));
    const runner = new IdentityDriftRunner(root);
    const service = new SvnService(runner as unknown as SvnRunner);
    const credentials: SvnCredentials = { username: "old-user", password: Buffer.from("old-secret") };
    const expected: RepositorySessionIdentity = {
      workingCopyRoot: root,
      repositoryRoot: "https://svn.example.test/repo",
      repositoryUuid: "original-uuid",
      repositoryUrl: "https://svn.example.test/repo/trunk",
    };
    try {
      await expect(invoke(service, root, credentials, expected)).rejects.toThrow(/identity changed/i);
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]?.args[0]).toBe("info");
      expect(runner.calls[0]?.options?.credentials).toBeUndefined();
    } finally {
      credentials.password.fill(0);
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["branch", {
      kind: "branch",
      sourceUrl: "https://other.example.test/repo/trunk",
      targetUrl: "https://other.example.test/repo/branches/topic",
      message: "Create topic",
    }],
    ["tag", {
      kind: "tag",
      sourceUrl: "https://other.example.test/repo/trunk",
      targetUrl: "https://other.example.test/repo/tags/v1",
      message: "Create tag",
    }],
    ["merge", {
      kind: "merge",
      sourceUrl: "https://other.example.test/repo/branches/topic",
      targetPath: ".",
      revisionRange: "1:2",
    }],
  ] satisfies Array<[string, OperationRequest]>)("fails closed before forwarding an old credential lease for %s preview", async (_label, request) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-operation-identity-"));
    const runner = new IdentityDriftRunner(root);
    const service = new SvnService(runner as unknown as SvnRunner);
    const credentials: SvnCredentials = { username: "old-user", password: Buffer.from("old-secret") };
    const expected: RepositorySessionIdentity = {
      workingCopyRoot: root,
      repositoryRoot: "https://svn.example.test/repo",
      repositoryUuid: "original-uuid",
      repositoryUrl: "https://svn.example.test/repo/trunk",
    };
    try {
      await expect(service.previewOperation(
        `identity-${request.kind}`,
        root,
        root,
        request,
        { credentials },
        expected,
      )).rejects.toThrow(/identity changed/i);
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]?.args[0]).toBe("info");
      expect(runner.calls[0]?.options?.credentials).toBeUndefined();
    } finally {
      credentials.password.fill(0);
      await rm(root, { recursive: true, force: true });
    }
  });
});
