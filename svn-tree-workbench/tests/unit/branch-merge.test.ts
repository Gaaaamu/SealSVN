import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import {
  BranchMergeOperations,
  buildBranchTagCopyArguments,
  buildMergeArguments,
  normalizeContainedRepositoryUrl,
  parseMergeRevisionRange,
  type BranchMergeSvnRunner,
} from "../../server/src/branch-merge.js";
import { SvnCommandError, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";

const identity = {
  repositoryRoot: "https://svn.example.test/repo",
  repositoryUuid: "uuid-1",
};

function remoteInfoXml(input: {
  url: string;
  root?: string;
  uuid?: string;
  revision?: number;
  kind?: "file" | "dir";
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<info><entry kind="${input.kind ?? "dir"}" path="target" revision="${input.revision ?? 9}">
  <url>${input.url}</url>
  <repository><root>${input.root ?? identity.repositoryRoot}</root><uuid>${input.uuid ?? identity.repositoryUuid}</uuid></repository>
</entry></info>`;
}

function localInfoXml(targetPath: string, workingCopyRoot: string, input: {
  url?: string;
  root?: string;
  uuid?: string;
  revision?: number;
} = {}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<info><entry kind="dir" path="${targetPath}" revision="${input.revision ?? 7}">
  <url>${input.url ?? `${identity.repositoryRoot}/branches/feature`}</url>
  <repository><root>${input.root ?? identity.repositoryRoot}</root><uuid>${input.uuid ?? identity.repositoryUuid}</uuid></repository>
  <wc-info><wcroot-abspath>${workingCopyRoot}</wcroot-abspath></wc-info>
</entry></info>`;
}

function result(stdout: string, stderr = ""): SvnRunResult {
  return { stdout, stderr, exitCode: 0 };
}

class FakeRunner implements BranchMergeSvnRunner {
  readonly executable = "svn";
  readonly calls: Array<{ args: string[]; options?: RunSvnOptions }> = [];
  readonly responses: Array<SvnRunResult | Error> = [];
  observer?: (args: readonly string[], options?: RunSvnOptions) => Promise<void> | void;

  async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], ...(options ? { options } : {}) });
    await this.observer?.(args, options);
    const response = this.responses.shift();
    if (!response) throw new Error("Unexpected SVN command.");
    if (response instanceof Error) throw response;
    for (const line of response.stdout.split(/\r?\n/u).filter(Boolean)) options?.onStdoutLine?.(line);
    for (const line of response.stderr.split(/\r?\n/u).filter(Boolean)) options?.onStderrLine?.(line);
    return response;
  }
}

function missingTarget(): SvnCommandError {
  return new SvnCommandError(
    "SVN command failed with exit code 1. W160013: Path not found in revision 9",
    1,
    "svn: warning: W160013: Path not found in revision 9",
  );
}

