import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import {
  SvnService,
  type RepositorySessionIdentity,
} from "../../server/src/svn-service.js";
import type {
  RunSvnOptions,
  SvnRunResult,
  SvnRunnerClient,
} from "../../server/src/svn-runner.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function infoXml(
  root: string,
  identity: RepositorySessionIdentity,
  revision = 7,
): string {
  return `<info><entry kind="dir" path="${xml(root)}" revision="${revision}">
    <url>${xml(identity.repositoryUrl)}</url>
    <repository><root>${xml(identity.repositoryRoot)}</root><uuid>${xml(identity.repositoryUuid)}</uuid></repository>
    <wc-info><wcroot-abspath>${xml(identity.workingCopyRoot)}</wcroot-abspath></wc-info>
  </entry></info>`;
}

function expectedIdentity(root: string): RepositorySessionIdentity {
  return {
    workingCopyRoot: root,
    repositoryRoot: "https://svn.example.test/repository",
    repositoryUuid: "original-uuid",
    repositoryUrl: "https://svn.example.test/repository/trunk",
  };
}

function driftedIdentity(root: string): RepositorySessionIdentity {
  return {
    workingCopyRoot: root,
    repositoryRoot: "https://other.example.test/repository",
    repositoryUuid: "other-uuid",
    repositoryUrl: "https://other.example.test/repository/branches/switched",
  };
}

class IdentityRunner implements SvnRunnerClient {
  readonly executable = "svn-test";
  readonly calls: Array<{ args: string[]; options?: RunSvnOptions }> = [];

  constructor(
    private readonly root: string,
    private readonly currentIdentity: () => RepositorySessionIdentity,
    private readonly commandResult?: (args: readonly string[]) => SvnRunResult,
    private readonly currentRevision: () => number = () => 7,
  ) {}

  async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], ...(options ? { options } : {}) });
    if (args[0] === "info") {
      return result(infoXml(this.root, this.currentIdentity(), this.currentRevision()));
    }
    if (this.commandResult) return this.commandResult(args);
    throw new Error(`Unexpected command: ${args[0]}`);
  }
}

