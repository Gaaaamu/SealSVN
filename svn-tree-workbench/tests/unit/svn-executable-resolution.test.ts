import path from "node:path";
import { describe, expect, it } from "vitest";
import { findSvnExecutable } from "../../server/src/svn-runner.js";

function windowsResolver(
  environment: Readonly<Record<string, string | undefined>>,
  executableFiles: readonly string[],
  explicit?: string,
): string {
  const files = new Set(executableFiles.map((candidate) => path.win32.normalize(candidate).toLocaleLowerCase()));
  return findSvnExecutable(explicit, {
    platform: "win32",
    environment,
    isExecutableFile: (candidate) => files.has(path.win32.normalize(candidate).toLocaleLowerCase()),
    canonicalize: (candidate) => path.win32.normalize(candidate),
  });
}

describe("SVN executable resolution", () => {
  it("rejects relative explicit and environment configuration", () => {
    expect(() => windowsResolver({}, [], "svn.exe"))
      .toThrow("SVN executable configuration must be an absolute path.");
    expect(() => windowsResolver({ SVN_TREE_WORKBENCH_SVN: "tools\\svn.exe" }, []))
      .toThrow("SVN executable configuration must be an absolute path.");
  });

  it("uses an existing explicit absolute executable without consulting PATH", () => {
    expect(windowsResolver(
      { Path: "C:\\PathTools" },
      ["C:\\Configured\\svn.exe", "C:\\PathTools\\svn.exe"],
      "C:\\Configured\\svn.exe",
    )).toBe("C:\\Configured\\svn.exe");
  });

  it("rejects a configured executable whose canonical path is not absolute", () => {
    expect(() => findSvnExecutable("C:\\Configured\\svn.exe", {
      platform: "win32",
      environment: {},
      isExecutableFile: () => true,
      canonicalize: () => "relative\\svn.exe",
    })).toThrow("SVN executable configuration did not resolve to an absolute path.");
  });

  it("ignores empty and relative PATH entries before selecting an absolute executable", () => {
    expect(windowsResolver(
      { ProgramFiles: "relative-program-files", Path: ";.;relative;\"C:\\Tools\";D:\\Subversion" },
      ["D:\\Subversion\\svn.exe"],
    )).toBe("D:\\Subversion\\svn.exe");
  });

  it("prefers an installed TortoiseSVN CLI and otherwise returns a safe absolute failure target", () => {
    expect(windowsResolver(
      { ProgramFiles: "D:\\Programs", Path: "C:\\Other" },
      ["D:\\Programs\\TortoiseSVN\\bin\\svn.exe", "C:\\Other\\svn.exe"],
    )).toBe("D:\\Programs\\TortoiseSVN\\bin\\svn.exe");

    const missing = windowsResolver({ ProgramFiles: "D:\\Programs", Path: ".;relative" }, []);
    expect(path.win32.isAbsolute(missing)).toBe(true);
    expect(missing).toBe("D:\\Programs\\TortoiseSVN\\bin\\svn.exe");
  });

  it("discovers standalone and VisualSVN command-line distributions in their default folders", () => {
    expect(windowsResolver(
      { ProgramFiles: "D:\\Programs" },
      ["D:\\Programs\\SlikSvn\\bin\\svn.exe"],
    )).toBe("D:\\Programs\\SlikSvn\\bin\\svn.exe");
    expect(windowsResolver(
      { ProgramFiles: "D:\\Programs" },
      ["D:\\Programs\\VisualSVN Server\\bin\\svn.exe"],
    )).toBe("D:\\Programs\\VisualSVN Server\\bin\\svn.exe");
  });

  it("ignores relative and empty POSIX PATH segments", () => {
    const result = findSvnExecutable(undefined, {
      platform: "linux",
      environment: { PATH: ":.:relative:/opt/subversion/bin" },
      isExecutableFile: (candidate) => candidate === "/opt/subversion/bin/svn",
      canonicalize: (candidate) => candidate,
    });
    expect(result).toBe("/opt/subversion/bin/svn");
  });
});
