import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PICKER_OUTPUT_BYTES,
  NativeWorkingCopyPicker,
  PICKER_TIMEOUT_MS,
  WorkingCopyPickerBusyError,
  WorkingCopyPickerUnavailableError,
  runWindowsPicker,
  type PickerChildProcess,
  type PickerOutputStream,
  type WorkingCopyPickerRuntime,
} from "../../server/src/working-copy-picker.js";
import { windowsPowerShellExecutable } from "../../server/src/windows-powershell.js";

class FakeOutputStream implements PickerOutputStream {
  private readonly listeners: Array<(chunk: Buffer | string) => void> = [];

  on(event: "data", listener: (chunk: Buffer | string) => void): this {
    expect(event).toBe("data");
    this.listeners.push(listener);
    return this;
  }

  emit(chunk: Buffer | string): void {
    for (const listener of this.listeners) listener(chunk);
  }
}

class FakePickerChild implements PickerChildProcess {
  readonly stdout = new FakeOutputStream();
  readonly stderr = new FakeOutputStream();
  readonly kill = vi.fn(() => true);
  private errorListener: ((error: Error) => void) | undefined;
  private closeListener: ((code: number | null) => void) | undefined;

  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number | null) => void): this;
  once(
    event: "error" | "close",
    listener: ((error: Error) => void) | ((code: number | null) => void),
  ): this {
    if (event === "error") this.errorListener = listener as (error: Error) => void;
    else this.closeListener = listener as (code: number | null) => void;
    return this;
  }

  fail(error: Error): void {
    this.errorListener?.(error);
  }

  close(code: number | null): void {
    this.closeListener?.(code);
  }
}

