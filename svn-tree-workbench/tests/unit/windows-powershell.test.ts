import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  windowsPowerShellExecutable,
  windowsSystem32Executable,
} from "../../server/src/windows-powershell.js";

describe("trusted Windows system hosts", () => {
  it("resolves PowerShell from the absolute Windows system directory", () => {
    expect(windowsPowerShellExecutable({ SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(path.win32.isAbsolute(windowsPowerShellExecutable({ SystemRoot: "D:\\Windows" }))).toBe(true);
  });

  it.each([
    {},
    { SystemRoot: "" },
    { SystemRoot: "relative\\Windows" },
    { SystemRoot: "\\\\server\\share\\Windows" },
  ])("falls back to the fixed local system root for an unusable environment value", (environment) => {
    expect(windowsPowerShellExecutable(environment)).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("resolves approved System32 executables without accepting a path", () => {
    expect(windowsSystem32Executable("notepad.exe", { SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\notepad.exe",
    );
    expect(() => windowsSystem32Executable("..\\notepad.exe")).toThrow(
      "Windows system executable name is invalid.",
    );
    expect(() => windowsSystem32Executable("tools/notepad.exe")).toThrow(
      "Windows system executable name is invalid.",
    );
    expect(() => windowsSystem32Executable("notepad")).toThrow(
      "Windows system executable name is invalid.",
    );
  });

  it("keeps every production PowerShell consumer on the shared absolute resolver", async () => {
    const consumers = [
      "server/src/file-icons.ts",
      "server/src/working-copy-picker.ts",
      "server/src/script-picker.ts",
      "server/src/automation-runner.ts",
      "server/src/operations/conflict-edit.ts",
    ];

    for (const consumer of consumers) {
      const source = await readFile(path.resolve(consumer), "utf8");
      expect(source, consumer).toContain("windowsPowerShellExecutable()");
      expect(source, consumer).not.toMatch(/["']powershell\.exe["']/iu);
    }
  });

  it("keeps the automation editor on the shared absolute System32 resolver", async () => {
    const source = await readFile(path.resolve("server/src/automation-runner.ts"), "utf8");
    expect(source).toContain('windowsSystem32Executable("notepad.exe")');
    expect(source).not.toMatch(/spawn\(\s*["']notepad\.exe["']/iu);
  });
});
