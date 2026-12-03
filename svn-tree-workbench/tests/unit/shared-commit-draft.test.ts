import { describe, expect, it, vi } from "vitest";
import { SharedCommitDraft, type LocalCommitMessage } from "../../ui/src/lib/shared-commit-draft.js";
import type { CommitListChange, CommitListSnapshot } from "../../ui/src/types.js";

function client(local?: LocalCommitMessage) {
  let draft: CommitListSnapshot = { revision: 1, paths: ["one.txt"], message: "Shared" };
  const api = {
    commitList: vi.fn(async () => ({ ...draft })),
    setCommitMessage: vi.fn(async (expectedRevision: number, message: string) => {
      if (draft.revision !== expectedRevision) return { ...draft, conflict: true };
      draft = { ...draft, revision: draft.revision + 1, message };
      return { ...draft, conflict: false };
    }),
    changeCommitList: vi.fn(async (_mode: "add" | "remove", paths: string[]): Promise<CommitListChange> => {
      draft = { ...draft, revision: draft.revision + 1, paths };
      return { ...draft, added: paths, removed: [], skipped: [] };
    }),
  };
  const persist = vi.fn();
  const controller = new SharedCommitDraft(api, local, vi.fn(), persist);
  return { api, controller, persist, remote: (message: string) => { draft = { ...draft, revision: draft.revision + 1, message }; } };
}

describe("shared commit message concurrency", () => {
  it("waits for its own list update when typing starts before that response returns", async () => {
    const { controller, api } = client();
    await controller.refresh();
    let resolve!: (value: { revision: number; paths: string[]; message: string; added: string[]; removed: string[]; skipped: string[] }) => void;
    api.changeCommitList.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const moving = controller.change("add", ["two.txt"]);
    await vi.waitFor(() => expect(api.changeCommitList).toHaveBeenCalled());
    controller.edit("Typed during move");
    const saving = controller.flush();
    expect(api.setCommitMessage).not.toHaveBeenCalled();
    api.setCommitMessage.mockResolvedValueOnce({ revision: 3, paths: ["one.txt", "two.txt"], message: "Typed during move", conflict: false });
    resolve({ revision: 2, paths: ["one.txt", "two.txt"], message: "Shared", added: ["two.txt"], removed: [], skipped: [] });
    expect(await moving).toBe(true);
    expect(await saving).toBe(true);
    expect(controller.conflict).toBe(false);
    expect(api.setCommitMessage).toHaveBeenCalledWith(2, "Typed during move");
  });

  it("receives remote edits while idle, but preserves local input on a stale write", async () => {
    const { controller, remote } = client();
    await controller.refresh();
    expect(controller.message).toBe("Shared");
    controller.edit("Local");
    remote("Agent edit");
    expect(await controller.flush()).toBe(false);
    expect(controller.message).toBe("Local");
    expect(controller.draft.message).toBe("Agent edit");
    expect(controller.conflict).toBe(true);
    expect(await controller.flush()).toBe(false);
    controller.useShared();
    expect(controller.message).toBe("Agent edit");
    expect(controller.pending).toBe(false);
    remote("Next edit");
    await controller.refresh();
    expect(controller.message).toBe("Next edit");
  });

  it("saves a newer keystroke after the in-flight save without a false poll conflict", async () => {
    const { controller, api } = client();
    await controller.refresh();
    let resolve!: (value: CommitListSnapshot & { conflict: boolean }) => void;
    api.setCommitMessage.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    controller.edit("First");
    const saved = controller.flush();
    controller.edit("Second");
    api.commitList.mockResolvedValueOnce({ revision: 2, paths: ["one.txt"], message: "First" });
    await controller.refresh();
    expect(controller.conflict).toBe(false);
    api.setCommitMessage.mockResolvedValueOnce({ revision: 3, paths: ["one.txt"], message: "Second", conflict: false });
    resolve({ revision: 2, paths: ["one.txt"], message: "First", conflict: false });
    expect(await saved).toBe(true);
    expect(api.setCommitMessage.mock.calls).toEqual([[1, "First"], [2, "Second"]]);
    expect(controller.message).toBe("Second");
    expect(controller.pending).toBe(false);
  });

  it("retains the original revision on reload and requires an explicit conflict resolution", async () => {
    const { controller, api, remote, persist } = client({ message: "Recovered local input", baseRevision: 0 });
    await controller.refresh();
    expect(controller.conflict).toBe(true);
    expect(await controller.change("add", ["two.txt"])).toBe(false);
    expect(api.changeCommitList).not.toHaveBeenCalled();
    remote("Changed again before Save mine");
    expect(await controller.saveMine()).toBe(false);
    expect(controller.message).toBe("Recovered local input");
    expect(await controller.saveMine()).toBe(true);
    expect(persist).toHaveBeenLastCalledWith(undefined);
  });

  it("migrates a legacy message only into an empty shared message and preserves failed saves", async () => {
    const { controller, api, remote } = client({ message: "Legacy", baseRevision: null });
    remote("");
    await controller.refresh();
    expect(controller.conflict).toBe(false);
    api.setCommitMessage.mockRejectedValueOnce(new Error("offline"));
    expect(await controller.flush()).toBe(false);
    expect(controller.message).toBe("Legacy");
    expect(controller.pending).toBe(true);
    expect(await controller.flush()).toBe(true);
    expect(await controller.change("add", ["two.txt"])).toBe(true);
    expect(controller.draft.paths).toEqual(["two.txt"]);
    expect(controller.message).toBe("Legacy");
  });
});
