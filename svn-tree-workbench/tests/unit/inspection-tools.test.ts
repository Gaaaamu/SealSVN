import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { afterEach, describe, expect, it } from "vitest";
import {
  SvnInspectionTools,
  buildPatchApplyArgs,
  buildPatchExportArgs,
  buildPropertyDeleteArgs,
  buildPropertyListArgs,
  buildPropertySetArgs,
  buildPropertySetFileArgs,
  decodeBlameText,
  inspectPatchApplyOutput,
  mapBlameLines,
  parseBlameXml,
  parsePatchInput,
  parseVerboseProplistXml,
  type InspectionSvnRunner,
} from "../../server/src/inspection-tools.js";
import type { RunSvnOptions, SvnRunResult } from "../../server/src/svn-runner.js";
import { nativeTextEncoding } from "../../server/src/windows-encoding.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function result(stdout = "", stdoutBuffer?: Buffer, stderr = ""): SvnRunResult {
  return { stdout, ...(stdoutBuffer ? { stdoutBuffer } : {}), stderr, exitCode: 0 };
}

class FakeRunner implements InspectionSvnRunner {
  readonly executable = "svn";
  readonly calls: Array<{ args: string[]; options?: RunSvnOptions }> = [];
  readonly responses: SvnRunResult[] = [];
  valueFileContent?: Buffer;
  patchFileContent?: Buffer;

  async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], ...(options ? { options } : {}) });
    const fileIndex = args.indexOf("--file");
    if (fileIndex >= 0) this.valueFileContent = await readFile(args[fileIndex + 1]!);
    if (args[0] === "patch") {
      const separator = args.indexOf("--");
      this.patchFileContent = await readFile(args[separator + 1]!);
    }
    const response = this.responses.shift();
    if (!response) throw new Error("Unexpected SVN call.");
    for (const line of response.stdout.split(/\r?\n/u).filter(Boolean)) options?.onStdoutLine?.(line);
    for (const line of response.stderr.split(/\r?\n/u).filter(Boolean)) options?.onStderrLine?.(line);
    return response;
  }
}

