import { describe, expect, it, vi } from "vitest";
import {
  areSvnToolsAvailable,
  companionSvnExecutable,
  isSvnToolAvailable,
  type ToolProbe,
} from "../support/svn-tools.js";

function probeResult(status: number | null, error?: Error): ReturnType<ToolProbe> {
  return {
    status,
    ...(error ? { error } : {}),
  };
}

describe("SVN test tool detection", () => {
  it("uses a shell-free quiet version probe", () => {
    const probe = vi.fn<ToolProbe>(() => probeResult(0));

    expect(isSvnToolAvailable("svn-test", probe)).toBe(true);
    expect(probe).toHaveBeenCalledWith(
      "svn-test",
      ["--version", "--quiet"],
      expect.objectContaining({
        shell: false,
        stdio: "ignore",
        timeout: 5_000,
        windowsHide: true,
      }),
    );
  });

  it("treats missing, failed, and throwing commands as unavailable", () => {
    expect(isSvnToolAvailable("missing", (() => probeResult(null, new Error("ENOENT"))) as ToolProbe)).toBe(false);
    expect(isSvnToolAvailable("failed", (() => probeResult(1)) as ToolProbe)).toBe(false);
    expect(isSvnToolAvailable("throws", (() => {
      throw new Error("probe failed");
    }) as ToolProbe)).toBe(false);
  });

  it("requires every requested tool", () => {
    const probe = vi
      .fn<ToolProbe>()
      .mockReturnValueOnce(probeResult(0))
      .mockReturnValueOnce(probeResult(1));

    expect(areSvnToolsAvailable(["svn", "svnadmin"], probe)).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("derives companion tools beside an absolute SVN executable", () => {
    expect(companionSvnExecutable("C:\\Tools\\Subversion\\svn.exe", "svnadmin", "win32"))
      .toBe("C:\\Tools\\Subversion\\svnadmin.exe");
    expect(companionSvnExecutable("/opt/subversion/bin/svn", "svnserve", "linux"))
      .toBe("/opt/subversion/bin/svnserve");
    expect(companionSvnExecutable("svn", "svnadmin", "linux")).toBe("svnadmin");
  });
});
