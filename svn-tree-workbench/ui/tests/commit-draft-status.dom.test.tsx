import { act, fireEvent, render, screen, waitFor } from "@testing-library/preact";
import { describe, expect, it, vi } from "vitest";
import { CommitDraftStatus } from "../src/components/CommitDraftStatus";
import { SharedCommitDraft } from "../src/lib/shared-commit-draft";
import { CommitMessageRecovery } from "../src/lib/commit-message-recovery";
import { setDocumentLocale } from "../src/i18n";

async function setup() {
  setDocumentLocale("zh-CN");
  let revision = 1;
  const api = {
    commitList: vi.fn(async () => ({ revision, message: "", paths: [] })),
    setCommitMessage: vi.fn(async (_revision: number, message: string) => ({ revision: ++revision, message, paths: [], conflict: false })),
    changeCommitList: vi.fn(),
  };
  let changed = () => {};
  const persist = vi.fn();
  const draft = new SharedCommitDraft(api, undefined, () => changed(), persist);
  await draft.refresh();
  const recovery = new CommitMessageRecovery({ commitMessageBuffers: async () => [],
    saveCommitMessageBuffer: async () => ({ conflict: false }), removeCommitMessageBuffer: async () => ({ conflict: false }) });
  const view = render(<CommitDraftStatus draft={draft} recovery={recovery} disabled={false} />);
  changed = () => view.rerender(<CommitDraftStatus draft={draft} recovery={recovery} disabled={false} />);
  return { draft, api, persist, recovery, view, changed };
}

describe("commit message feedback", () => {
  it("keeps ordinary typing and successful autosaves silent without losing input", async () => {
    const { draft, api, persist, view } = await setup();
    for (const message of ["b", "bo", "boss音效配置"]) {
      act(() => draft.edit(message));
      expect(draft.pending).toBe(true);
      expect(view.container.childElementCount).toBe(0);
      await act(async () => { expect(await draft.flush()).toBe(true); });
      expect(view.container.childElementCount).toBe(0);
      expect(draft.message).toBe(message);
    }
    expect(api.setCommitMessage).toHaveBeenLastCalledWith(3, "boss音效配置");
    expect(persist).toHaveBeenLastCalledWith(undefined);
  });

  it("shows a real save failure and retains the message through retry", async () => {
    const { draft, api } = await setup();
    api.setCommitMessage.mockRejectedValueOnce(new Error("同步失败"));
    act(() => draft.edit("保留我的说明"));
    await act(async () => { expect(await draft.flush()).toBe(false); });
    expect(screen.getByRole("alert").textContent).toContain("同步失败");
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(draft.message).toBe("保留我的说明");
    expect(draft.pending).toBe(false);
  });

  it("keeps concurrent-edit and recovered-input reconciliation visible", async () => {
    const { draft, api } = await setup();
    api.setCommitMessage.mockResolvedValueOnce({ revision: 2, message: "共享说明", paths: [], conflict: true });
    act(() => draft.edit("本地说明"));
    await act(async () => { expect(await draft.flush()).toBe(false); });
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "使用共享说明" })).toBeTruthy();
    expect(draft.message).toBe("本地说明");
    act(() => draft.restore({ message: "恢复的说明", baseRevision: 1 }));
    expect(screen.getByRole("alert").textContent).toContain("恢复");
    expect(draft.conflict).toBe(true);
  });

  it("keeps recovery storage errors visible without an empty feedback heading", async () => {
    const { draft, recovery, changed, view } = await setup();
    act(() => { draft.edit("待恢复输入"); recovery.error = true; changed(); });
    expect(screen.getByRole("alert").textContent).toContain("副本");
    expect(view.container.querySelector(".commit-draft-status > span")).toBeNull();
    expect(screen.getByRole("button", { name: "复制说明" })).toBeTruthy();
  });
});
