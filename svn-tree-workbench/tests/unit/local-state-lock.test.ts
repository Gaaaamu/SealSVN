import { describe, expect, it, vi } from "vitest";
import {
  resolveLocalStateLockEndpoint,
  type LocalStateLockRuntime,
  withLocalStateLock,
} from "../../server/src/local-state-lock.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function options(endpointName = "svn-tree-workbench-registry", timeoutMs = 1_000) {
  return {
    endpointName,
    timeoutMs,
    busyError: () => new Error("busy"),
  };
}

describe("local state lock platform boundary", () => {
  it("uses a stable namespace-qualified Windows named pipe", () => {
    const first = resolveLocalStateLockEndpoint({
      platform: "win32",
      endpointName: "svn-tree-workbench-registry",
      identityPath: "C:\\Work\\Repo",
    });
    const sameIdentity = resolveLocalStateLockEndpoint({
      platform: "win32",
      endpointName: "svn-tree-workbench-registry",
      identityPath: "c:\\work\\repo",
    });
    const otherNamespace = resolveLocalStateLockEndpoint({
      platform: "win32",
      endpointName: "svn-tree-workbench-automation-profile",
      identityPath: "C:\\Work\\Repo",
    });

    expect(first).toMatchObject({ kind: "named-pipe" });
    expect(first.address).toMatch(/^\\\\\.\\pipe\\/u);
    expect(sameIdentity.address).toBe(first.address);
    expect(otherNamespace.address).not.toBe(first.address);
  });

  it("rejects non-Windows before creating a mutex", async () => {
    const createServer = vi.fn();
    const runtime: LocalStateLockRuntime = {
      platform: "linux",
      createServer: createServer as unknown as LocalStateLockRuntime["createServer"],
      now: Date.now,
      wait: async () => undefined,
    };

    expect(() => resolveLocalStateLockEndpoint({
      platform: "linux",
      endpointName: "svn-tree-workbench-registry",
      identityPath: "/state/registry",
    })).toThrow(/Windows 10 and 11 only/);
    await expect(withLocalStateLock("/state/registry", { ...options(), runtime }, async () => undefined))
      .rejects.toThrow(/Windows 10 and 11 only/);
    expect(createServer).not.toHaveBeenCalled();
  });
});

describe.runIf(process.platform === "win32")("Windows named-pipe local state lock", () => {
  it("serializes the same identity and releases after its owner completes", async () => {
    const firstEntered = deferred();
    const releaseFirst = deferred();
    let secondEntered = false;
    const identity = `C:\\state\\registry-${process.pid}-${Date.now()}`;
    const first = withLocalStateLock(identity, options(), async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    });
    await firstEntered.promise;
    const second = withLocalStateLock(identity, options(), async () => { secondEntered = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(secondEntered).toBe(false);
    releaseFirst.resolve();
    await first;
    await second;
    expect(secondEntered).toBe(true);
  });

  it("permits different identities and namespaces in parallel", async () => {
    const releaseFirst = deferred();
    const firstEntered = deferred();
    const first = withLocalStateLock(`C:\\state\\registry-${Date.now()}`, options(), async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    });
    await firstEntered.promise;
    await expect(withLocalStateLock(
      `C:\\state\\automation-${Date.now()}`,
      options("svn-tree-workbench-automation-profile"),
      async () => "parallel",
    )).resolves.toBe("parallel");
    releaseFirst.resolve();
    await first;
  });

  it("returns Busy after timeout and releases following an action failure", async () => {
    const releaseFirst = deferred();
    const firstEntered = deferred();
    const identity = `C:\\state\\busy-${Date.now()}`;
    const first = withLocalStateLock(identity, options(), async () => {
      firstEntered.resolve();
      await releaseFirst.promise;
    });
    await firstEntered.promise;
    await expect(withLocalStateLock(identity, options("svn-tree-workbench-registry", 80), async () => undefined))
      .rejects.toThrow("busy");
    releaseFirst.resolve();
    await first;

    await expect(withLocalStateLock(identity, options(), async () => {
      throw new Error("expected action failure");
    })).rejects.toThrow("expected action failure");
    await expect(withLocalStateLock(identity, options(), async () => "released")).resolves.toBe("released");
  });
});