describe("branch and merge input validation", () => {
  it("normalizes only complete-segment URLs contained by the same repository", () => {
    expect(normalizeContainedRepositoryUrl(identity.repositoryRoot, `${identity.repositoryRoot}/branches/feature/`))
      .toBe(`${identity.repositoryRoot}/branches/feature`);
    expect(normalizeContainedRepositoryUrl("svn://EXAMPLE.test/repo", "svn://example.test:3690/repo/tags/v1"))
      .toBe("svn://example.test/repo/tags/v1");
    expect(normalizeContainedRepositoryUrl(
      "svn+ssh://alice@example.test/repo",
      "svn+ssh://alice@example.test/repo/trunk",
    )).toBe("svn+ssh://alice@example.test/repo/trunk");

    expect(() => normalizeContainedRepositoryUrl(identity.repositoryRoot, "https://svn.example.test/repository/trunk"))
      .toThrow(/outside/i);
    expect(() => normalizeContainedRepositoryUrl(identity.repositoryRoot, "https://other.example.test/repo/trunk"))
      .toThrow(/outside/i);
    expect(() => normalizeContainedRepositoryUrl(identity.repositoryRoot, "https://svn.example.test/repo/trunk?x=1"))
      .toThrow(/query/i);
    expect(() => normalizeContainedRepositoryUrl(identity.repositoryRoot, "relative/trunk"))
      .toThrow(/invalid/i);
    expect(() => normalizeContainedRepositoryUrl(
      "svn+ssh://alice@example.test/repo",
      "svn+ssh://alice:secret@example.test/repo/trunk",
    )).toThrow(/password/i);
  });

  it("fails closed on ambiguous percent escapes before URL canonicalization", () => {
    const unsafePaths = [
      "%00",
      "%2e",
      "%2E%2E",
      "%2f",
      "%5C",
      "%2500",
      "%252e%252e",
      "%252f",
      "%255c",
    ];
    for (const unsafePath of unsafePaths) {
      expect(
        () => normalizeContainedRepositoryUrl(
          identity.repositoryRoot,
          `${identity.repositoryRoot}/branches/${unsafePath}/feature`,
        ),
        unsafePath,
      ).toThrow(/unsafe percent-encoded path/i);
    }
    expect(() => normalizeContainedRepositoryUrl(
      "https://svn.example.test/re%25po",
      "https://svn.example.test/re%25po/trunk",
    )).toThrow(/repository root.*unsafe percent-encoded path/i);
    expect(() => normalizeContainedRepositoryUrl(
      "file:///repo",
      "file:/repo/%252e%252e/escape",
    )).toThrow(/unsafe percent-encoded path/i);
    expect(() => normalizeContainedRepositoryUrl(
      "file:///C:/repo",
      "file:C:/repo/%252fescape",
    )).toThrow(/unsafe percent-encoded path/i);
    expect(normalizeContainedRepositoryUrl(
      identity.repositoryRoot,
      `${identity.repositoryRoot}/branches/feature%20one`,
    )).toBe(`${identity.repositoryRoot}/branches/feature%20one`);
  });

  it("parses numeric, reverse, and HEAD revision ranges without accepting ambiguous syntax", () => {
    expect(parseMergeRevisionRange("r2:HEAD")).toEqual({ startRevision: 2, endRevision: "HEAD" });
    expect(parseMergeRevisionRange(" 9 : r4 ")).toEqual({ startRevision: 9, endRevision: 4 });
    expect(parseMergeRevisionRange({ startRevision: "HEAD", endRevision: 0 }))
      .toEqual({ startRevision: "HEAD", endRevision: 0 });

    for (const invalid of ["", "2", "2-4", "2:4:6", "-1:4", "BASE:4", "1.5:4"]) {
      expect(() => parseMergeRevisionRange(invalid), invalid).toThrow(/range|revision/i);
    }
  });
});

