import { mkdtemp, mkdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isNativePathInside,
  isWindowsPathInside,
  resolvePathWithin,
  toSvnPathArgument,
} from "../../server/src/path-security.js";
import {
  DIFF_STDERR_HEADROOM_BYTES,
  MAX_DIFF_COMMAND_OUTPUT_BYTES,
  MAX_DIFF_OUTPUT_BYTES,
  MAX_DIFF_OUTPUT_LINES,
  parseUnifiedDiff,
} from "../../server/src/diff.js";
import { SessionManager } from "../../server/src/session-manager.js";
import { SvnService } from "../../server/src/svn-service.js";
import type { RunSvnOptions, SvnRunResult } from "../../server/src/svn-runner.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("Windows path boundaries", () => {
  it("accepts descendants case-insensitively and rejects prefix collisions", () => {
    expect(isWindowsPathInside("D:\\Work Copy", "d:\\work copy\\trunk\\A.txt")).toBe(true);
    expect(isWindowsPathInside("D:\\Work Copy", "D:\\Work Copy\\..file")).toBe(true);
    expect(isWindowsPathInside("D:\\Work Copy", "D:\\Work Copy\\..config\\settings.json")).toBe(true);
    expect(isWindowsPathInside("D:\\Work Copy", "D:\\Work Copy Evil\\A.txt")).toBe(false);
    expect(isWindowsPathInside("D:\\Work Copy", "D:\\Other\\A.txt")).toBe(false);
  });

  it("distinguishes dot-dot-prefixed names from actual parent traversal", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-dot-dot-name-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    const dotDotFile = path.join(scope, "..file");
    const dotDotDirectory = path.join(scope, "..config");
    await writeFile(dotDotFile, "inside");
    await mkdir(dotDotDirectory);

    expect(isNativePathInside(scope, dotDotFile)).toBe(true);
    expect(isNativePathInside(scope, path.join(dotDotDirectory, "settings.json"))).toBe(true);
    expect(isNativePathInside(scope, path.join(scope, "..", "outside.txt"))).toBe(false);
    await expect(resolvePathWithin("..file", scope, root)).resolves.toBe(dotDotFile);
  });

  it("rejects traversal and junction-style canonical escapes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-path-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    await expect(resolvePathWithin("../outside.txt", scope, root)).rejects.toThrow(/outside/i);
  });

  it("escapes SVN peg-revision syntax without shell interpolation", () => {
    expect(toSvnPathArgument("C:\\wc\\file@2.txt")).toBe("C:\\wc\\file@2.txt@");
    expect(toSvnPathArgument("C:\\wc\\file.txt")).toBe("C:\\wc\\file.txt");
  });
});

describe("unified diff parsing", () => {
  it("pins the parser and command output budgets", () => {
    expect(MAX_DIFF_OUTPUT_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_DIFF_OUTPUT_LINES).toBe(100_000);
    expect(DIFF_STDERR_HEADROOM_BYTES).toBe(64 * 1024);
    expect(MAX_DIFF_COMMAND_OUTPUT_BYTES).toBe(MAX_DIFF_OUTPUT_BYTES + DIFF_STDERR_HEADROOM_BYTES);
  });

  it("tracks old and new line numbers", () => {
    const diff = parseUnifiedDiff("--- a.txt\n+++ a.txt\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n", "a.txt");
    expect(diff.lines.find((line) => line.type === "remove")).toMatchObject({ oldLine: 1, text: "old" });
    expect(diff.lines.find((line) => line.type === "add")).toMatchObject({ newLine: 1, text: "new" });
    expect(diff.lines.find((line) => line.type === "context")).toMatchObject({ oldLine: 2, newLine: 2 });
  });

  it("marks SVN binary output as binary", () => {
    expect(parseUnifiedDiff("Cannot display: file marked as a binary type.\n", "asset.uasset").binary).toBe(true);
  });

  it("fails closed above the UTF-8 byte limit before classifying binary output", () => {
    const binaryMarker = "Cannot display: file marked as a binary type.";
    const exactLimit = binaryMarker + "x".repeat(MAX_DIFF_OUTPUT_BYTES - Buffer.byteLength(binaryMarker, "utf8"));

    const exactLimitDiff = parseUnifiedDiff(exactLimit, "asset.uasset");
    expect(exactLimitDiff.path).toBe("asset.uasset");
    expect(exactLimitDiff.binary).toBe(true);
    expect(exactLimitDiff.lines).toEqual([]);
    expect(() => parseUnifiedDiff(`${exactLimit}x`, "asset.uasset"))
      .toThrow("SVN diff output exceeded the safety limit.");

    const multibyteOverLimit = "界".repeat(Math.floor(MAX_DIFF_OUTPUT_BYTES / 3) + 1);
    expect(multibyteOverLimit.length).toBeLessThan(MAX_DIFF_OUTPUT_BYTES);
    expect(() => parseUnifiedDiff(multibyteOverLimit, "unicode.txt"))
      .toThrow("SVN diff output exceeded the safety limit.");
  });

  it("counts normalized and trailing lines without allocating an oversized line array", () => {
    const binaryMarker = "Cannot display: file marked as a binary type.";
    const exactLimit = binaryMarker + "\n".repeat(MAX_DIFF_OUTPUT_LINES - 1);

    expect(parseUnifiedDiff(exactLimit, "asset.uasset").binary).toBe(true);
    expect(() => parseUnifiedDiff(`${exactLimit}\n`, "asset.uasset"))
      .toThrow("SVN diff line count exceeded the safety limit.");

    const crlf = parseUnifiedDiff("--- a.txt\r\n+++ a.txt\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n", "a.txt");
    expect(crlf.lines.find((line) => line.type === "remove")).toMatchObject({ oldLine: 1, text: "old" });
    expect(crlf.lines.find((line) => line.type === "add")).toMatchObject({ newLine: 1, text: "new" });
  });
});

