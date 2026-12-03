import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const runMocks = vi.hoisted(() => ({
  stat: vi.fn<(scriptPath: string) => Promise<{ isFile(): boolean }>>(),
  spawn: vi.fn<(...args: unknown[]) => unknown>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: runMocks.stat };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: runMocks.spawn };
});

import {
  WindowsAutomationScriptRunner,
  type AutomationRunRequest,
} from "../../server/src/automation-runner.js";

class FakeAutomationOutput extends EventEmitter {
  readonly destroy = vi.fn();
}

class FakeAutomationChild extends EventEmitter {
  readonly stdout = new FakeAutomationOutput();
  readonly stderr = new FakeAutomationOutput();
  readonly kill = vi.fn(() => true);

  exit(code: number | null): void {
    this.emit("exit", code);
  }

  fail(error: Error): void {
    this.emit("error", error);
  }
}

function request(signal: AbortSignal, onStdoutLine = vi.fn()): AutomationRunRequest {
  return {
    scriptPath: path.resolve(os.tmpdir(), "automation-runner-fixture.cmd"),
    extension: ".cmd",
    workingDirectory: os.tmpdir(),
    signal,
    onStdoutLine,
    onStderrLine: () => undefined,
  };
}

function trackSettlement(promise: Promise<unknown>): () => boolean {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return () => settled;
}

describe.runIf(process.platform === "win32")("automation script cancellation", () => {
  let child: FakeAutomationChild;

  beforeEach(() => {
    child = new FakeAutomationChild();
    runMocks.stat.mockReset();
    runMocks.spawn.mockReset();
    runMocks.stat.mockResolvedValue({ isFile: () => true });
    runMocks.spawn.mockImplementation(() => child);
  });

  it("does not inspect or spawn a script when the request is already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(new WindowsAutomationScriptRunner().run(request(controller.signal)))
      .rejects.toThrow(/cancelled/i);
    expect(runMocks.stat).not.toHaveBeenCalled();
    expect(runMocks.spawn).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("rechecks cancellation after asynchronous script inspection and does not spawn", async () => {
    let releaseInspection: ((value: { isFile(): boolean }) => void) | undefined;
    runMocks.stat.mockImplementation(() => new Promise((resolvePromise) => {
      releaseInspection = resolvePromise;
    }));
    const controller = new AbortController();
    const pending = new WindowsAutomationScriptRunner().run(request(controller.signal));

    await vi.waitFor(() => expect(runMocks.stat).toHaveBeenCalledTimes(1));
    controller.abort();
    releaseInspection?.({ isFile: () => true });

    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(runMocks.spawn).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("kills a child returned after cancellation raced with spawn and settles at child exit", async () => {
    const controller = new AbortController();
    runMocks.spawn.mockImplementation(() => {
      controller.abort();
      return child;
    });
    const pending = new WindowsAutomationScriptRunner().run(request(controller.signal));
    const hasSettled = trackSettlement(pending);

    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledTimes(1));
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(hasSettled()).toBe(false);

    child.exit(null);
    await expect(pending).rejects.toThrow(/cancelled/i);
  });

  it("kills an already spawned child and waits for its exit before settling cancellation", async () => {
    const controller = new AbortController();
    const pending = new WindowsAutomationScriptRunner().run(request(controller.signal));
    const hasSettled = trackSettlement(pending);

    await vi.waitFor(() => expect(runMocks.spawn).toHaveBeenCalledTimes(1));
    controller.abort();
    expect(child.kill).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(hasSettled()).toBe(false);

    child.exit(null);
    await expect(pending).rejects.toThrow(/cancelled/i);
  });

  it.each([
    ["returns false", () => false],
    ["throws", () => {
      throw new Error("kill failed");
    }],
  ])("settles cancellation when kill %s and ignores late child events", async (_label, kill) => {
    child.kill.mockImplementation(kill);
    const controller = new AbortController();
    const stdoutLine = vi.fn();
    const pending = new WindowsAutomationScriptRunner().run(request(controller.signal, stdoutLine));

    await vi.waitFor(() => expect(runMocks.spawn).toHaveBeenCalledTimes(1));
    expect(() => controller.abort()).not.toThrow();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(child.stderr.destroy).toHaveBeenCalledTimes(1);

    child.stdout.emit("data", "late output\n");
    child.fail(new Error("late error"));
    child.exit(null);
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(stdoutLine).not.toHaveBeenCalled();
  });

  it("reports a synchronous spawn failure unless cancellation won the same race", async () => {
    runMocks.spawn.mockImplementation(() => {
      throw new Error("spawn failed");
    });
    const firstController = new AbortController();
    await expect(new WindowsAutomationScriptRunner().run(request(firstController.signal)))
      .rejects.toThrow(/could not start: spawn failed/i);

    const secondController = new AbortController();
    runMocks.spawn.mockImplementation(() => {
      secondController.abort();
      throw new Error("spawn failed after cancellation");
    });
    await expect(new WindowsAutomationScriptRunner().run(request(secondController.signal)))
      .rejects.toThrow(/cancelled/i);
  });

  it("removes the abort listener after a normal child exit", async () => {
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, "removeEventListener");
    const pending = new WindowsAutomationScriptRunner().run(request(controller.signal));

    await vi.waitFor(() => expect(runMocks.spawn).toHaveBeenCalledTimes(1));
    child.exit(0);
    await expect(pending).resolves.toBeUndefined();
    expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));

    controller.abort();
    expect(child.kill).not.toHaveBeenCalled();
  });
});