describe("BranchMergeOperations branch and tag copy", () => {
  it("pins HEAD, validates source and target parent identity, proves target absence, and forwards execution context", async () => {
    const runner = new FakeRunner();
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const targetInput = `${identity.repositoryRoot}/branches/feature @ one`;
    const targetUrl = `${identity.repositoryRoot}/branches/feature%20%40%20one`;
    runner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot })),
      result(remoteInfoXml({ url: sourceUrl })),
      result(remoteInfoXml({ url: `${identity.repositoryRoot}/branches` })),
      missingTarget(),
      result("Committed revision 10.\n", "Copy diagnostic.\n"),
      result(remoteInfoXml({ url: targetUrl, revision: 10 })),
    );
    const operations = new BranchMergeOperations(runner);
    const controller = new AbortController();
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const onStdoutLine = (line: string) => stdoutLines.push(line);
    const onStderrLine = (line: string) => stderrLines.push(line);
    let observedMessageFile = "";
    let observedMessage = "";
    let observedMessageMode = 0;
    runner.observer = async (args) => {
      if (args[0] !== "copy") return;
      const fileIndex = args.indexOf("--file");
      expect(fileIndex).toBeGreaterThan(0);
      observedMessageFile = args[fileIndex + 1] ?? "";
      observedMessage = await readFile(observedMessageFile, "utf8");
      observedMessageMode = (await stat(observedMessageFile)).mode & 0o777;
    };
    const credentials: SvnCredentials = {
      username: "reader",
      password: Buffer.from("temporary-test-secret"),
      repositoryRoot: identity.repositoryRoot,
    };
    try {
      const plan = await operations.prepareCopy(identity, {
        kind: "branch",
        sourceUrl,
        targetUrl: targetInput,
        sourceRevision: "HEAD",
        message: "Create feature branch\n包含 UTF-8 内容",
      }, { credentials, signal: controller.signal, onStdoutLine, onStderrLine });
      expect(plan).toMatchObject({
        kind: "branch",
        headRevision: 9,
        sourceRevision: 9,
        sourceUrl,
        targetUrl,
        targetParentUrl: `${identity.repositoryRoot}/branches`,
      });
      expect(plan.stateToken).toMatch(/^[a-f0-9]{64}$/u);
      const exampleMessageFile = path.resolve("unit-fixture", "copy-message.txt");
      expect(buildBranchTagCopyArguments(plan, exampleMessageFile)).toEqual([
        "copy", "--revision", "9", "--file", exampleMessageFile, "--encoding", "UTF-8", "--non-interactive", "--",
        `${sourceUrl}@9`, `${targetUrl}@`,
      ]);

      const created = await operations.executeCopy(plan, {
        credentials,
        signal: controller.signal,
        onStdoutLine,
        onStderrLine,
      });
      expect(created).toMatchObject({
        kind: "branch",
        sourceRevision: 9,
        repositoryRevision: 10,
        committedRevision: 10,
        target: { url: targetUrl, repositoryUuid: identity.repositoryUuid },
      });
      expect(runner.calls).toHaveLength(6);
      expect(runner.calls[0]?.args).toContain("HEAD");
      expect(runner.calls[1]?.args.at(-1)).toBe(`${sourceUrl}@9`);
      expect(runner.calls[3]?.args.at(-1)).toBe(`${targetUrl}@9`);
      expect(runner.calls[4]?.args).not.toContain("--force");
      expect(runner.calls[4]?.args).not.toContain(plan.message);
      expect(runner.calls[4]?.args).not.toContain("--message");
      expect(runner.calls[4]?.options?.onStdoutLine).toBe(onStdoutLine);
      expect(runner.calls[4]?.options?.onStderrLine).toBe(onStderrLine);
      for (const callIndex of [0, 1, 2, 3, 5]) {
        expect(runner.calls[callIndex]?.options?.onStdoutLine).toBeUndefined();
        expect(runner.calls[callIndex]?.options?.onStderrLine).toBeUndefined();
      }
      expect(stdoutLines).toEqual(["Committed revision 10."]);
      expect(stderrLines).toEqual(["Copy diagnostic."]);
      expect(observedMessage).toBe(plan.message);
      if (process.platform !== "win32") expect(observedMessageMode).toBe(0o600);
      await expect(readFile(observedMessageFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(runner.calls.every((call) => call.options?.credentials === credentials)).toBe(true);
      expect(runner.calls.every((call) => call.options?.signal === controller.signal)).toBe(true);
    } finally {
      credentials.password.fill(0);
    }
  });

  it("keeps the 1 MiB message limit and removes the message file when copy fails", async () => {
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const targetUrl = `${identity.repositoryRoot}/branches/large-message`;
    const maximumMessage = "a".repeat(1024 * 1024);
    const runner = new FakeRunner();
    runner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot })),
      result(remoteInfoXml({ url: sourceUrl })),
      result(remoteInfoXml({ url: `${identity.repositoryRoot}/branches` })),
      missingTarget(),
      new SvnCommandError("copy failed", 1, "copy failed"),
    );
    const operations = new BranchMergeOperations(runner);
    const plan = await operations.prepareCopy(identity, {
      kind: "branch",
      sourceUrl,
      targetUrl,
      message: maximumMessage,
    });
    let observedMessageFile = "";
    runner.observer = async (args) => {
      if (args[0] !== "copy") return;
      observedMessageFile = args[args.indexOf("--file") + 1] ?? "";
      expect((await stat(observedMessageFile)).size).toBe(1024 * 1024);
      expect(args).not.toContain(maximumMessage);
    };
    await expect(operations.executeCopy(plan)).rejects.toThrow(/copy failed/i);
    await expect(readFile(observedMessageFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

    const oversizedRunner = new FakeRunner();
    await expect(new BranchMergeOperations(oversizedRunner).prepareCopy(identity, {
      kind: "tag",
      sourceUrl,
      targetUrl: `${identity.repositoryRoot}/tags/too-large`,
      message: `${maximumMessage}a`,
    })).rejects.toThrow(/message is too large/i);
    expect(oversizedRunner.calls).toEqual([]);
  });

  it("rejects an existing target and does not misclassify authentication or transport failures as absence", async () => {
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const targetUrl = `${identity.repositoryRoot}/branches/existing`;

    const existsRunner = new FakeRunner();
    existsRunner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot })),
      result(remoteInfoXml({ url: sourceUrl })),
      result(remoteInfoXml({ url: `${identity.repositoryRoot}/branches` })),
      result(remoteInfoXml({ url: targetUrl })),
    );
    await expect(new BranchMergeOperations(existsRunner).prepareCopy(identity, {
      kind: "tag", sourceUrl, targetUrl, message: "Must not overwrite",
    })).rejects.toThrow(/already exists/i);

    const authRunner = new FakeRunner();
    const authenticationError = new SvnCommandError("Authentication failed", 1, "E170001: Authentication failed");
    authRunner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot })),
      result(remoteInfoXml({ url: sourceUrl })),
      result(remoteInfoXml({ url: `${identity.repositoryRoot}/branches` })),
      authenticationError,
    );
    await expect(new BranchMergeOperations(authRunner).prepareCopy(identity, {
      kind: "tag", sourceUrl, targetUrl, message: "Do not hide auth failure",
    })).rejects.toBe(authenticationError);
  });

  it("rejects URL, subtree, UUID, file-source, and credential-scope mismatches before a copy can run", async () => {
    const outsideRunner = new FakeRunner();
    await expect(new BranchMergeOperations(outsideRunner).prepareCopy(identity, {
      kind: "branch",
      sourceUrl: "https://other.example.test/repo/trunk",
      targetUrl: `${identity.repositoryRoot}/branches/feature`,
      message: "Outside",
    })).rejects.toThrow(/outside/i);
    expect(outsideRunner.calls).toEqual([]);

    await expect(new BranchMergeOperations(outsideRunner).prepareCopy(identity, {
      kind: "branch",
      sourceUrl: `${identity.repositoryRoot}/trunk`,
      targetUrl: `${identity.repositoryRoot}/trunk/nested-copy`,
      message: "Recursive copy",
    })).rejects.toThrow(/source subtree/i);
    expect(outsideRunner.calls).toEqual([]);

    const scopedCredentials: SvnCredentials = {
      username: "reader",
      password: Buffer.from("temporary"),
      repositoryRoot: "https://other.example.test/repo",
    };
    try {
      await expect(new BranchMergeOperations(outsideRunner).prepareCopy(identity, {
        kind: "branch",
        sourceUrl: `${identity.repositoryRoot}/trunk`,
        targetUrl: `${identity.repositoryRoot}/branches/feature`,
        message: "Wrong credentials",
      }, { credentials: scopedCredentials })).rejects.toThrow(/credentials.*different/i);
      expect(outsideRunner.calls).toEqual([]);
    } finally {
      scopedCredentials.password.fill(0);
    }

    const uuidRunner = new FakeRunner();
    uuidRunner.responses.push(result(remoteInfoXml({ url: identity.repositoryRoot, uuid: "uuid-other" })));
    await expect(new BranchMergeOperations(uuidRunner).prepareCopy(identity, {
      kind: "branch",
      sourceUrl: `${identity.repositoryRoot}/trunk`,
      targetUrl: `${identity.repositoryRoot}/branches/feature`,
      message: "UUID mismatch",
    })).rejects.toThrow(/UUID/i);

    const fileRunner = new FakeRunner();
    fileRunner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot })),
      result(remoteInfoXml({ url: `${identity.repositoryRoot}/trunk/file.txt`, kind: "file" })),
    );
    await expect(new BranchMergeOperations(fileRunner).prepareCopy(identity, {
      kind: "tag",
      sourceUrl: `${identity.repositoryRoot}/trunk/file.txt`,
      targetUrl: `${identity.repositoryRoot}/tags/file-tag`,
      message: "File tag",
    })).rejects.toThrow(/source.*directory/i);
  });
});

