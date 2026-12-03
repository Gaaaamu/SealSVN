import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NativeOutputLineDecoder, WindowsAutomationScriptRunner } from "../../server/src/automation-runner.js";
import { encodeNativeText } from "../../server/src/windows-encoding.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("automation script output", () => {
  it("incrementally decodes native Windows text before emitting complete lines", () => {
    const lines: string[] = [];
    const decoder = new NativeOutputLineDecoder((line) => lines.push(line));
    const output = encodeNativeText("编译完成\r\n下一步\n尾部");

    for (const byte of output) decoder.write(Buffer.from([byte]));
    decoder.end();

    expect(lines).toEqual(["编译完成", "下一步", "尾部"]);
  });

  it.runIf(process.platform === "win32")("finishes when the script host exits even if it launched a background process", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-exit-"));
    temporaryPaths.push(root);
    const script = path.join(root, "launch-background.cmd");
    await writeFile(script, [
      "@echo off",
      "start \"\" /b /d \"%SystemRoot%\" powershell.exe -NoLogo -NoProfile -Command \"Start-Sleep -Seconds 8\"",
      "echo Script host completed",
      "exit /b 0",
    ].join("\r\n"), "utf8");
    const lines: string[] = [];
    const startedAt = Date.now();

    await new WindowsAutomationScriptRunner().run({
      scriptPath: script,
      extension: ".cmd",
      workingDirectory: root,
      signal: new AbortController().signal,
      onStdoutLine: (line) => lines.push(line),
      onStderrLine: () => undefined,
    });

    // The background child is deliberately longer than this envelope. The
    // envelope absorbs a cold PowerShell launch under a full suite while still
    // proving that the runner settles on the script-host exit, not child EOF.
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(lines).toContain("Script host completed");
  });
});
