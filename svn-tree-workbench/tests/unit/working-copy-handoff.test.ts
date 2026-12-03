import { describe, expect, it, vi } from "vitest";
import {
  requestWorkingCopyHandoffPermit,
  workingCopyHandoffPermitIsCurrent,
} from "../../ui/src/lib/working-copy-handoff.js";

describe("working-copy handoff permits", () => {
  it("authorizes a stable clean state without prompting", async () => {
    let dirtyEpoch = 3;
    const confirmDiscard = vi.fn(async () => true);

    const permit = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => false,
      confirmDiscard,
    });

    expect(permit).toEqual({ dirtyEpoch: 3 });
    expect(workingCopyHandoffPermitIsCurrent(permit!, dirtyEpoch)).toBe(true);
    expect(confirmDiscard).not.toHaveBeenCalled();
  });

  it("reuses a current permit without repeating the discard prompt", async () => {
    let dirtyEpoch = 7;
    const confirmDiscard = vi.fn(async () => true);
    const first = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => true,
      confirmDiscard,
    });
    const second = await requestWorkingCopyHandoffPermit({
      previousPermit: first!,
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => true,
      confirmDiscard,
    });

    expect(second).toBe(first);
    expect(confirmDiscard).toHaveBeenCalledTimes(1);
  });

  it("requires a fresh confirmation after the protected draft changes", async () => {
    let dirtyEpoch = 11;
    const confirmDiscard = vi.fn(async () => true);
    const first = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => true,
      confirmDiscard,
    });
    dirtyEpoch += 1;
    const second = await requestWorkingCopyHandoffPermit({
      previousPermit: first!,
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => true,
      confirmDiscard,
    });

    expect(second).toEqual({ dirtyEpoch: 12 });
    expect(confirmDiscard).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the draft changes while confirmation is pending", async () => {
    let dirtyEpoch = 19;
    const permit = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => true,
      confirmDiscard: async () => {
        dirtyEpoch += 1;
        return true;
      },
    });

    expect(permit).toBeUndefined();
  });

  it("rejects a permit synchronously after any later draft epoch", async () => {
    let dirtyEpoch = 23;
    const permit = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => dirtyEpoch,
      hasProtectedDraft: () => false,
      confirmDiscard: async () => true,
    });

    dirtyEpoch += 1;
    expect(workingCopyHandoffPermitIsCurrent(permit!, dirtyEpoch)).toBe(false);
  });

  it("does not issue a permit when discard is cancelled", async () => {
    const permit = await requestWorkingCopyHandoffPermit({
      readDirtyEpoch: () => 29,
      hasProtectedDraft: () => true,
      confirmDiscard: async () => false,
    });

    expect(permit).toBeUndefined();
  });
});
