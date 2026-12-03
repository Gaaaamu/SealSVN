import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FILE_ICON_HELPER_TIMEOUT_MS,
  MAX_FILE_ICON_HELPER_OUTPUT_BYTES,
  runWindowsIconHelper,
  type FileIconHelperRuntime,
} from "../../server/src/file-icons.js";

class FakeReadable extends EventEmitter {
  destroyed = false;

  data(value: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(value) ? value : Buffer.from(value));
  }

  fail(error: Error): void {
    this.emit("error", error);
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeStdin extends EventEmitter {
  destroyed = false;
  input: string | undefined;
  endError: Error | undefined;

  end(input: string): this {
    this.input = input;
    if (this.endError) throw this.endError;
    return this;
  }

  fail(error: Error): void {
    this.emit("error", error);
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeChild extends EventEmitter {
  pid: number | undefined = 42;
  exitCode: number | null = null;
  readonly stdin = new FakeStdin();
  readonly stdout = new FakeReadable();
  readonly stderr = new FakeReadable();
  readonly kill = vi.fn((): boolean => true);

  fail(error: Error): void {
    this.emit("error", error);
  }

  exit(code: number | null = 0): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }

  close(code: number | null = this.exitCode): void {
    this.emit("close", code, null);
  }
}

function runtimeFor(child: FakeChild): FileIconHelperRuntime {
  return {
    spawn: vi.fn(() => child),
  };
}

function run(child: FakeChild): Promise<Record<string, unknown>> {
  return runWindowsIconHelper("C:\\helpers\\windows-file-icons.ps1", ["file"], runtimeFor(child));
}

function observe<T>(promise: Promise<T>): {
  state(): "pending" | "resolved" | "rejected";
  outcome: Promise<{ value: T } | { error: unknown }>;
} {
  let current: "pending" | "resolved" | "rejected" = "pending";
  return {
    state: () => current,
    outcome: promise.then(
      (value) => {
        current = "resolved";
        return { value };
      },
      (error: unknown) => {
        current = "rejected";
        return { error };
      },
    ),
  };
}

function outcomeError(outcome: { value: unknown } | { error: unknown }): Error {
  expect(outcome).toHaveProperty("error");
  return (outcome as { error: Error }).error;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Windows file icon helper lifecycle", () => {
  it("waits for close on normal exit and retains stdout delivered during drain", async () => {
    const child = new FakeChild();
    const observed = observe(run(child));

    expect(JSON.parse(child.stdin.input ?? "")).toEqual({ keys: ["file"] });
    child.stdout.data('{"file":"before');
    child.exit(0);
    await Promise.resolve();
    expect(observed.state()).toBe("pending");

    child.stdout.data('-close"}');
    child.close(0);

    await expect(observed.outcome).resolves.toEqual({ value: { file: "before-close" } });
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  });

  it("keeps timeout failure pending until a real process exit", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const observed = observe(run(child));

    await vi.advanceTimersByTimeAsync(FILE_ICON_HELPER_TIMEOUT_MS);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(observed.state()).toBe("pending");

    child.close(null);
    await Promise.resolve();
    expect(observed.state()).toBe("pending");

    child.exit(null);
    expect(outcomeError(await observed.outcome).message).toMatch(/timed out/i);
  });

  it("bounds combined stdout and stderr and waits for exit after overflow", async () => {
    const child = new FakeChild();
    const observed = observe(run(child));

    child.stderr.data(Buffer.alloc(MAX_FILE_ICON_HELPER_OUTPUT_BYTES));
    child.stdout.data("x");
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(observed.state()).toBe("pending");

    child.exit(null);
    expect(outcomeError(await observed.outcome).message).toMatch(/too much data/i);
  });

  it("does not treat kill false or throw as process termination", async () => {
    vi.useFakeTimers();
    for (const behavior of ["false", "throw"] as const) {
      const child = new FakeChild();
      if (behavior === "false") {
        child.kill.mockReturnValue(false);
      } else {
        child.kill.mockImplementation(() => {
          throw new Error("kill denied");
        });
      }
      const observed = observe(run(child));

      await vi.advanceTimersByTimeAsync(FILE_ICON_HELPER_TIMEOUT_MS);
      expect(observed.state()).toBe("pending");
      expect(child.kill).toHaveBeenCalledTimes(1);

      child.close(null);
      await Promise.resolve();
      expect(observed.state()).toBe("pending");
      child.exit(null);
      expect(outcomeError(await observed.outcome).message).toMatch(/timed out/i);
    }
  });

  it("registers stdin errors before write and waits for exit after async or sync EPIPE", async () => {
    for (const behavior of ["async", "sync"] as const) {
      const child = new FakeChild();
      if (behavior === "sync") {
        child.stdin.endError = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      }
      const observed = observe(run(child));

      expect(child.stdin.listenerCount("error")).toBe(1);
      if (behavior === "async") {
        child.stdin.fail(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      }
      await Promise.resolve();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(observed.state()).toBe("pending");

      child.exit(null);
      expect(outcomeError(await observed.outcome).message).toMatch(/input failed.*EPIPE/i);
    }
  });

  it("settles a child error immediately only when no OS process was created", async () => {
    const missingProcess = new FakeChild();
    missingProcess.pid = undefined;
    const missingObserved = observe(run(missingProcess));

    missingProcess.fail(new Error("spawn denied"));
    expect(outcomeError(await missingObserved.outcome).message).toMatch(/could not start.*spawn denied/i);
    expect(missingProcess.kill).not.toHaveBeenCalled();

    const runningProcess = new FakeChild();
    const runningObserved = observe(run(runningProcess));
    runningProcess.fail(new Error("host failure"));
    await Promise.resolve();
    expect(runningProcess.kill).toHaveBeenCalledTimes(1);
    expect(runningObserved.state()).toBe("pending");

    runningProcess.close(null);
    await Promise.resolve();
    expect(runningObserved.state()).toBe("pending");
    runningProcess.exit(null);
    expect(outcomeError(await runningObserved.outcome).message).toMatch(/could not start.*host failure/i);
  });

  it("preserves the first stop reason across later lifecycle failures", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const observed = observe(run(child));

    await vi.advanceTimersByTimeAsync(FILE_ICON_HELPER_TIMEOUT_MS);
    child.stdin.fail(new Error("late EPIPE"));
    child.stderr.data(Buffer.alloc(MAX_FILE_ICON_HELPER_OUTPUT_BYTES + 1));
    child.fail(new Error("late child error"));
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.exit(null);
    expect(outcomeError(await observed.outcome).message).toMatch(/timed out/i);
  });

  it("ignores late stream and child events after one terminal settlement", async () => {
    const child = new FakeChild();
    const observed = observe(run(child));

    child.stdout.data("{}");
    child.exit(0);
    child.close(0);
    await expect(observed.outcome).resolves.toEqual({ value: {} });

    expect(() => {
      child.stdout.data("late");
      child.stdout.fail(new Error("late stdout error"));
      child.stderr.fail(new Error("late stderr error"));
      child.stdin.fail(new Error("late stdin error"));
      child.fail(new Error("late child error"));
      child.exit(1);
      child.close(1);
    }).not.toThrow();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("reports a synchronous spawn failure without creating lifecycle state", async () => {
    const runtime: FileIconHelperRuntime = {
      spawn: () => {
        throw new Error("spawn threw");
      },
    };

    await expect(
      runWindowsIconHelper("C:\\helpers\\windows-file-icons.ps1", ["file"], runtime),
    ).rejects.toThrow(/could not start.*spawn threw/i);
  });
});