describe("BranchMergeOperations merge", () => {
  it("pins HEAD, resolves HEAD in the range, and builds bounded postpone-only dry-run and actual commands", async () => {
    const runner = new FakeRunner();
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const workingCopyRoot = path.resolve("unit-fixture", "working-copy");
    const targetPath = path.join(workingCopyRoot, "feature");
    runner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot, revision: 12 })),
      result(remoteInfoXml({ url: sourceUrl, revision: 12 })),
      result(localInfoXml(targetPath, workingCopyRoot)),
      result(" C   conflict.txt\n--- Recording mergeinfo\n", "Dry-run diagnostic.\n"),
      result("U    clean.txt\n", "Merge diagnostic.\n"),
    );
    const controller = new AbortController();
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const onStdoutLine = (line: string) => stdoutLines.push(line);
    const onStderrLine = (line: string) => stderrLines.push(line);
    const operations = new BranchMergeOperations(runner, { maxDryRunOutputBytes: 1234, maxCommandOutputBytes: 2345 });
    const plan = await operations.prepareMerge(identity, {
      sourceUrl,
      targetPath,
      revisionRange: "r7:HEAD",
    }, { signal: controller.signal, onStdoutLine, onStderrLine });
    expect(plan).toMatchObject({
      headRevision: 12,
      startRevision: 7,
      endRevision: 12,
      sourceUrl,
      targetPath,
      targetWorkingCopyRoot: workingCopyRoot,
    });
    expect(buildMergeArguments(plan, true)).toEqual([
      "merge", "--dry-run", "--revision", "7:12", "--accept", "postpone", "--non-interactive", "--",
      `${sourceUrl}@12`, targetPath,
    ]);
    expect(buildMergeArguments(plan, false)).not.toContain("--dry-run");
    expect(buildMergeArguments(plan, false)).not.toContain("--force");

    const dryRun = await operations.dryRunMerge(plan, { signal: controller.signal, onStdoutLine, onStderrLine });
    expect(dryRun).toMatchObject({ dryRun: true, conflicted: true, outputBytes: expect.any(Number) });
    expect(dryRun.outputSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(runner.calls[3]?.options).toMatchObject({
      cwd: targetPath,
      maxOutputBytes: 1234,
      signal: controller.signal,
    });

    const actual = await operations.executeMerge(plan, { signal: controller.signal, onStdoutLine, onStderrLine });
    expect(actual).toMatchObject({ dryRun: false, conflicted: false, planStateToken: plan.stateToken });
    expect(runner.calls[4]?.options).toMatchObject({ cwd: targetPath, maxOutputBytes: 2345 });
    for (const callIndex of [0, 1, 2, 3]) {
      expect(runner.calls[callIndex]?.options?.onStdoutLine).toBeUndefined();
      expect(runner.calls[callIndex]?.options?.onStderrLine).toBeUndefined();
    }
    expect(runner.calls[4]?.options?.onStdoutLine).toBe(onStdoutLine);
    expect(runner.calls[4]?.options?.onStderrLine).toBe(onStderrLine);
    expect(stdoutLines).toEqual(["U    clean.txt"]);
    expect(stderrLines).toEqual(["Merge diagnostic."]);
  });

  it("rejects a relative target path, a mismatched target UUID, same-source target, and revisions after pinned HEAD", async () => {
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const relativeRunner = new FakeRunner();
    await expect(new BranchMergeOperations(relativeRunner).prepareMerge(identity, {
      sourceUrl,
      targetPath: "relative/working-copy",
      revisionRange: "1:HEAD",
    })).rejects.toThrow(/absolute working-copy path/i);
    expect(relativeRunner.calls).toEqual([]);

    const workingCopyRoot = path.resolve("unit-fixture", "working-copy");
    const targetPath = path.join(workingCopyRoot, "feature");
    const uuidRunner = new FakeRunner();
    uuidRunner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot, revision: 5 })),
      result(remoteInfoXml({ url: sourceUrl, revision: 5 })),
      result(localInfoXml(targetPath, workingCopyRoot, { uuid: "uuid-other" })),
    );
    await expect(new BranchMergeOperations(uuidRunner).prepareMerge(identity, {
      sourceUrl, targetPath, revisionRange: "1:5",
    })).rejects.toThrow(/UUID/i);

    const sameRunner = new FakeRunner();
    sameRunner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot, revision: 5 })),
      result(remoteInfoXml({ url: sourceUrl, revision: 5 })),
      result(localInfoXml(targetPath, workingCopyRoot, { url: sourceUrl })),
    );
    await expect(new BranchMergeOperations(sameRunner).prepareMerge(identity, {
      sourceUrl, targetPath, revisionRange: "1:5",
    })).rejects.toThrow(/must differ/i);

    const rangeRunner = new FakeRunner();
    rangeRunner.responses.push(result(remoteInfoXml({ url: identity.repositoryRoot, revision: 5 })));
    await expect(new BranchMergeOperations(rangeRunner).prepareMerge(identity, {
      sourceUrl, targetPath, revisionRange: "1:6",
    })).rejects.toThrow(/cannot exceed pinned HEAD/i);
    expect(rangeRunner.calls).toHaveLength(1);
  });

  it("rejects plan mutation before constructing an SVN write command", async () => {
    const runner = new FakeRunner();
    const sourceUrl = `${identity.repositoryRoot}/trunk`;
    const workingCopyRoot = path.resolve("unit-fixture", "working-copy");
    const targetPath = path.join(workingCopyRoot, "feature");
    runner.responses.push(
      result(remoteInfoXml({ url: identity.repositoryRoot, revision: 5 })),
      result(remoteInfoXml({ url: sourceUrl, revision: 5 })),
      result(localInfoXml(targetPath, workingCopyRoot)),
    );
    const operations = new BranchMergeOperations(runner);
    const plan = await operations.prepareMerge(identity, { sourceUrl, targetPath, revisionRange: "1:5" });
    plan.endRevision = 4;
    expect(() => buildMergeArguments(plan, false)).toThrow(/state token/i);
    await expect(operations.executeMerge(plan)).rejects.toThrow(/state token/i);
    expect(runner.calls).toHaveLength(3);
  });
});
