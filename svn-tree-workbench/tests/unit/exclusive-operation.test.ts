import { describe, expect, it } from "vitest";
import {
  ExclusiveOperationGate,
  type ExclusiveOperationLease,
  withExclusiveOperationLease,
} from "../../ui/src/lib/exclusive-operation.js";

describe("exclusive UI operation gate", () => {
  it("rejects a second operation before state rendering can catch up", () => {
    const gate = new ExclusiveOperationGate();
    const first = gate.acquire("select");

    expect(first).toEqual({ key: "select" });
    expect(gate.acquire("relink:other")).toBeUndefined();
    expect(gate.isBusy()).toBe(true);
  });

  it("does not let a stale operation release the current owner", () => {
    const gate = new ExclusiveOperationGate();
    const current = gate.acquire("select")!;
    const stale = { key: "select" } as ExclusiveOperationLease;

    expect(gate.release(stale)).toBe(false);
    expect(gate.isBusy()).toBe(true);
    expect(gate.release(current)).toBe(true);
    expect(gate.isBusy()).toBe(false);
  });

  it("recognizes only the exact lease object as the current owner", () => {
    const gate = new ExclusiveOperationGate();
    const lease = gate.acquire("commit")!;

    expect(gate.owns(lease)).toBe(true);
    expect(gate.owns({ key: lease.key })).toBe(false);
  });

  it("keeps the lease across an authentication wait and rejects same-tick repeats", async () => {
    const gate = new ExclusiveOperationGate();
    const lease = gate.acquire("commit")!;
    let resume!: () => void;
    const authenticationWait = new Promise<void>((resolve) => { resume = resolve; });

    expect(gate.acquire("commit")).toBeUndefined();
    expect(gate.acquire("update")).toBeUndefined();
    await Promise.resolve();
    expect(gate.owns(lease)).toBe(true);

    resume();
    await authenticationWait;
    expect(gate.release(lease)).toBe(true);
    expect(gate.acquire("update")).toEqual({ key: "update" });
  });

  it("does not let an old completion release a newer lifecycle owner", () => {
    const gate = new ExclusiveOperationGate();
    const oldLease = gate.acquire("preview")!;
    expect(gate.release(oldLease)).toBe(true);
    const currentLease = gate.acquire("preview")!;

    expect(gate.release(oldLease)).toBe(false);
    expect(gate.owns(currentLease)).toBe(true);
  });

  it("accepts a new owner only after the current owner releases", () => {
    const gate = new ExclusiveOperationGate();
    const first = gate.acquire("activate:a")!;

    expect(gate.release(first)).toBe(true);
    expect(gate.acquire("forget:b")).toEqual({ key: "forget:b" });
  });

  it("releases the owner when an asynchronous guarded operation rejects", async () => {
    const gate = new ExclusiveOperationGate();
    const lease = gate.acquire("activate:a")!;

    await expect(withExclusiveOperationLease(
      lease,
      (current) => gate.release(current),
      async () => { throw new Error("guard failed"); },
    )).rejects.toThrow("guard failed");
    expect(gate.isBusy()).toBe(false);
    expect(gate.acquire("activate:b")).toEqual({ key: "activate:b" });
  });
});
