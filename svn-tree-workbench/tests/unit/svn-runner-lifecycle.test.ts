import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SvnCommandError, SvnRunner } from "../../server/src/svn-runner.js";

class FakeReadable extends EventEmitter {
  destroyed = false;

  data(value: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(value) ? value : Buffer.from(value));
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

class FakeStdin extends EventEmitter {
  destroyed = false;
  input: Buffer | undefined;
  private endCallback: (() => void) | undefined;

  end(input: Buffer, callback: () => void): this {
    this.input = input;
    this.endCallback = callback;
    return this;
  }

  flush(): void {
    this.endCallback?.();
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
  readonly kill = vi.fn(() => true);

  exit(code: number | null = 0): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }

  close(code: number | null = this.exitCode): void {
    this.emit("close", code, null);
  }
}

class TestSvnRunner extends SvnRunner {
  readonly spawnCalls: Array<{
    executable: string;
    args: readonly string[];
    options: SpawnOptions;
  }> = [];

  constructor(private readonly child: FakeChild) {
    super(process.execPath);
  }

  protected override spawnChild(
    executable: string,
    args: readonly string[],
    options: SpawnOptions,
  ): ChildProcess {
    this.spawnCalls.push({ executable, args: [...args], options });
    return this.child as unknown as ChildProcess;
  }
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

afterEach(() => {
  vi.useRealTimers();
});

describe("SVN runner termination lifecycle", () => {
  it("does not spawn a child for a pre-aborted request", async () => {
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const controller = new AbortController();
    controller.abort();

    await expect(runner.run(["status"], { signal: controller.signal })).rejects.toThrow(/cancelled/i);
    expect(runner.spawnCalls).toEqual([]);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("keeps abort termination pending when kill returns false or throws until exit", async () => {
    for (const killBehavior of ["false", "throw"] as const) {
      const child = new FakeChild();
      if (killBehavior === "false") {
        child.kill.mockReturnValue(false);
      } else {
        child.kill.mockImplementation(() => {
          throw new Error("kill denied");
        });
      }
      const runner = new TestSvnRunner(child);
      const controller = new AbortController();
      const observed = observe(runner.run(["status"], {
        signal: controller.signal,
        timeoutMs: 60_000,
      }));

      expect(() => controller.abort()).not.toThrow();
      await Promise.resolve();
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(observed.state()).toBe("pending");

      child.close(0);
      await Promise.resolve();
      expect(observed.state()).toBe("pending");

      child.exit(0);
      const outcome = await observed.outcome;
      expect(outcome).toHaveProperty("error");
      expect((outcome as { error: SvnCommandError }).error.message).toMatch(/cancelled/i);
    }
  });

  it("settles a timeout only after exit even when close never arrives", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const observed = observe(runner.run(["status"], { timeoutMs: 25 }));

    await vi.advanceTimersByTimeAsync(25);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(observed.state()).toBe("pending");

    child.exit(null);
    const outcome = await observed.outcome;
    expect(outcome).toHaveProperty("error");
    expect((outcome as { error: SvnCommandError }).error.message).toMatch(/timed out after 25 ms/i);
    expect(child.stdin.destroyed).toBe(true);
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("uses the first termination reason across timeout, abort, and output-limit races", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const controller = new AbortController();
    const observed = observe(runner.run(["status"], {
      timeoutMs: 10,
      maxOutputBytes: 4,
      signal: controller.signal,
    }));

    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    child.stdout.data("too much output");
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(observed.state()).toBe("pending");

    child.exit(null);
    const outcome = await observed.outcome;
    expect((outcome as { error: SvnCommandError }).error.message).toMatch(/timed out/i);
  });

  it("waits for exit after the output safety limit is exceeded", async () => {
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const observed = observe(runner.run(["status"], {
      maxOutputBytes: 4,
      timeoutMs: 60_000,
    }));

    child.stdout.data("12345");
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(observed.state()).toBe("pending");

    child.exit(null);
    const outcome = await observed.outcome;
    expect((outcome as { error: SvnCommandError }).error.message).toMatch(/output exceeded/i);
  });

  it("waits for close on normal exit and retains data delivered during the drain", async () => {
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const observed = observe(runner.run(["status"], { timeoutMs: 60_000 }));

    child.stdout.data("before-exit");
    child.exit(0);
    await Promise.resolve();
    expect(observed.state()).toBe("pending");

    child.stdout.data("-tail");
    child.close(0);
    const outcome = await observed.outcome;
    expect(outcome).toEqual({
      value: {
        stdout: "before-exit-tail",
        stderr: "",
        exitCode: 0,
      },
    });
  });

  it("settles an asynchronous spawn failure when no OS process was created", async () => {
    const child = new FakeChild();
    child.pid = undefined;
    const runner = new TestSvnRunner(child);
    const observed = observe(runner.run(["status"], { timeoutMs: 60_000 }));

    child.emit("error", new Error("spawn denied"));
    const outcome = await observed.outcome;
    expect((outcome as { error: SvnCommandError }).error.message).toMatch(/unable to start.*spawn denied/i);
    expect(child.kill).not.toHaveBeenCalled();
    expect(child.stdout.destroyed).toBe(true);
    expect(child.stderr.destroyed).toBe(true);
  });

  it("handles stdin EPIPE and zeroes the copied credential buffer after exit", async () => {
    const child = new FakeChild();
    child.kill.mockReturnValue(false);
    const runner = new TestSvnRunner(child);
    const password = Buffer.from("temporary-password");
    const observed = observe(runner.run(["status"], {
      credentials: { username: "test-user", password },
      timeoutMs: 60_000,
    }));
    const copiedPassword = child.stdin.input;

    expect(copiedPassword).toBeInstanceOf(Buffer);
    expect(copiedPassword).not.toBe(password);
    expect(copiedPassword?.toString("utf8")).toBe("temporary-password");
    child.stdin.fail(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    await Promise.resolve();
    expect(observed.state()).toBe("pending");
    expect(child.kill).toHaveBeenCalledTimes(1);

    child.exit(null);
    const outcome = await observed.outcome;
    expect((outcome as { error: SvnCommandError }).error.message).toMatch(/provide SVN credentials.*EPIPE/i);
    expect(copiedPassword?.every((byte) => byte === 0)).toBe(true);
    expect(password.toString("utf8")).toBe("temporary-password");
    expect(child.stdin.destroyed).toBe(true);
    expect(runner.spawnCalls[0]?.args).toEqual([
      "status",
      "--username",
      "test-user",
      "--password-from-stdin",
      "--no-auth-cache",
    ]);
  });

  it("ignores late data and lifecycle events after a single terminal settlement", async () => {
    const child = new FakeChild();
    const runner = new TestSvnRunner(child);
    const lines = vi.fn();
    const controller = new AbortController();
    const observed = observe(runner.run(["status"], {
      signal: controller.signal,
      timeoutMs: 60_000,
      onStdoutLine: lines,
    }));

    child.stdout.data("before\n");
    controller.abort();
    child.exit(null);
    const outcome = await observed.outcome;
    expect(outcome).toHaveProperty("error");
    expect(lines).toHaveBeenCalledTimes(1);

    child.stdout.data("late\n");
    child.stderr.emit("error", new Error("late stderr error"));
    child.emit("error", new Error("late child error"));
    child.exit(0);
    child.close(0);
    await Promise.resolve();

    expect(lines).toHaveBeenCalledTimes(1);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