describe("SVN diff execution", () => {
  it("uses a local file stat instead of rescanning the whole working copy for binary size", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-diff-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "asset.bin");
    await mkdir(scope);
    await writeFile(file, Buffer.alloc(4096, 1));
    const commands: string[] = [];
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        commands.push(args[0] ?? "");
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff") return { stdout: "Cannot display: file marked as a binary type.\n", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };

    const diff = await new SvnService(fakeRunner).diff(scope, "asset.bin");

    expect(diff).toMatchObject({ path: "asset.bin", binary: true, size: 4096 });
    expect(commands).toEqual(["info", "diff"]);
  });

  it("caps working-copy and revision diff commands with stderr headroom", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-diff-runner-limit-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const calls: Array<{ args: readonly string[]; options?: RunSvnOptions }> = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
        calls.push({ args, ...(options ? { options } : {}) });
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff") {
          return { stdout: "--- file.txt\n+++ file.txt\n@@ -1 +1 @@\n-old\n+new\n", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const controller = new AbortController();
    const credentials = { username: "tester", password: Buffer.from("secret") };

    await service.diff(scope, "file.txt", controller.signal);
    await service.revisionDiff(scope, 7, { signal: controller.signal, credentials });

    const diffCalls = calls.filter(({ args }) => args[0] === "diff");
    expect(diffCalls).toHaveLength(2);
    expect(diffCalls[0]?.options).toMatchObject({
      cwd: scope,
      timeoutMs: 60_000,
      maxOutputBytes: MAX_DIFF_COMMAND_OUTPUT_BYTES,
      signal: controller.signal,
    });
    expect(diffCalls[1]?.options).toMatchObject({
      cwd: scope,
      timeoutMs: 90_000,
      maxOutputBytes: MAX_DIFF_COMMAND_OUTPUT_BYTES,
      signal: controller.signal,
      credentials,
    });
  });

  it("rechecks fake runner output for both diff paths instead of trusting maxOutputBytes enforcement", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-diff-parser-limit-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff") {
          return { stdout: "line\n".repeat(MAX_DIFF_OUTPUT_LINES), stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };

    const service = new SvnService(fakeRunner);
    await expect(service.diff(scope, "file.txt"))
      .rejects.toThrow("SVN diff line count exceeded the safety limit.");
    await expect(service.revisionDiff(scope, 7))
      .rejects.toThrow("SVN diff line count exceeded the safety limit.");
  });
});

