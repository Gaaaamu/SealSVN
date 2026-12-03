import { describe, expect, it, vi } from "vitest";
import { CommitMessageRecovery, hasUnsavedCommitMessages, messageRecoveryFor } from "../../ui/src/lib/commit-message-recovery.js";
import { SharedCommitDraft } from "../../ui/src/lib/shared-commit-draft.js";

function api() {
  return {
    commitMessageBuffers: vi.fn().mockResolvedValue([]),
    saveCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
    removeCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
  };
}

describe("unsynced commit message protection", () => {
  it("retains input and retries the durable copy after a storage failure", async () => {
    const backend = api();
    backend.saveCommitMessageBuffer.mockRejectedValueOnce(new Error("disk full"));
    const recovery = messageRecoveryFor(backend, { scopeId: "scope", repositoryUuid: "repo" });
    const local = { message: "未同步的完整输入", baseRevision: 4 };
    await recovery.persist(local);
    expect(recovery.error).toBe(true);
    expect(hasUnsavedCommitMessages(backend)).toBe(true);
    expect(messageRecoveryFor(backend, { scopeId: "scope", repositoryUuid: "repo" }).local).toEqual(local);
    await recovery.persist(recovery.local, true);
    expect(recovery.error).toBe(false);
    expect(recovery.local).toEqual(local);
    await recovery.persist(undefined);
    expect(hasUnsavedCommitMessages(backend)).toBe(false);
  });

  it("serializes copy and cleanup so an older response cannot erase newer input", async () => {
    const backend = api();
    let finish!: (result: { conflict: boolean }) => void;
    backend.saveCommitMessageBuffer.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const recovery = new CommitMessageRecovery(backend);
    const first = recovery.persist({ message: "first", baseRevision: 1 });
    await Promise.resolve();
    recovery.persist(undefined);
    const latest = recovery.persist({ message: "newer", baseRevision: 2 });
    finish({ conflict: false });
    await first;
    await latest;
    expect(backend.removeCommitMessageBuffer).toHaveBeenCalledWith(recovery.editorId, 1);
    expect(backend.saveCommitMessageBuffer).toHaveBeenLastCalledWith(expect.objectContaining({ message: "newer", revision: 3 }));
    expect(recovery.local?.message).toBe("newer");
  });

  it("requires explicit reconciliation before recovered input can replace a shared message", async () => {
    const backend = { commitList: vi.fn().mockResolvedValue({ revision: 8, paths: ["file"], message: "another editor" }),
      setCommitMessage: vi.fn().mockResolvedValue({ revision: 9, paths: ["file"], message: "recovered", conflict: false }),
      changeCommitList: vi.fn(), };
    const draft = new SharedCommitDraft(backend, undefined, () => {}, () => {});
    await draft.refresh();
    draft.restore({ message: "recovered", baseRevision: 2 });
    expect(await draft.flush()).toBe(false);
    expect(backend.setCommitMessage).not.toHaveBeenCalled();
    expect(draft.draft.message).toBe("another editor");
    expect(await draft.saveMine()).toBe(true);
    expect(backend.setCommitMessage).toHaveBeenCalledWith(8, "recovered");
  });

  it("retains explicit recovery review across remounts even when the shared revision still matches", async () => {
    const backend = { commitList: vi.fn().mockResolvedValue({ revision: 3, paths: [], message: "shared" }),
      setCommitMessage: vi.fn().mockResolvedValue({ revision: 4, paths: [], message: "recovered", conflict: false }), changeCommitList: vi.fn() };
    const persist = vi.fn();
    const original = new SharedCommitDraft(backend, undefined, () => {}, persist);
    await original.refresh();
    original.restore({ message: "recovered", baseRevision: 3 });
    const local = persist.mock.calls.at(-1)![0];
    expect(local.requiresReview).toBe(true);
    const reopened = new SharedCommitDraft(backend, local, () => {}, () => {});
    await reopened.refresh();
    expect(reopened.recovered).toBe(true);
    expect(await reopened.flush()).toBe(false);
    expect(backend.setCommitMessage).not.toHaveBeenCalled();
    expect(await reopened.saveMine()).toBe(true);
  });
});