describe("browser session working-copy identity continuity", () => {
  it.each([
    ["status", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.status(root, undefined, expected)],
    ["repository status", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.repositoryStatus(root, {}, { credentials }, expected)],
    ["working-copy diff", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.diff(root, "file.txt", undefined, expected)],
    ["revision diff", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.revisionDiff(root, 7, { credentials }, expected)],
    ["log", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.log(root, 100, undefined, { credentials }, expected)],
    ["revision detail", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.revision(root, 7, { credentials }, expected)],
    ["conflict inventory", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.conflicts(root, undefined, expected)],
    ["conflict detail", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.conflict(root, "file.txt", undefined, expected)],
    ["repository list", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.repositoryList(root, {}, { credentials }, expected)],
    ["repository file", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.repositoryFile(root, { path: "/file.txt" }, { credentials }, expected)],
    ["commit preview", (service: SvnService, root: string, _credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.previewCommit("session", root, ["file.txt"], "Reviewed change", expected)],
    ["add preview", (service: SvnService, root: string, _credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.previewAdd("session", root, ["new.txt"], expected)],
    ["conflict edit preview", (service: SvnService, root: string, credentials: SvnCredentials, expected: RepositorySessionIdentity) =>
      service.previewConflictEdit("session", root, {
        path: "file.txt",
        token: "a".repeat(64),
        result: "resolved\n",
        mode: "save",
      }, { credentials }, expected)],
  ] as const)(
    "rejects a retargeted working copy before %s uses the stale session identity",
    async (_label, invoke) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-browser-identity-gate-"));
      temporaryRoots.push(root);
      const expected = expectedIdentity(root);
      const runner = new IdentityRunner(root, () => driftedIdentity(root));
      const service = new SvnService(runner);
      const credentials: SvnCredentials = {
        username: "old-user",
        password: Buffer.from("old-secret"),
      };
      try {
        await expect(invoke(service, root, credentials, expected)).rejects.toThrow(/identity changed/i);
        expect(runner.calls).toHaveLength(1);
        expect(runner.calls[0]?.args[0]).toBe("info");
        expect(runner.calls[0]?.options?.credentials).toBeUndefined();
      } finally {
        credentials.password.fill(0);
      }
    },
  );

  it("allows a normal revision change when repository and working-copy identity stay fixed", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-browser-revision-change-"));
    temporaryRoots.push(root);
    const expected = expectedIdentity(root);
    const credentials: SvnCredentials = {
      username: "reader",
      password: Buffer.from("secret"),
    };
    const runner = new IdentityRunner(
      root,
      () => expected,
      (args) => {
        if (args[0] === "diff") {
          return result("--- file.txt\n+++ file.txt\n@@ -1 +1 @@\n-old\n+new\n");
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
      () => 42,
    );
    try {
      await expect(serviceFor(runner).revisionDiff(root, 9, { credentials }, expected))
        .resolves.toMatchObject({ path: "r9", binary: false });
      expect(runner.calls.map((call) => call.args[0])).toEqual(["info", "diff"]);
      expect(runner.calls[0]?.options?.credentials).toBeUndefined();
      expect(runner.calls[1]?.options?.credentials).toBe(credentials);
    } finally {
      credentials.password.fill(0);
    }
  });

  it("binds Commit and Add previews to the repository identity seen during review", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-write-identity-binding-"));
    temporaryRoots.push(root);
    const modifiedFile = path.join(root, "file.txt");
    const unversionedFile = path.join(root, "new.txt");
    await Promise.all([
      writeFile(modifiedFile, "modified", "utf8"),
      writeFile(unversionedFile, "new", "utf8"),
    ]);
    const expected = expectedIdentity(root);
    let retargeted = false;
    const statusXml = `<status><target path="${xml(root)}">
      <entry path="${xml(modifiedFile)}"><wc-status item="modified" props="none" revision="7"/></entry>
      <entry path="${xml(unversionedFile)}"><wc-status item="unversioned" props="none"/></entry>
    </target></status>`;
    const runner = new IdentityRunner(
      root,
      () => retargeted ? driftedIdentity(root) : expected,
      (args) => {
        if (args[0] === "status") return result(statusXml);
        if (args[0] === "diff" && args.includes("--properties-only")) return result("");
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    );
    const service = serviceFor(runner);
    const commit = await service.previewCommit(
      "session",
      root,
      ["file.txt"],
      "Reviewed change",
      expected,
    );
    const add = await service.previewAdd("session", root, ["new.txt"], expected);
    retargeted = true;
    runner.calls.splice(0);
    const credentials: SvnCredentials = {
      username: "old-user",
      password: Buffer.from("old-secret"),
    };
    try {
      await expect(service.executeCommit("session", commit.previewId, { credentials }))
        .rejects.toThrow(/identity changed/i);
      await expect(service.executeAdd("session", add.previewId, { credentials }))
        .rejects.toThrow(/identity changed/i);
      expect(runner.calls.map((call) => call.args[0])).toEqual(["info", "info"]);
      expect(runner.calls.every((call) => call.options?.credentials === undefined)).toBe(true);
    } finally {
      credentials.password.fill(0);
    }
  });

  it("binds a conflict edit preview to its primary working-copy identity", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-conflict-identity-binding-"));
    temporaryRoots.push(root);
    const victim = path.join(root, "file.txt");
    const base = path.join(root, "file.txt.base");
    const mine = path.join(root, "file.txt.mine");
    const incoming = path.join(root, "file.txt.incoming");
    await Promise.all([
      writeFile(victim, "one\n<<<<<<< .mine\nmine\n=======\nincoming\n>>>>>>> .r2\n", "utf8"),
      writeFile(base, "one\nbase\n", "utf8"),
      writeFile(mine, "one\nmine\n", "utf8"),
      writeFile(incoming, "one\nincoming\n", "utf8"),
    ]);
    const expected: RepositorySessionIdentity = {
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUuid: "original-uuid",
      repositoryUrl: "file:///repository/trunk/file.txt",
    };
    let retargeted = false;
    const conflictInfo = () => {
      const identity = retargeted
        ? {
            workingCopyRoot: root,
            repositoryRoot: "file:///other-repository",
            repositoryUuid: "other-uuid",
            repositoryUrl: "file:///other-repository/branches/switched/file.txt",
          }
        : expected;
      return `<?xml version="1.0" encoding="UTF-8"?>
        <info><entry kind="file" path="${xml(path.basename(victim))}" revision="2">
          <url>${xml(identity.repositoryUrl)}</url>
          <repository><root>${xml(identity.repositoryRoot)}</root><uuid>${xml(identity.repositoryUuid)}</uuid></repository>
          <wc-info><wcroot-abspath>${xml(root)}</wcroot-abspath></wc-info>
          <conflict operation="update" type="text">
            <version side="source-left" kind="file" path-in-repos="trunk/file.txt" repos-url="${xml(identity.repositoryRoot)}" revision="1"/>
            <version side="source-right" kind="file" path-in-repos="trunk/file.txt" repos-url="${xml(identity.repositoryRoot)}" revision="2"/>
            <prev-base-file>${xml(base)}</prev-base-file>
            <prev-wc-file>${xml(mine)}</prev-wc-file>
            <cur-base-file>${xml(incoming)}</cur-base-file>
          </conflict>
        </entry></info>`;
    };
    const statusXml = `<status><target path="${xml(root)}">
      <entry path="${xml(victim)}"><wc-status item="conflicted" props="none" revision="2"/></entry>
    </target></status>`;
    const runner = {
      executable: "svn-test",
      calls: [] as Array<{ args: string[]; options?: RunSvnOptions }>,
      async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
        this.calls.push({ args: [...args], ...(options ? { options } : {}) });
        if (args[0] === "status") return result(statusXml);
        if (args[0] === "info") return result(conflictInfo());
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    } satisfies SvnRunnerClient & { calls: Array<{ args: string[]; options?: RunSvnOptions }> };
    const service = new SvnService(runner);
    const document = await service.conflict(root, "file.txt", undefined, expected);
    const preview = await service.previewConflictEdit("session", root, {
      path: "file.txt",
      token: document.token,
      result: "one\napproved\n",
      mode: "save",
    }, {}, expected);
    const before = await readFile(victim, "utf8");
    retargeted = true;
    runner.calls.splice(0);

    await expect(service.executeConflictEdit("session", preview.previewId))
      .rejects.toThrow(/identity changed/i);
    expect(runner.calls.map((call) => call.args[0])).toEqual(["info"]);
    expect(runner.calls[0]?.options?.credentials).toBeUndefined();
    expect(await readFile(victim, "utf8")).toBe(before);
  });
});

function serviceFor(runner: SvnRunnerClient): SvnService {
  return new SvnService(runner);
}