function fakeRuntime(
  child: FakePickerChild,
  platform: NodeJS.Platform = "win32",
): {
  runtime: WorkingCopyPickerRuntime;
  spawn: ReturnType<typeof vi.fn<WorkingCopyPickerRuntime["spawn"]>>;
} {
  const spawn = vi.fn<WorkingCopyPickerRuntime["spawn"]>(() => child);
  return {
    runtime: { platform, spawn },
    spawn,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("native working-copy picker process", () => {
  it("rejects unsupported platforms without spawning", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child, "linux");

    await expect(runWindowsPicker(new AbortController().signal, runtime))
      .rejects.toThrow(/unavailable on this platform/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn when the request is already cancelled", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const controller = new AbortController();
    controller.abort();

    await expect(runWindowsPicker(controller.signal, runtime)).rejects.toThrow(/cancelled/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("uses the fixed PowerShell helper contract and returns a selected path", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe(windowsPowerShellExecutable());
    expect(args).toEqual([
      "-NoLogo",
      "-NoProfile",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      expect.stringMatching(/[\\/]scripts[\\/]windows-working-copy-picker\.ps1$/u),
      "-Title",
      "选择现有 SVN 工作副本",
    ]);
    expect(options).toEqual({
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.emit('{"selected":true,"path":"D:\\\\Working Copy"}');
    child.close(0);
    await expect(pending).resolves.toBe("D:\\Working Copy");
  });

  it("uses the requested locale for the next native dialog without changing its returned path", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime, "en-US");

    expect(spawn.mock.calls[0]![1]).toContain("Select an existing SVN working copy");
    child.stdout.emit('{"selected":true,"path":"D:\\\\Working Copy"}');
    child.close(0);
    await expect(pending).resolves.toBe("D:\\Working Copy");
  });

  // STATIC COUPLING REGISTRY: this helper-source check pins the reviewed WinForms
  // ownership pattern but cannot prove foreground behavior on every desktop. The
  // surrounding fake-process tests and documented Windows smoke cover runtime use.
  describe("STATIC COUPLING REGISTRY: native picker window ownership", () => {
    it("keeps the console hidden while the helper owns a topmost native dialog", async () => {
      const helper = await readFile(
        path.resolve("scripts", "windows-working-copy-picker.ps1"),
        "utf8",
      );

      expect(helper).toContain("$owner.ShowInTaskbar = $false");
      expect(helper).toContain("[string]$Title");
      expect(helper).toContain("$dialog.Description = $Title");
      expect(helper).toContain("$owner.TopMost = $true");
      expect(helper).toContain("$owner.Opacity = 0");
      expect(helper).toMatch(/\$owner\.Show\(\)\s+\$owner\.Activate\(\)/u);
      expect(helper).toContain("$dialog.ShowDialog($owner)");
      expect(helper).toMatch(/finally\s*\{[\s\S]*\$dialog\.Dispose\(\)[\s\S]*\$owner\.Dispose\(\)/u);
    });
  });

  it("returns undefined when the native dialog is cancelled", async () => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);

    child.stdout.emit('{"selected":false}');
    child.close(0);

    await expect(pending).resolves.toBeUndefined();
  });

  it("wraps spawn failures and non-zero exit diagnostics", async () => {
    const throwingSpawn = vi.fn<WorkingCopyPickerRuntime["spawn"]>(() => {
      throw new Error("spawn denied");
    });
    await expect(runWindowsPicker(new AbortController().signal, {
      platform: "win32",
      spawn: throwingSpawn,
    })).rejects.toThrow(/could not start: spawn denied/i);

    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);
    child.stderr.emit("picker diagnostic");
    child.close(9);
    await expect(pending).rejects.toThrow("picker diagnostic");
  });

  it("wraps asynchronous spawn errors", async () => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);

    child.fail(new Error("process launch failed"));

    await expect(pending).rejects.toThrow(/could not start: process launch failed/i);
  });

  it.each([
    ["not-json", /invalid JSON/i],
    ["[]", /invalid result/i],
    ['{"selected":true,"path":""}', /invalid path/i],
    ["{}", /invalid path/i],
  ])("rejects malformed helper output %s", async (payload, expected) => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);

    child.stdout.emit(payload);
    child.close(0);

    await expect(pending).rejects.toThrow(expected);
  });

  it("kills and rejects immediately when combined output exceeds 16 KiB", async () => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);
    const rejection = pending.catch((error: unknown) => error);

    child.stdout.emit(Buffer.alloc(MAX_PICKER_OUTPUT_BYTES));
    child.stderr.emit(Buffer.from("x"));

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/too much output/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.stderr.emit(Buffer.alloc(MAX_PICKER_OUTPUT_BYTES));
    child.fail(new Error("late error"));
    child.close(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("enforces the ten-minute bound without waiting for close", async () => {
    vi.useFakeTimers();
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);
    const rejection = pending.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(PICKER_TIMEOUT_MS - 1);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/timed out/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("clears the timeout after normal completion", async () => {
    vi.useFakeTimers();
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsPicker(new AbortController().signal, runtime);
    child.stdout.emit('{"selected":false}');
    child.close(0);

    await expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(PICKER_TIMEOUT_MS);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills and rejects immediately when an active request is aborted", async () => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const controller = new AbortController();
    const pending = runWindowsPicker(controller.signal, runtime);
    const rejection = pending.catch((error: unknown) => error);

    controller.abort();

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/cancelled/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});

describe("NativeWorkingCopyPicker coordination", () => {
  it("rejects concurrent picks, forwards cancellation, and becomes reusable", async () => {
    const completions: Array<(path: string | undefined) => void> = [];
    const prompt = vi.fn((signal: AbortSignal) =>
      new Promise<string | undefined>((resolve, reject) => {
        completions.push(resolve);
        signal.addEventListener("abort", () => {
          reject(new WorkingCopyPickerUnavailableError("cancelled by test"));
        }, { once: true });
      }));
    const picker = new NativeWorkingCopyPicker(prompt);

    const first = picker.pick();
    await Promise.resolve();
    await expect(picker.pick()).rejects.toBeInstanceOf(WorkingCopyPickerBusyError);

    const firstRejection = expect(first).rejects.toThrow(/cancelled by test/i);
    picker.cancel();
    await firstRejection;

    const second = picker.pick(undefined, "en-US");
    await Promise.resolve();
    completions[1]!("D:\\Second");
    await expect(second).resolves.toBe("D:\\Second");
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenLastCalledWith(expect.any(AbortSignal), "en-US");
  });

  it("absorbs synchronous prompt failures and removes request abort listeners", async () => {
    const failingPicker = new NativeWorkingCopyPicker(() => {
      throw new Error("synchronous prompt failure");
    });
    await expect(failingPicker.pick()).rejects.toThrow("synchronous prompt failure");
    await expect(failingPicker.pick()).rejects.toThrow("synchronous prompt failure");

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const picker = new NativeWorkingCopyPicker(async () => "D:\\Ready");
    await expect(picker.pick(controller.signal)).resolves.toBe("D:\\Ready");
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