describe("bounded blame parsing and text mapping", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<blame><target path="readme.txt">
  <entry line-number="1"><commit revision="2"><author>alice</author><date>2026-01-01T00:00:00Z</date></commit></entry>
  <entry line-number="2"><commit revision="3"><author>bob</author><date>2026-01-02T00:00:00Z</date></commit></entry>
</target></blame>`;

  it("maps contiguous XML metadata to exact CRLF text lines", () => {
    const metadata = parseBlameXml(xml);
    const content = Buffer.from("first\r\n第二行\r\n", "utf8");
    expect(mapBlameLines(metadata, content)).toMatchObject({
      encoding: "utf8",
      byteLength: content.length,
      eol: "crlf",
      endsWithNewline: true,
      lines: [
        { lineNumber: 1, revision: 2, author: "alice", text: "first" },
        { lineNumber: 2, revision: 3, author: "bob", text: "第二行" },
      ],
    });
  });

  it("maps pure CR text without losing line boundaries", () => {
    const metadata = parseBlameXml(xml);
    const content = Buffer.from("first\rsecond\r", "utf8");
    expect(mapBlameLines(metadata, content)).toMatchObject({
      encoding: "utf8",
      eol: "cr",
      endsWithNewline: true,
      lines: [
        { lineNumber: 1, text: "first" },
        { lineNumber: 2, text: "second" },
      ],
    });
  });

  it("detects BOM encodings, binary data, byte limits, line limits, and metadata mismatches", () => {
    expect(decodeBlameText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello", "utf8")]))).toEqual({
      encoding: "utf8-bom",
      text: "hello",
    });
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello", "utf16le")]);
    expect(decodeBlameText(utf16)).toEqual({ encoding: "utf16le", text: "hello" });
    const bomWithSparseNul = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(`${"a".repeat(100)}\u0000`, "utf8"),
    ]);
    expect(decodeBlameText(bomWithSparseNul)).toEqual({
      encoding: "utf8-bom",
      text: `${"a".repeat(100)}\u0000`,
    });
    for (const signature of [
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]),
      Buffer.from("Rar!", "ascii"),
      Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
      Buffer.from("OggS", "ascii"),
    ]) {
      expect(() => decodeBlameText(signature)).toThrow(/binary/i);
    }
    expect(() => decodeBlameText(Buffer.from("too large"), 2)).toThrow(/safety limit/i);
    expect(() => parseBlameXml(xml, 1)).toThrow(/line count/i);
    expect(() => parseBlameXml(xml.replace('line-number="2"', 'line-number="3"'))).toThrow(/contiguous/i);
    expect(() => mapBlameLines(parseBlameXml(xml), Buffer.from("one\n"))).toThrow(/does not match/i);
  });

  it("runs blame and cat with the same bounded revision and propagates cancellation", async () => {
    const runner = new FakeRunner();
    runner.responses.push(result(xml), result("", Buffer.from("first\nsecond\n")));
    const controller = new AbortController();
    const tools = new SvnInspectionTools(runner);
    const blame = await tools.blame("C:/wc/hello @ world.txt", { startRevision: 1, endRevision: 3 }, { signal: controller.signal });
    expect(blame.lines.map((line) => line.text)).toEqual(["first", "second"]);
    expect(runner.calls[0]!.args).toEqual([
      "blame", "--xml", "--revision", "1:3", "--non-interactive", "--", "C:/wc/hello @ world.txt@",
    ]);
    expect(runner.calls[1]!.args).toEqual([
      "cat", "--ignore-keywords", "--revision", "3", "--non-interactive", "--", "C:/wc/hello @ world.txt@",
    ]);
    expect(runner.calls.every((call) => call.options?.signal === controller.signal)).toBe(true);
    expect(runner.calls[1]!.options?.outputEncoding).toBe("buffer");
  });
});

describe("verbose properties", () => {
  it("preserves text, empty, and base64 values with exact byte counts", () => {
    const xml = `<properties><target path="hello @ 世界.txt">
      <property name="custom:text">hello &amp; 世界</property>
      <property name="custom:empty"></property>
      <property name="custom:binary" encoding="base64">AAH/</property>
    </target></properties>`;
    expect(parseVerboseProplistXml(xml)).toEqual([{
      target: "hello @ 世界.txt",
      properties: [
        { name: "custom:binary", encoding: "base64", value: "AAH/", byteLength: 3, empty: false },
        { name: "custom:empty", encoding: "utf8", value: "", byteLength: 0, empty: true },
        {
          name: "custom:text",
          encoding: "utf8",
          value: "hello & 世界",
          byteLength: Buffer.byteLength("hello & 世界"),
          empty: false,
        },
      ],
    }]);
    expect(() => parseVerboseProplistXml(
      `<properties><target path="x"><property name="bad" encoding="base64">not base64</property></target></properties>`,
    )).toThrow(/base64/i);
    expect(() => parseVerboseProplistXml(
      `<properties><target path="x"><property name="large">123</property></target></properties>`,
      2,
    )).toThrow(/safety limit/i);
  });

  it("builds depth-empty argv and peg-escapes at-sign targets", () => {
    const target = "C:/wc/hello @ 世界.txt";
    expect(buildPropertyListArgs(target)).toEqual([
      "proplist", "--xml", "--verbose", "--depth", "empty", "--non-interactive", "--", `${target}@`,
    ]);
    expect(buildPropertySetArgs(target, "custom:name", "hello\nworld")).toEqual([
      "propset", "--depth", "empty", "--non-interactive", "custom:name", "hello\nworld", "--", `${target}@`,
    ]);
    expect(buildPropertySetFileArgs(target, "custom:name", "C:/Temp/value.bin")).toEqual([
      "propset", "--depth", "empty", "--file", "C:/Temp/value.bin", "--non-interactive", "custom:name", "--", `${target}@`,
    ]);
    expect(buildPropertyDeleteArgs(target, "custom:name")).toEqual([
      "propdel", "--depth", "empty", "--non-interactive", "custom:name", "--", `${target}@`,
    ]);
  });

  it("uses a short-lived file so empty and binary property values remain exact", async () => {
    const runner = new FakeRunner();
    runner.responses.push(result());
    const tools = new SvnInspectionTools(runner);
    const value = Buffer.from([0, 1, 2, 255]);
    await tools.setProperty("C:/wc/file.txt", "custom:binary", value);
    expect(runner.valueFileContent).toEqual(value);
    expect(runner.calls[0]!.args).toEqual(expect.arrayContaining([
      "propset", "--depth", "empty", "--file", expect.any(String), "custom:binary", "--", "C:/wc/file.txt",
    ]));
  });

  it("streams property write output without leaking property reads", async () => {
    const runner = new FakeRunner();
    runner.responses.push(
      result("<properties><target path=\"C:/wc/file.txt\"><property name=\"custom:name\">old</property></target></properties>"),
      result("property set\n", undefined, "set diagnostic\n"),
      result("property deleted\n", undefined, "delete diagnostic\n"),
    );
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const onStdoutLine = (line: string) => stdoutLines.push(line);
    const onStderrLine = (line: string) => stderrLines.push(line);
    const execution = { onStdoutLine, onStderrLine };
    const tools = new SvnInspectionTools(runner);

    await tools.listProperties("C:/wc/file.txt", execution);
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([]);
    await tools.setProperty("C:/wc/file.txt", "custom:name", "new", execution);
    await tools.deleteProperty("C:/wc/file.txt", "custom:name", execution);

    expect(runner.calls[0]?.options?.onStdoutLine).toBeUndefined();
    expect(runner.calls[0]?.options?.onStderrLine).toBeUndefined();
    for (const callIndex of [1, 2]) {
      expect(runner.calls[callIndex]?.options?.onStdoutLine).toBe(onStdoutLine);
      expect(runner.calls[callIndex]?.options?.onStderrLine).toBe(onStderrLine);
    }
    expect(stdoutLines).toEqual(["property set", "property deleted"]);
    expect(stderrLines).toEqual(["set diagnostic", "delete diagnostic"]);
  });
});

describe("patch parsing and execution", () => {
  const svnPatch = `Index: folder/hello @ 世界.txt
===================================================================
--- folder/hello @ 世界.txt\t(revision 3)
+++ folder/hello @ 世界.txt\t(working copy)
@@ -1 +1 @@
-before
+after
`;

  it("extracts SVN Index and unified paths, hashes the exact UTF-8 input, and resolves inside the root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-unit-"));
    temporaryRoots.push(root);
    const parsed = parsePatchInput(svnPatch, { workingCopyRoot: root });
    expect(parsed).toMatchObject({
      byteLength: Buffer.byteLength(svnPatch),
      strip: 0,
      paths: [{ source: "folder/hello @ 世界.txt", path: "folder/hello @ 世界.txt" }],
    });
    expect(parsed.paths[0]!.absolutePath).toBe(path.join(root, "folder", "hello @ 世界.txt"));
    expect(parsed.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(() => parsePatchInput(svnPatch, { maxBytes: 8 })).toThrow(/safety limit/i);
  });

  it("rejects every unpaired surrogate before UTF-8 patch encoding", () => {
    expect(() => parsePatchInput(`${svnPatch}\ud800`)).toThrow(/invalid Unicode/i);
    expect(() => parsePatchInput(`${svnPatch}\ud800x`)).toThrow(/invalid Unicode/i);
    expect(() => parsePatchInput(`\udc00${svnPatch}`)).toThrow(/invalid Unicode/i);
    expect(parsePatchInput(svnPatch.replace("+after", "+after 😀")).paths).toEqual([
      expect.objectContaining({ path: "folder/hello @ 世界.txt" }),
    ]);
  });

  it("supports quoted Git headers and an explicit strip count", () => {
    const patch = `diff --git "a/folder/file name.txt" "b/folder/file name.txt"
--- "a/folder/file name.txt"
+++ "b/folder/file name.txt"
@@ -1 +1 @@
-old
+new
`;
    expect(parsePatchInput(patch, { strip: 1 }).paths).toEqual([
      expect.objectContaining({ path: "folder/file name.txt" }),
    ]);
  });

  it("decodes Git C-style octal UTF-8 path quoting before containment checks", () => {
    const quoted = String.raw`"a/\344\270\226\347\225\214.txt"`;
    const patch = `diff --git ${quoted} ${quoted}\n--- ${quoted}\n+++ ${quoted}\n@@ -1 +1 @@\n-old\n+new\n`;
    expect(parsePatchInput(patch, { strip: 1 }).paths).toEqual([
      expect.objectContaining({ path: "世界.txt" }),
    ]);
  });

  it("does not confuse hunk content with a file header, but checks a following header after counts are complete", () => {
    const safe = `Index: safe.txt\n--- safe.txt\t(revision 1)\n+++ safe.txt\t(working copy)\n@@ -1 +1 @@\n--- innocent content\n++replacement\n`;
    expect(parsePatchInput(safe).paths).toEqual([expect.objectContaining({ path: "safe.txt" })]);
    const appendedEscape = `${safe}--- ../outside.txt\t(nonexistent)\n+++ ../outside.txt\t(working copy)\n@@ -0,0 +1 @@\n+escape\n`;
    expect(() => parsePatchInput(appendedEscape)).toThrow(/traversal/i);
  });

  it.each([
    ["parent traversal", `Index: ../outside.txt\n--- ../outside.txt\n+++ ../outside.txt\n`],
    ["nested traversal", `Index: a/../../outside.txt\n--- a/../../outside.txt\n+++ a/../../outside.txt\n`],
    ["POSIX absolute", `Index: /tmp/outside.txt\n--- /tmp/outside.txt\n+++ /tmp/outside.txt\n`],
    ["Windows absolute", `Index: C:/outside.txt\n--- C:/outside.txt\n+++ C:/outside.txt\n`],
    ["backslash escape", `Index: ..\\outside.txt\n--- ..\\outside.txt\n+++ ..\\outside.txt\n`],
    ["NUL", "Index: safe.txt\n--- safe.txt\n+++ safe.txt\n\0"],
    ["no supported header", "this is not a patch\n"],
    ["binary", "Index: image.bin\nGIT binary patch\n"],
  ])("rejects %s patch input before SVN runs", (_label, patch) => {
    expect(() => parsePatchInput(patch)).toThrow();
  });

  it("builds exact export and dry-run/apply argv", () => {
    expect(buildPatchExportArgs(["C:/wc/a.txt", "C:/wc/at@file.txt"])).toEqual([
      "diff", "--depth", "infinity", "--non-interactive", "--", "C:/wc/a.txt", "C:/wc/at@file.txt@",
    ]);
    expect(buildPatchApplyArgs("C:/Temp/input.patch", "C:/wc", { strip: 1, dryRun: true })).toEqual([
      "patch", "--dry-run", "--strip", "1", "--non-interactive", "--", "C:/Temp/input.patch", "C:/wc",
    ]);
    expect(buildPatchApplyArgs("C:/Temp/input.patch", "C:/wc")).toEqual([
      "patch", "--non-interactive", "--", "C:/Temp/input.patch", "C:/wc",
    ]);
  });

  it("returns an empty export when the working copy has no differences", async () => {
    const runner = new FakeRunner();
    runner.responses.push(result("", Buffer.alloc(0)));
    const exported = await new SvnInspectionTools(runner).exportPatch(["."]);
    expect(exported).toEqual({
      patch: "",
      patchBase64: "",
      byteLength: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      targets: ["."],
    });
    expect(() => parsePatchInput(exported.patch)).toThrow(/empty/i);
  });

  it("scope-diffs and filters exact selected blocks when an at-sign path cannot be passed to svn diff", async () => {
    const selected = "folder/selected @ 世界.txt";
    const patch = `Index: ${selected}\r\n===\r\n--- ${selected}\t(revision 1)\r\n+++ ${selected}\t(working copy)\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\nIndex: unrelated.txt\r\n===\r\n--- unrelated.txt\t(revision 1)\r\n+++ unrelated.txt\t(working copy)\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n`;
    const runner = new FakeRunner();
    runner.responses.push(result("", iconv.encode(patch, nativeTextEncoding())));
    const exported = await new SvnInspectionTools(runner).exportPatch([selected], { cwd: "C:/wc" });
    expect(runner.calls[0]!.args).toEqual([
      "diff", "--depth", "infinity", "--non-interactive", "--", ".",
    ]);
    expect(exported.patch).toContain(`Index: ${selected}`);
    expect(exported.patch).not.toContain("unrelated.txt");
  });

  it("classifies skipped, rejected, failed-hunk, and conflict output for fail-closed callers", () => {
    expect(inspectPatchApplyOutput("U         file.txt\n")).toEqual({ conflicted: false, failed: false, issues: [] });
    expect(inspectPatchApplyOutput("Skipped missing target: 'missing.txt'\n")).toMatchObject({
      conflicted: false,
      failed: true,
      issues: ["Skipped missing target: 'missing.txt'"],
    });
    expect(inspectPatchApplyOutput("C         file.txt\nSummary of conflicts:\n  Text conflicts: 1\n")).toMatchObject({
      conflicted: true,
      failed: true,
    });
    expect(inspectPatchApplyOutput(">         rejected hunk @@ -1 +1 @@\n")).toMatchObject({ failed: true });
  });

  it("passes AbortSignal and bounded output options through patch apply", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-apply-"));
    temporaryRoots.push(root);
    const runner = new FakeRunner();
    runner.responses.push(result("U         folder/file.txt\n"));
    const controller = new AbortController();
    const tools = new SvnInspectionTools(runner, { maxPatchOutputBytes: 4096 });
    const patch = `Index: folder/file.txt\n--- folder/file.txt\t(revision 1)\n+++ folder/file.txt\t(working copy)\n@@ -0,0 +1 @@\n+hello\n`;
    const applied = await tools.applyPatch({ patch, workingCopyRoot: root, dryRun: true }, { signal: controller.signal });
    expect(applied).toMatchObject({ dryRun: true, output: "U         folder/file.txt\n" });
    expect(runner.calls[0]!.args).toEqual([
      "patch", "--dry-run", "--non-interactive", "--", expect.stringMatching(/input\.patch$/u), await realRoot(root),
    ]);
    expect(runner.calls[0]!.options).toMatchObject({ signal: controller.signal, maxOutputBytes: 4096, outputEncoding: "native" });
  });

  it("streams only non-dry-run patch output", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-streaming-"));
    temporaryRoots.push(root);
    const runner = new FakeRunner();
    runner.responses.push(
      result("U         folder/file.txt\n", undefined, "dry-run diagnostic\n"),
      result("U         folder/file.txt\n", undefined, "apply diagnostic\n"),
    );
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const onStdoutLine = (line: string) => stdoutLines.push(line);
    const onStderrLine = (line: string) => stderrLines.push(line);
    const tools = new SvnInspectionTools(runner);
    const patch = `Index: folder/file.txt\n--- folder/file.txt\t(revision 1)\n+++ folder/file.txt\t(working copy)\n@@ -0,0 +1 @@\n+hello\n`;

    await tools.applyPatch(
      { patch, workingCopyRoot: root, dryRun: true },
      { onStdoutLine, onStderrLine },
    );
    expect(stdoutLines).toEqual([]);
    expect(stderrLines).toEqual([]);
    await tools.applyPatch(
      { patch, workingCopyRoot: root, dryRun: false },
      { onStdoutLine, onStderrLine },
    );

    expect(runner.calls[0]?.options?.onStdoutLine).toBeUndefined();
    expect(runner.calls[0]?.options?.onStderrLine).toBeUndefined();
    expect(runner.calls[1]?.options?.onStdoutLine).toBe(onStdoutLine);
    expect(runner.calls[1]?.options?.onStderrLine).toBe(onStderrLine);
    expect(stdoutLines).toEqual(["U         folder/file.txt"]);
    expect(stderrLines).toEqual(["apply diagnostic"]);
  });

  it("transcodes UTF-8 Buffer headers to the native SVN path encoding without changing UTF-8 hunk text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-encoding-"));
    temporaryRoots.push(root);
    const runner = new FakeRunner();
    runner.responses.push(result("U         世界.txt\n"));
    const patch = `Index: 世界.txt\n--- 世界.txt\t(revision 1)\n+++ 世界.txt\t(working copy)\n@@ -0,0 +1 @@\n+正文🙂\n`;
    await new SvnInspectionTools(runner).applyPatch({ patch: Buffer.from(patch, "utf8"), workingCopyRoot: root, dryRun: true });
    const raw = runner.patchFileContent!;
    const firstLineEnd = raw.indexOf(0x0a);
    expect(iconv.decode(raw.subarray(0, firstLineEnd), nativeTextEncoding())).toBe("Index: 世界.txt");
    expect(raw.subarray(firstLineEnd + 1).includes(Buffer.from("正文🙂", "utf8"))).toBe(true);
  });

  it("rejects a canonical junction escape and a pre-cancelled apply before SVN runs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-root-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "svn-inspection-outside-"));
    temporaryRoots.push(root, outside);
    await mkdir(path.join(outside, "nested"));
    await symlink(outside, path.join(root, "link"), process.platform === "win32" ? "junction" : "dir");
    const patch = `Index: link/nested/file.txt\n--- link/nested/file.txt\t(nonexistent)\n+++ link/nested/file.txt\t(working copy)\n@@ -0,0 +1 @@\n+hello\n`;
    const escapeRunner = new FakeRunner();
    await expect(new SvnInspectionTools(escapeRunner).applyPatch({ patch, workingCopyRoot: root }))
      .rejects.toThrow(/outside the working-copy root/i);
    expect(escapeRunner.calls).toEqual([]);

    const cancelledRunner = new FakeRunner();
    const controller = new AbortController();
    controller.abort();
    await expect(new SvnInspectionTools(cancelledRunner).applyPatch(
      { patch: svnPatch, workingCopyRoot: root },
      { signal: controller.signal },
    )).rejects.toThrow(/cancelled/i);
    expect(cancelledRunner.calls).toEqual([]);
  });
});

async function realRoot(root: string): Promise<string> {
  return path.resolve(root);
}
