import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SCRIPT_PICKER_OUTPUT_BYTES,
  NativeScriptPicker,
  SCRIPT_PICKER_TIMEOUT_MS,
  ScriptPickerBusyError,
  ScriptPickerUnavailableError,
  runWindowsScriptPicker,
  type ScriptPickerChildProcess,
  type ScriptPickerOutputStream,
  type ScriptPickerRuntime,
} from "../../server/src/script-picker.js";
import { windowsPowerShellExecutable } from "../../server/src/windows-powershell.js";

class FakeOutputStream implements ScriptPickerOutputStream {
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

class FakePickerChild implements ScriptPickerChildProcess {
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
  runtime: ScriptPickerRuntime;
  spawn: ReturnType<typeof vi.fn<ScriptPickerRuntime["spawn"]>>;
} {
  const spawn = vi.fn<ScriptPickerRuntime["spawn"]>(() => child);
  return {
    runtime: { platform, spawn },
    spawn,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("native automation script picker process", () => {
  it("rejects unsupported platforms without spawning", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child, "linux");

    await expect(runWindowsScriptPicker(new AbortController().signal, runtime))
      .rejects.toThrow(/unavailable on this platform/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not spawn when the request is already cancelled", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const controller = new AbortController();
    controller.abort();

    await expect(runWindowsScriptPicker(controller.signal, runtime)).rejects.toThrow(/cancelled/i);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("uses the fixed helper contract and returns a selected script path", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const pending = runWindowsScriptPicker(new AbortController().signal, runtime);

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
      expect.stringMatching(/[\\/]scripts[\\/]windows-script-picker\.ps1$/u),
      "-Title",
      "选择自动化脚本",
      "-Filter",
      "自动化脚本 (*.cmd;*.bat;*.ps1;*.exe)|*.cmd;*.bat;*.ps1;*.exe|所有文件 (*.*)|*.*",
    ]);
    expect(options).toEqual({
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.emit('{"selected":true,"path":"D:\\\\Tools\\\\build.cmd"}');
    child.close(0);
    await expect(pending).resolves.toBe("D:\\Tools\\build.cmd");
  });

  it("uses the requested locale for the next native dialog without changing its returned path", async () => {
    const child = new FakePickerChild();
    const { runtime, spawn } = fakeRuntime(child);
    const pending = runWindowsScriptPicker(new AbortController().signal, runtime, "en-US");

    expect(spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining([
      "Select automation script",
      "Automation scripts (*.cmd;*.bat;*.ps1;*.exe)|*.cmd;*.bat;*.ps1;*.exe|All files (*.*)|*.*",
    ]));
    child.stdout.emit('{"selected":true,"path":"D:\\\\Tools\\\\build.cmd"}');
    child.close(0);
    await expect(pending).resolves.toBe("D:\\Tools\\build.cmd");
  });

  it("returns undefined when the native dialog is cancelled", async () => {
    const child = new FakePickerChild();
    const { runtime } = fakeRuntime(child);
    const pending = runWindowsScriptPicker(new AbortController().signal, runtime);

    child.stdout.emit('{"selected":false}');
    child.close(0);

    await expect(pending).resolves.toBeUndefined();
  });

  it("wraps synchronous, asynchronous, and non-zero process failures", async () => {
    const throwingSpawn = vi.fn<ScriptPickerRuntime["spawn"]>(() => {
      throw new Error("spawn denied");
    });
    await expect(runWindowsScriptPicker(new AbortController().signal, {
      platform: "win32",
      spawn: throwingSpawn,
    })).rejects.toThrow(/could not start: spawn denied/i);

    const errorChild = new FakePickerChild();
    const errorPending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(errorChild).runtime,
    );
    errorChild.fail(new Error("process launch failed"));
    await expect(errorPending).rejects.toThrow(/could not start: process launch failed/i);

    const exitChild = new FakePickerChild();
    const exitPending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(exitChild).runtime,
    );
    exitChild.stderr.emit("picker diagnostic");
    exitChild.close(9);
    await expect(exitPending).rejects.toThrow("picker diagnostic");
  });

  it.each([
    ["not-json", /invalid JSON/i],
    ["[]", /invalid result/i],
    ['{"selected":true,"path":""}', /invalid path/i],
    ["{}", /invalid path/i],
  ])("rejects malformed helper output %s", async (payload, expected) => {
    const child = new FakePickerChild();
    const pending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(child).runtime,
    );

    child.stdout.emit(payload);
    child.close(0);

    await expect(pending).rejects.toThrow(expected);
  });

  it("kills and rejects immediately when combined output exceeds the limit", async () => {
    const child = new FakePickerChild();
    const pending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(child).runtime,
    );
    const rejection = pending.catch((error: unknown) => error);

    child.stdout.emit(Buffer.alloc(MAX_SCRIPT_PICKER_OUTPUT_BYTES));
    child.stderr.emit(Buffer.from("x"));

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/too much output/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.fail(new Error("late error"));
    child.close(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("enforces timeout without waiting for the child to close", async () => {
    vi.useFakeTimers();
    const child = new FakePickerChild();
    const pending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(child).runtime,
    );
    const rejection = pending.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(SCRIPT_PICKER_TIMEOUT_MS);

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/timed out/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("clears the timeout after normal completion", async () => {
    vi.useFakeTimers();
    const child = new FakePickerChild();
    const pending = runWindowsScriptPicker(
      new AbortController().signal,
      fakeRuntime(child).runtime,
    );
    child.stdout.emit('{"selected":false}');
    child.close(0);

    await expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(SCRIPT_PICKER_TIMEOUT_MS);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills and rejects an active request immediately without requiring close", async () => {
    const child = new FakePickerChild();
    const controller = new AbortController();
    const pending = runWindowsScriptPicker(controller.signal, fakeRuntime(child).runtime);
    const rejection = pending.catch((error: unknown) => error);

    controller.abort();

    await expect(rejection).resolves.toMatchObject({
      message: expect.stringMatching(/cancelled/i),
    });
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("preserves the cancellation diagnostic when process termination throws", async () => {
    const child = new FakePickerChild();
    child.kill.mockImplementation(() => {
      throw new Error("kill denied");
    });
    const controller = new AbortController();
    const pending = runWindowsScriptPicker(controller.signal, fakeRuntime(child).runtime);

    controller.abort();

    await expect(pending).rejects.toThrow(/cancelled/i);
  });
});

describe("NativeScriptPicker coordination", () => {
  it("rejects concurrent picks, forwards cancellation, and becomes reusable", async () => {
    const completions: Array<(path: string | undefined) => void> = [];
    const prompt = vi.fn((signal: AbortSignal) =>
      new Promise<string | undefined>((resolve, reject) => {
        completions.push(resolve);
        signal.addEventListener("abort", () => {
          reject(new ScriptPickerUnavailableError("cancelled by test"));
        }, { once: true });
      }));
    const picker = new NativeScriptPicker(prompt);

    const first = picker.pick();
    await Promise.resolve();
    await expect(picker.pick()).rejects.toBeInstanceOf(ScriptPickerBusyError);

    const firstRejection = expect(first).rejects.toThrow(/cancelled by test/i);
    picker.cancel();
    await firstRejection;

    const second = picker.pick();
    await Promise.resolve();
    completions[1]!("D:\\Tools\\second.cmd");
    await expect(second).resolves.toBe("D:\\Tools\\second.cmd");
    expect(prompt).toHaveBeenCalledTimes(2);
  });

  it("absorbs synchronous prompt failures and removes request abort listeners", async () => {
    const failingPicker = new NativeScriptPicker(() => {
      throw new Error("synchronous prompt failure");
    });
    await expect(failingPicker.pick()).rejects.toThrow("synchronous prompt failure");
    await expect(failingPicker.pick()).rejects.toThrow("synchronous prompt failure");

    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const picker = new NativeScriptPicker(async () => "D:\\Tools\\ready.cmd");
    await expect(picker.pick(controller.signal)).resolves.toBe("D:\\Tools\\ready.cmd");
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