describe("commit confirmation state", () => {
  it("binds the local approval summary to the stored preview and owning session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-approval-binding-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("owner", scope, ["file.txt"], "Approval binding");

    const approval = service.writeApprovalRequest("owner", preview.previewId, "commit");
    expect(approval).toMatchObject({
      sessionId: "owner",
      previewId: preview.previewId,
      expiresAt: preview.expiresAt,
      category: "commit",
      kind: "commit",
      paths: ["file.txt"],
      details: expect.arrayContaining([expect.objectContaining({ id: "commit-message", label: "Commit message", value: "Approval binding" })]),
    });
    expect(approval.operationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(service.writeApprovalRequest("owner", preview.previewId, "commit").operationDigest).toBe(approval.operationDigest);
    expect(() => service.writeApprovalRequest("other-session", preview.previewId, "commit")).toThrow(/another session/i);
    await expect(service.executeCommit("other-session", preview.previewId)).rejects.toThrow(/invalid|used/i);
    expect(service.writeApprovalRequest("owner", preview.previewId, "commit").operationDigest).toBe(approval.operationDigest);
    expect(() => service.writeApprovalRequest("owner", preview.previewId, "add")).toThrow(/invalid/i);

    service.discardWritePreview("owner", preview.previewId);
    expect(() => service.writeApprovalRequest("owner", preview.previewId, "commit")).toThrow(/invalid/i);
  });

  it("forwards the request signal to every SVN command a Commit or Add preview runs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-preview-signal-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const modifiedFile = path.join(scope, "file.txt");
    const unversionedFile = path.join(scope, "new.txt");
    await mkdir(scope);
    await writeFile(modifiedFile, "content", "utf8");
    await writeFile(unversionedFile, "new content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${modifiedFile}"><wc-status item="modified" props="none" revision="1" /></entry><entry path="${unversionedFile}"><wc-status item="unversioned" props="none" /></entry></target></status>`;
    const seen: Array<{ command: string; signal: AbortSignal | undefined }> = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], options: RunSvnOptions): Promise<SvnRunResult> {
        seen.push({ command: args[0]!, signal: options.signal });
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const controller = new AbortController();

    await service.previewCommit("owner", scope, ["file.txt"], "Signal", undefined, controller.signal);
    await service.previewAdd("owner", scope, ["new.txt"], undefined, controller.signal);

    expect(seen.map((entry) => entry.command)).toEqual(expect.arrayContaining(["info", "status", "diff"]));
    // The plain local status scan is shared by concurrent callers, so it runs
    // under its own signal, which is aborted once every caller has cancelled
    // (tests/unit/local-status-scan.test.ts). Every other command gets the
    // request signal directly.
    expect(seen.filter((entry) => entry.command !== "status" && entry.signal !== controller.signal)).toEqual([]);
    expect(seen.filter((entry) => entry.command === "status" && !entry.signal)).toEqual([]);
  });

  it("does not let another session consume Add or generic operation previews", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-preview-owner-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const unversionedFile = path.join(scope, "new.txt");
    await mkdir(scope);
    await writeFile(unversionedFile, "new content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${unversionedFile}"><wc-status item="unversioned" props="none" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);

    const addPreview = await service.previewAdd("owner", scope, ["new.txt"]);
    await expect(service.executeAdd("other-session", addPreview.previewId)).rejects.toThrow(/invalid|used/i);
    expect(service.writeApprovalRequest("owner", addPreview.previewId, "add")).toMatchObject({
      sessionId: "owner",
      previewId: addPreview.previewId,
      kind: "add",
    });

    const operationPreview = await service.previewOperation("owner", root, undefined, {
      kind: "checkout",
      repositoryUrl: "file:///repo/trunk",
      destination: path.join(root, "checkout-target"),
      revision: "HEAD",
      depth: "infinity",
      includeExternals: false,
    });
    await expect(service.executeOperation("other-session", operationPreview.previewId)).rejects.toThrow(/invalid|used/i);
    expect(service.writeApprovalRequest("owner", operationPreview.previewId, "operation")).toMatchObject({
      sessionId: "owner",
      previewId: operationPreview.previewId,
      kind: "checkout",
    });
  });

  it("cancels execution when selected status changes after preview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    let statusCalls = 0;
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") {
          statusCalls += 1;
          const item = statusCalls === 1 ? "modified" : "conflicted";
          return {
            stdout: `<status><target path="${scope}"><entry path="${file}"><wc-status item="${item}" props="none" revision="1" /></entry></target></status>`,
            stderr: "",
            exitCode: 0,
          };
        }
        if (args[0] === "diff" && args.includes("--properties-only")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Test commit");
    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);
    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/invalid|used/i);
  });

  it("cancels execution when same-length file content changes after preview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-content-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "alpha", "utf8");
    const originalTimes = await stat(file);
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Test content fingerprint");

    await writeFile(file, "bravo", "utf8");
    await utimes(file, originalTimes.atime, originalTimes.mtime);

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);
  });

  it("accepts a same-content file rewrite even when its mtime changes after preview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-same-content-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "alpha", "utf8");
    const originalTimes = await stat(file);
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") return { stdout: "Committed revision 2.\n", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Same content rewrite");

    await writeFile(file, "alpha", "utf8");
    const changedTime = new Date(originalTimes.mtimeMs + 4_000);
    await utimes(file, changedTime, changedTime);
    expect((await stat(file)).mtimeMs).not.toBe(originalTimes.mtimeMs);

    await expect(service.executeCommit("session", preview.previewId)).resolves.toMatchObject({ revision: 2 });
  });

  it("keeps directory mtime in the commit fingerprint", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-directory-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const directory = path.join(scope, "added-directory");
    await mkdir(directory, { recursive: true });
    const originalTimes = await stat(directory);
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${directory}"><wc-status item="added" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["added-directory"], "Directory metadata");

    const changedTime = new Date(originalTimes.mtimeMs + 4_000);
    await utimes(directory, changedTime, changedTime);

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);
    expect((service as unknown as { commitPreviews: Map<string, unknown>; activeWrites: Set<string> }).commitPreviews).toHaveLength(0);
    expect((service as unknown as { commitPreviews: Map<string, unknown>; activeWrites: Set<string> }).activeWrites).toHaveLength(0);
    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/invalid|used/i);
  });

  it("rejects an expired commit preview without calling svn commit", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-expired-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    let commitCalls = 0;
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") {
          commitCalls += 1;
          return { stdout: "Committed revision 2.\n", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Expired commit preview");
    const internal = service as unknown as { commitPreviews: Map<string, { expiresAt: string }> };
    internal.commitPreviews.get(preview.previewId)!.expiresAt = new Date(Date.now() - 1).toISOString();

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/expired/i);
    expect(commitCalls).toBe(0);
  });

  it("allows a fresh preview and commit after a content-change rejection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repreview-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "alpha", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") return { stdout: "Committed revision 2.\n", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "First preview");

    await writeFile(file, "bravo", "utf8");
    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);

    // The rejection must not poison the selection: a fresh preview of the
    // current state proceeds normally.
    const second = await service.previewCommit("session", scope, ["file.txt"], "Second preview");
    await expect(service.executeCommit("session", second.previewId)).resolves.toMatchObject({ revision: 2 });
  });

  it("cancels execution when selected path properties change after preview", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-property-confirm-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope);
    await writeFile(file, "content", "utf8");
    let propertyDiffCalls = 0;
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="modified" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], _options?: RunSvnOptions): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) {
          propertyDiffCalls += 1;
          return {
            stdout: propertyDiffCalls === 1 ? "Property changes on: file.txt\n" : "Property changes on: file.txt\nAdded: review-state\n   + ready\n",
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Test property fingerprint");

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/status or content changed/i);
  });
});

describe("operation message validation", () => {
  it("rejects NUL and over-limit UTF-8 lock messages before running SVN", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-lock-message-"));
    temporaryPaths.push(root);
    const commands: string[][] = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        commands.push([...args]);
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const request = (message: string) => service.previewOperation("session", root, root, {
      kind: "lock",
      paths: ["file.txt"],
      message,
    });

    await expect(request("review\0message")).rejects.toThrow(/NUL character/i);
    await expect(request(`  ${"界".repeat(349_526)}  `)).rejects.toThrow(/too large/i);
    expect(commands).toEqual([]);
  });
});

describe("generic read-only policy", () => {
  it("protects only injected roots and does not special-case project names", () => {
    const root = path.resolve(os.tmpdir(), "svn-tree-policy-test");
    const protectedRoot = path.join(root, "Protected Working Copy");
    const unrelatedProjectRoot = path.join(root, "OtherProject");
    const service = new SvnService(undefined, { readOnlyRoots: [protectedRoot] });

    expect(service.isPathWriteProtected(path.join(protectedRoot, "trunk", "file.txt"))).toBe(true);
    expect(service.isPathWriteProtected(unrelatedProjectRoot)).toBe(false);
  });

  it("cannot be bypassed through a directory link alias", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-policy-link-"));
    temporaryPaths.push(root);
    const realRoot = path.join(root, "real-working-copy");
    const aliasRoot = path.join(root, "linked-working-copy");
    await mkdir(realRoot);
    await symlink(realRoot, aliasRoot, process.platform === "win32" ? "junction" : "dir");

    const policyUsesRealPath = new SvnService(undefined, { readOnlyRoots: [realRoot] });
    expect(policyUsesRealPath.isPathWriteProtected(path.join(aliasRoot, "nested", "file.txt"))).toBe(true);

    const policyUsesAlias = new SvnService(undefined, { readOnlyRoots: [aliasRoot] });
    expect(policyUsesAlias.isPathWriteProtected(path.join(realRoot, "nested", "file.txt"))).toBe(true);
  });

  it("keeps an explicitly read-only launcher session read-only after attaching a working copy", async () => {
    const basePath = path.resolve(os.tmpdir(), "svn-tree-session-base");
    const workingCopyRoot = path.join(basePath, "working-copy");
    const info: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "file:///repo",
      repositoryUrl: "file:///repo/trunk",
      repositoryUuid: "uuid",
      revision: 1,
    };
    const fakeService = {
      validateCheckoutBase: async () => basePath,
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => basePath,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(fakeService);
    const session = await sessions.createLauncher(basePath, true);

    await sessions.attachWorkingCopy(session, workingCopyRoot);

    expect(session.readOnlyRequested).toBe(true);
    expect(session.readOnly).toBe(true);
    expect(session.mode).toBe("working-copy");
  });
});
