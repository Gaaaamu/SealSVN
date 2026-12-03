import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawned: Array<{ file: string; args: string[]; options: Record<string, unknown> }> = [];
const executed: unknown[] = [];

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: (file: string, args: string[], options: Record<string, unknown>) => {
    spawned.push({ file, args, options });
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  },
  execFile: (...args: unknown[]) => { executed.push(args); throw new Error("Explorer must not be opened through a hidden helper."); },
}));

const { explorerLaunch, openInFileExplorer } = await import("../../server/src/file-explorer.js");
const windows = { SystemRoot: "C:\\Windows" };

afterEach(() => { spawned.length = 0; executed.length = 0; });

describe("File Explorer launch", () => {
  it.runIf(process.platform === "win32")("starts Explorer itself with a visible show state instead of a hidden helper", async () => {
    await openInFileExplorer({ path: "C:\\copy\\中文, @ & (b).txt", select: true, usedParent: false });
    expect(executed).toEqual([]);
    expect(spawned).toHaveLength(1);
    const [launch] = spawned;
    expect(launch!.file.toLowerCase()).toMatch(/\\explorer\.exe$/u);
    // windowsHide would put SW_HIDE in STARTUPINFO and Explorer would create
    // its window invisible; this is the regression the user reported.
    expect(launch!.options).toMatchObject({ shell: false, windowsHide: false, windowsVerbatimArguments: true });
    expect(launch!.args).toEqual(['/select,"C:\\copy\\中文, @ & (b).txt"']);
  });

  it("opens folders themselves and selects files with one quoted verbatim argument", () => {
    expect(explorerLaunch({ path: "C:\\copy\\a, b", select: false, usedParent: false }, windows))
      .toMatchObject({ file: "C:\\Windows\\explorer.exe", args: ['"C:\\copy\\a, b"'] });
    expect(explorerLaunch({ path: "C:\\copy\\dir\\", select: false, usedParent: false }, windows).args).toEqual(['"C:\\copy\\dir"']);
    expect(explorerLaunch({ path: "D:\\", select: false, usedParent: false }, windows).args).toEqual(["D:\\"]);
    expect(explorerLaunch({ path: "\\\\server\\share\\wc\\f.txt", select: true, usedParent: false }, windows).args)
      .toEqual(['/select,"\\\\server\\share\\wc\\f.txt"']);
  });

  it("rejects relative paths, quotes and control characters before starting a process", () => {
    for (const bad of ["relative\\a.txt", "C:\\a\"b", "C:\\a\nb", "\\\\?\\C:\\x", "/select,C:\\x"]) {
      expect(() => explorerLaunch({ path: bad, select: true, usedParent: false }, windows), bad).toThrow();
    }
  });
});
