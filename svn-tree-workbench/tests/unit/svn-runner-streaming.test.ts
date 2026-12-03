import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import iconv from "iconv-lite";
import { SvnCommandError, SvnRunner } from "../../server/src/svn-runner.js";
import {
  createUtf8LineFallbackDecoder,
  encodeNativeText,
  nativeTextEncoding,
} from "../../server/src/windows-encoding.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("SVN runner streaming output", () => {
  it("incrementally decodes native text and emits only complete lines until close", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-runner-stream-"));
    temporaryPaths.push(root);
    const script = path.join(root, "emit-native.cjs");
    const expected = "阶段一\r\n阶段二\n尾部";
    const encoded = encodeNativeText(expected);
    await writeFile(script, [
      `const data = Buffer.from(${JSON.stringify(encoded.toString("base64"))}, "base64");`,
      "let offset = 0;",
      "const timer = setInterval(() => {",
      "  if (offset >= data.length) { clearInterval(timer); return; }",
      "  process.stdout.write(data.subarray(offset, offset + 1));",
      "  offset += 1;",
      "}, 1);",
    ].join("\n"), "utf8");
    const lines: string[] = [];

    const result = await new SvnRunner(process.execPath).run([script], {
      outputEncoding: "native",
      onStdoutLine: (line) => lines.push(line),
    });

    expect(result.stdout).toBe(expected);
    expect(lines).toEqual(["阶段一", "阶段二", "尾部"]);
  });

  it.runIf(["cp936", "gbk"].includes(nativeTextEncoding()))("decodes native-code-page OS error lines in otherwise UTF-8 stderr", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-runner-stderr-"));
    temporaryPaths.push(root);
    const script = path.join(root, "emit-stderr.cjs");
    const head = Buffer.from("svn: E170013: Unable to connect to 'https://例子:8443/svn'\r\n", "utf8");
    const nativeLine = Buffer.from([0x73, 0x76, 0x6e, 0x3a, 0x20, ...iconv.encode("不知道这样的主机。", "gbk"), 0x0d, 0x0a]);
    const data = Buffer.concat([head, nativeLine]);
    await writeFile(script, [
      `const data = Buffer.from(${JSON.stringify(data.toString("base64"))}, "base64");`,
      "for (let offset = 0; offset < data.length; offset += 3) process.stderr.write(data.subarray(offset, offset + 3));",
      "process.exitCode = 1;",
    ].join("\n"), "utf8");
    const lines: string[] = [];

    const failure = await new SvnRunner(process.execPath)
      .run([script], { onStderrLine: (line) => lines.push(line) })
      .catch((error: unknown) => error as SvnCommandError);

    expect(failure).toBeInstanceOf(SvnCommandError);
    expect(lines[0]).toBe("svn: E170013: Unable to connect to 'https://例子:8443/svn'");
    expect(lines[1]).toBe("svn: 不知道这样的主机。");
    expect((failure as SvnCommandError).stderr).not.toContain("�");
  });

  it("decodes per line with an explicit fallback encoding", () => {
    const decoder = createUtf8LineFallbackDecoder("gbk");
    const bytes = Buffer.concat([Buffer.from("ok 中\n", "utf8"), iconv.encode("主机\n连接失败", "gbk")]);
    let text = "";
    for (const byte of bytes) text += decoder.write(Buffer.from([byte]));
    text += decoder.end() ?? "";
    expect(text).toBe("ok 中\n主机\n连接失败");
  });

  it("passes ephemeral credentials through stdin without placing the password in argv", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-runner-auth-"));
    temporaryPaths.push(root);
    const script = path.join(root, "read-auth.cjs");
    await writeFile(script, [
      "const chunks = [];",
      "process.stdin.on('data', (chunk) => chunks.push(chunk));",
      "process.stdin.on('end', () => {",
      "  const input = Buffer.concat(chunks).toString('utf8');",
      "  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), passwordMatches: input === 'temporary-password' }));",
      "});",
    ].join("\n"), "utf8");
    const password = Buffer.from("temporary-password", "utf8");

    const result = await new SvnRunner(process.execPath).run([script, "original-argument"], {
      credentials: { username: "test-user", password },
    });
    const received = JSON.parse(result.stdout) as { args: string[]; passwordMatches: boolean };

    expect(received.passwordMatches).toBe(true);
    expect(received.args).toEqual([
      "--username",
      "test-user",
      "--password-from-stdin",
      "--no-auth-cache",
      "original-argument",
    ]);
    expect(received.args).not.toContain("temporary-password");
    expect(password.toString("utf8")).toBe("temporary-password");
  });

  it("preserves arbitrary stdout bytes for repository file inspection", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-runner-buffer-"));
    temporaryPaths.push(root);
    const script = path.join(root, "emit-buffer.cjs");
    const expected = Buffer.from([0x00, 0xff, 0x41, 0xc3, 0x28, 0x0a]);
    await writeFile(
      script,
      `process.stdout.write(Buffer.from(${JSON.stringify(expected.toString("base64"))}, "base64"));`,
      "utf8",
    );

    const result = await new SvnRunner(process.execPath).run([script], { outputEncoding: "buffer" });

    expect(result.stdout).toBe("");
    expect(result.stdoutBuffer?.equals(expected)).toBe(true);
    expect(result.stderr).toBe("");
  });
});
