import { act, fireEvent, screen, waitFor, within } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ApiClient } from "../src/api";
import { ChangesView } from "../src/components/ChangesView";
import type { RepositoryLockState } from "../src/lib/repository-locks";
import {
  readWorkingCopyUiState,
  workingCopyUiStateStorageKey,
} from "../src/lib/working-copy-ui-state";
import type { AddPreview, CommitPreview, OperationJobSnapshot, StatusItem, StatusSnapshot, TreeNode } from "../src/types";
import type { ConfirmationTier, OperationPlan } from "../../shared/operation-plan.js";
import { createDeferred, renderWorkbench } from "./render-workbench";
import { withoutConflictArtifacts } from "../src/lib/conflict-artifacts";

function status(path: string, itemStatus = "modified", isVersioned = true, isDirectory = false): StatusItem {
  return {
    path,
    absolutePath: `D:\\fixture\\${path}`,
    name: path.split("/").at(-1) ?? path,
    itemStatus,
    propertyStatus: "none",
    isVersioned,
    isDirectory,
    treeConflicted: false,
  };
}

function fileNode(item: StatusItem): TreeNode {
  return {
    id: item.path,
    name: item.name,
    path: item.path,
    kind: item.isDirectory ? "directory" : "file",
    status: item,
    children: [],
    descendantChangeCount: 1,
  };
}

const srcDirectory = status("Src", "added", true, true);
const srcA = status("Src/a.txt", "added", true);
const srcB = status("Src/b.txt", "modified", true);
const modified = status("modified.txt", "modified", true);
const unversioned = status("new.txt", "unversioned", false);

const srcNode: TreeNode = {
  id: "Src",
  name: "Src",
  path: "Src",
  kind: "directory",
  status: srcDirectory,
  children: [fileNode(srcA), fileNode(srcB)],
  descendantChangeCount: 3,
};

const snapshot: StatusSnapshot = {
  info: {
    scopePath: "D:\\fixture",
    workingCopyRoot: "D:\\fixture",
    repositoryRoot: "https://example.test/svn/repo",
    repositoryUrl: "https://example.test/svn/repo/trunk",
    repositoryUuid: "11111111-1111-4111-8111-111111111111",
    revision: 1,
  },
  generatedAt: "2026-09-01T00:00:00.000Z",
  hash: "status-hash-1",
  items: [srcDirectory, srcA, srcB, modified, unversioned],
  tree: [srcNode, fileNode(modified), fileNode(unversioned)],
};

function commitPlan(
  requestedPaths: string[],
  requiredPaths: string[] = [],
  tier: ConfirmationTier = "in-task",
): OperationPlan {
  return {
    planId: "plan",
    kind: "commit",
    intentRevision: 1,
    requestedTargets: requestedPaths.map((path) => ({ path, kind: "file" as const })),
    requiredTargets: requiredPaths.map((path) => ({
      path,
      kind: "directory" as const,
      reason: "added-ancestor" as const,
      requiredBy: requestedPaths[0] ?? path,
    })),
    effects: requestedPaths.map((path) => ({
      target: path,
      kind: "remote-revision" as const,
      scope: "repository" as const,
      appliesTo: "node" as const,
    })),
    risks: tier === "consequence" ? ["affects-subtree", "writes-repository"] : ["writes-repository"],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: tier,
  };
}

function terminalAddJob(): OperationJobSnapshot {
  return {
    id: "job-add-1",
    kind: "add",
    state: "succeeded",
    createdAt: "2026-09-01T00:00:00.000Z",
    finishedAt: "2026-09-01T00:00:01.000Z",
    cancellable: false,
    progress: { phase: "succeeded", message: "Added.", processedItems: 1 },
    recentEvents: [],
    resultMayBePartial: false,
    remoteOutcomeNeedsVerification: false,
  };
}

function renderChangesView(options: {
  previewCommit?: (paths: string[], message: string) => Promise<CommitPreview>;
  previewAdd?: (paths: string[]) => Promise<AddPreview>;
  executeAdd?: (previewId: string) => Promise<OperationJobSnapshot>;
  executeCommit?: (previewId: string) => Promise<OperationJobSnapshot>;
  onAuthRequired?: (retry: () => Promise<void>, repositoryRoot?: string, onCancel?: () => void) => void;
  customSnapshot?: StatusSnapshot;
  repository?: RepositoryLockState;
} = {}) {
  const usedSnapshot = options.customSnapshot ?? snapshot;
  const previewCommit = options.previewCommit ?? vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
    .mockImplementation((paths, message) => Promise.resolve({
      previewId: "commit-preview",
      expiresAt: "2026-09-01T01:00:00.000Z",
      message,
      paths: [...paths],
      snapshotHash: usedSnapshot.hash,
      plan: commitPlan([...paths]),
    }));
  const previewAdd = options.previewAdd ?? vi.fn<(paths: string[]) => Promise<AddPreview>>().mockResolvedValue({
    previewId: "add-preview",
    expiresAt: "2026-09-01T01:00:00.000Z",
    paths: [unversioned.path],
    snapshotHash: usedSnapshot.hash,
  });
  const executeAdd = options.executeAdd ?? vi.fn<(previewId: string) => Promise<OperationJobSnapshot>>()
    .mockImplementation(() => Promise.resolve(terminalAddJob()));
  const executeCommit = options.executeCommit ?? vi.fn<(previewId: string) => Promise<OperationJobSnapshot>>().mockResolvedValue({
    id: "job-1",
    kind: "commit",
    state: "queued",
    createdAt: "2026-09-01T00:00:00.000Z",
    cancellable: true,
    progress: { phase: "queued", message: "Waiting to start.", processedItems: 0 },
    recentEvents: [],
    resultMayBePartial: false,
    remoteOutcomeNeedsVerification: false,
  });
  const onJobStarted = vi.fn();
  const onNotice = vi.fn();
  const onOperation = vi.fn();
  const onActionTargetsChange = vi.fn();
  const onRefresh = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const onAcquireWriteIntent = vi.fn((key: string, existing?: Readonly<object>) => existing ?? Object.freeze({ key }));
  const onReleaseWriteIntent = vi.fn();
  let commitListPaths: string[] = [];
  let commitListRevision = 0;
  let commitListMessage = "";
  let unfollowed: string[] = [];
  const api = {
    commitMessageBuffers: vi.fn().mockResolvedValue([]),
    saveCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
    removeCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
    fileIcons: vi.fn().mockResolvedValue({ icons: {} }),
    commitList: vi.fn(async () => ({ message: commitListMessage, revision: commitListRevision, paths: [...commitListPaths] })),
    setCommitMessage: vi.fn(async (expectedRevision: number, message: string) => {
      if (commitListRevision !== expectedRevision) return { revision: commitListRevision, paths: [...commitListPaths], message: commitListMessage, conflict: true };
      commitListMessage = message;
      commitListRevision += 1;
      return { revision: commitListRevision, paths: [...commitListPaths], message, conflict: false };
    }),
    changeCommitList: vi.fn(async (mode: "add" | "remove", paths: string[]) => {
      const current = new Set(commitListPaths);
      const added = mode === "add" ? paths.filter((item) => !current.has(item)) : [];
      const removed = mode === "remove" ? paths.filter((item) => current.has(item)) : [];
      const skipped = paths.filter((item) => mode === "add" ? current.has(item) : !current.has(item));
      commitListPaths = mode === "add" ? [...commitListPaths, ...added] : commitListPaths.filter((item) => !removed.includes(item));
      if (added.length || removed.length) commitListRevision += 1;
      return { message: commitListMessage, revision: commitListRevision, paths: [...commitListPaths], added, removed, skipped };
    }),
    previewCommit,
    previewAdd,
    executeAdd,
    executeCommit,
    changeFocus: vi.fn(async () => ({ unfollowed: [...unfollowed] })),
    setChangeFocus: vi.fn(async (change: { unfollow: string } | { follow: string }) => {
      unfollowed = "unfollow" in change ? [...unfollowed, change.unfollow] : unfollowed.filter((item) => item !== change.follow);
      return { unfollowed: [...unfollowed] };
    }),
  } as unknown as ApiClient & { changeFocus: ReturnType<typeof vi.fn>; setChangeFocus: ReturnType<typeof vi.fn> };
  const result = renderWorkbench(() => <ChangesView
    api={api}
    snapshot={usedSnapshot}
    repository={options.repository}
    refreshing={false}
    readOnly={false}
    changeFilters={new Set(["modified", "added", "deleted", "unversioned", "conflicted", "locked", "blocked"])}
    changeKindFilters={new Set(["files", "directories"])}
    diffVisible={false}
    onDiffVisibleChange={vi.fn()}
    onRefresh={onRefresh}
    onNotice={onNotice}
    onOperation={onOperation}
    onActionTargetsChange={onActionTargetsChange}
    onAcquireWriteIntent={onAcquireWriteIntent}
    onReleaseWriteIntent={onReleaseWriteIntent}
    onJobStarted={onJobStarted}
    onAuthRequired={options.onAuthRequired ?? vi.fn()}
    storageScopeId="staging-fixture-scope"
    commitCompletionKey={0}
  />, { api, session: {} });
  const mainPanel = screen.getByText("工作副本变更").closest("section");
  if (!mainPanel) throw new Error("ChangesView main panel was not rendered.");
  const composer = document.querySelector(".commit-composer");
  if (!composer) throw new Error("Commit composer was not rendered.");
  return {
    previewCommit,
    previewAdd,
    executeAdd,
    executeCommit,
    onJobStarted,
    onNotice,
    onOperation,
    onActionTargetsChange,
    onRefresh,
    onAcquireWriteIntent,
    onReleaseWriteIntent,
    api,
    setExternalMessage: (message: string) => { commitListMessage = message; commitListRevision += 1; },
    addExternal: (paths: string[]) => {
      commitListPaths = [...new Set([...commitListPaths, ...paths])];
      commitListRevision += 1;
    },
    mainPanel,
    view: result,
    composer: composer as HTMLElement,
  };
}

function restArea(): HTMLElement {
  return screen.getByTestId("changes-rest-area");
}

function stagedArea(): HTMLElement {
  return screen.getByTestId("changes-staged-area");
}

type TestUser = ReturnType<typeof userEvent.setup>;

async function stageRows(user: TestUser, names: string[]) {
  for (const name of names) {
    await user.click(within(restArea()).getByRole("checkbox", { name: `选择 ${name}` }));
  }
  const button = within(restArea()).getByRole("button", { name: /加入本次提交/u }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  await user.click(button);
  await waitFor(() => expect(within(stagedArea()).getAllByRole("checkbox").length).toBeGreaterThan(0));
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("ChangesView staging areas commit model", () => {
  it("keeps the known repository lock owner visible when a modified file moves between staging areas", async () => {
    const user = userEvent.setup();
    renderChangesView({ repository: { stale: false, checkState: { state: "complete" }, snapshot: {
      info: snapshot.info, generatedAt: snapshot.generatedAt, includeExternals: false, hasRemoteChanges: false,
      groups: [{ kind: "working-copy", path: ".", scopePath: snapshot.info.scopePath, target: snapshot.info,
        items: [{ ...modified, repositoryItemStatus: "none", repositoryPropertyStatus: "none", outOfDate: false, repositoryLock: { owner: "qa_lock_owner", comment: "Editing" } }] }],
    } } });
    expect(within(restArea()).getByText("qa_lock_owner")).toBeTruthy();
    expect(within(restArea()).getByRole("img", { name: "由 qa_lock_owner：Editing 锁定" })).toBeTruthy();
    await stageRows(user, ["modified.txt"]);
    expect(within(restArea()).queryByText("qa_lock_owner")).toBeNull();
    expect(within(stagedArea()).getByText("qa_lock_owner")).toBeTruthy();
  });
  it("defaults the commit area to flat and controls each area's mode independently", async () => {
    const user = userEvent.setup();
    renderChangesView();
    const restMode = within(restArea()).getByRole("button", { name: "平铺视图" });
    const stagedMode = within(stagedArea()).getByRole("button", { name: "平铺视图" });
    expect(restMode.getAttribute("aria-pressed")).toBe("false");
    expect(stagedMode.getAttribute("aria-pressed")).toBe("true");
    await stageRows(user, ["a.txt"]);
    expect(within(stagedArea()).getByRole("button", { name: "Src/a.txt" })).toBeTruthy();
    await user.click(stagedMode);
    expect(within(stagedArea()).getByRole("button", { name: "a.txt" })).toBeTruthy();
    expect(restMode.getAttribute("aria-pressed")).toBe("false");
    await user.click(restMode);
    expect(stagedMode.getAttribute("aria-pressed")).toBe("false");
    expect(within(restArea()).getByRole("button", { name: "Src/b.txt" })).toBeTruthy();
    expect(within(stagedArea()).getByRole("button", { name: "a.txt" })).toBeTruthy();
  });

  it("syncs Agent messages and preserves unsaved typing on a concurrent update", async () => {
    const user = userEvent.setup();
    const { setExternalMessage, api } = renderChangesView();
    const input = screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    setExternalMessage("Agent message");
    await waitFor(() => expect(input.value).toBe("Agent message"), { timeout: 2_000 });
    setExternalMessage("New Agent message");
    fireEvent.input(input, { target: { value: "My unsaved text" } });
    await screen.findByText("共享草稿已更新，当前输入已保留。");
    expect(input.value).toBe("My unsaved text");
    expect((await api.commitList()).message).toBe("New Agent message");
    await user.click(screen.getByRole("button", { name: "保存当前说明" }));
    await waitFor(async () => expect((await api.commitList()).message).toBe("My unsaved text"));
    expect(screen.queryByText("共享草稿已更新，当前输入已保留。")).toBeNull();
  });

  it("shows Agent additions in the same list while the page remains open", async () => {
    const { addExternal } = renderChangesView();
    addExternal(["modified.txt"]);
    await waitFor(() => expect(within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" })).toBeTruthy(), { timeout: 2_000 });
  });
  it("moves rows into the commit area with an explicit transfer step", async () => {
    const user = userEvent.setup();
    const { previewCommit, composer } = renderChangesView();

    // Nothing is staged initially: the commit area explains how rows join.
    expect(within(stagedArea()).getByText(/暂无待提交变更/u)).toBeTruthy();

    // Membership is expressed by the area, not by a checkbox state, and moving
    // a row runs no SVN command and opens no review.
    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 modified.txt" }));
    await user.click(within(restArea()).getByRole("button", { name: "加入本次提交（1）" }));

    expect(within(restArea()).queryByRole("checkbox", { name: "选择 modified.txt" })).toBeNull();
    // The moved row lands selected in the commit area as the visible result.
    const landed = within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" }) as HTMLInputElement;
    expect(landed.checked).toBe(true);
    expect(previewCommit).not.toHaveBeenCalled();

    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Reviewed selection");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));

    await waitFor(() => expect(previewCommit).toHaveBeenCalledTimes(1));
    expect(previewCommit).toHaveBeenCalledWith(["modified.txt"], "Reviewed selection");
    // Review opens over the unchanged draft and staging areas.
    expect(document.querySelector(".commit-composer")).toBe(composer);
    const inline = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    expect(within(inline).getByText("modified.txt")).toBeTruthy();
  });

  it("moves staged rows back to the remaining area without touching SVN", async () => {
    const user = userEvent.setup();
    const { previewCommit } = renderChangesView();

    await stageRows(user, ["a.txt", "b.txt", "modified.txt"]);
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/b.txt" })).toBeTruthy();

    // A plain name click replaces the area selection, then the move-back
    // button returns exactly that row.
    await user.click(within(stagedArea()).getByRole("button", { name: "Src/b.txt" }));
    await user.click(within(stagedArea()).getByRole("button", { name: "移出本次提交（1）" }));

    expect(within(stagedArea()).queryByRole("checkbox", { name: "选择 Src/b.txt" })).toBeNull();
    const returned = within(restArea()).getByRole("checkbox", { name: "选择 b.txt" }) as HTMLInputElement;
    expect(returned.checked).toBe(true);
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/a.txt" })).toBeTruthy();
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" })).toBeTruthy();
    expect(previewCommit).not.toHaveBeenCalled();
  });

  it("shows the staged and remaining areas as complementary projections of one change set", async () => {
    const user = userEvent.setup();
    const { previewCommit, mainPanel } = renderChangesView();

    await stageRows(user, ["a.txt", "b.txt", "modified.txt"]);

    // The rest area keeps Src (itself changed) and new.txt; the staged area
    // holds the three moved paths; the header total stays the sum of both.
    expect(within(restArea()).getByRole("checkbox", { name: "选择 Src" })).toBeTruthy();
    expect(within(restArea()).getByRole("checkbox", { name: "选择 new.txt" })).toBeTruthy();
    expect(within(restArea()).queryByRole("checkbox", { name: "选择 a.txt" })).toBeNull();
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/a.txt" })).toBeTruthy();
    const restBadge = within(restArea()).getByLabelText("2 项变更");
    const stagedBadge = within(stagedArea()).getByLabelText("3 项变更");
    expect(restBadge.textContent).toBe("2");
    expect(stagedBadge.textContent).toBe("3");
    expect(within(mainPanel).getByLabelText("5 项变更").textContent).toBe("5");
    expect(previewCommit).not.toHaveBeenCalled();
  });

  it("reports when every remaining change has been staged instead of claiming a clean copy", async () => {
    const user = userEvent.setup();
    renderChangesView();

    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.keyboard("{Control>}a{/Control}");
    await user.click(within(restArea()).getByRole("button", { name: "加入本次提交（5）" }));

    expect(await within(restArea()).findByText("其余变更已全部加入本次提交。")).toBeTruthy();
    expect(within(stagedArea()).getByLabelText("5 项变更").textContent).toBe("5");
  });

  it("scopes Ctrl+A to the visible rows of one area", async () => {
    const user = userEvent.setup();
    renderChangesView();

    await stageRows(user, ["modified.txt"]);
    await user.click(within(restArea()).getByRole("button", { name: "a.txt" }));
    await user.keyboard("{Control>}a{/Control}");

    // All remaining visible rows are selected in the rest area…
    expect(within(restArea()).getByRole("button", { name: "加入本次提交（4）" })).toBeTruthy();
    // …while the staged area selection stays exactly the previously moved row.
    expect(within(stagedArea()).getByRole("button", { name: "移出本次提交（1）" })).toBeTruthy();
  });

  it("names the missing step on a disabled review button instead of an unversioned-path block", async () => {
    const user = userEvent.setup();
    renderChangesView();
    const reviewButton = () => document.querySelector<HTMLButtonElement>("[data-commit-review]")!;

    expect(reviewButton().disabled).toBe(true);
    await waitFor(() => expect(reviewButton().title).toBe("先把要提交的变更移到“待提交”。"));

    await stageRows(user, ["modified.txt", "new.txt"]);
    await waitFor(() => expect(reviewButton().title).toBe("先填写提交说明。"));
    expect(reviewButton().title).not.toContain("加入 SVN");
    // The same reason stays visible next to the button and describes it.
    const hint = screen.getByTestId("commit-review-hint");
    expect(hint.textContent).toBe("先填写提交说明。");
    expect(reviewButton().getAttribute("aria-describedby")).toBe(hint.id);

    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Ship it");
    await waitFor(() => expect(reviewButton().disabled).toBe(false));
    expect(reviewButton().title).toBe("");
    expect(hint.textContent).toBe("");
    expect(reviewButton().hasAttribute("aria-describedby")).toBe(false);
  });

  it("notes how many conflict copies are hidden from the list, from the same filtered snapshot", async () => {
    const victim: StatusItem = { ...status("clash.txt", "conflicted", true), conflictArtifacts: ["clash.txt.mine", "clash.txt.r3"] };
    const copies = [status("clash.txt.mine", "unversioned", false), status("clash.txt.r3", "unversioned", false)];
    const full: StatusSnapshot = {
      ...snapshot,
      hash: "status-hash-artifacts",
      items: [...snapshot.items, victim, ...copies],
      tree: [...snapshot.tree, fileNode(victim), ...copies.map(fileNode)],
    };
    renderChangesView({ customSnapshot: withoutConflictArtifacts(full) });

    const note = await screen.findByTestId("hidden-conflict-artifacts");
    expect(note.textContent).toBe("已隐藏 2 个冲突产物文件");
    expect(note.title).toContain("clash.txt: clash.txt.mine, clash.txt.r3");
    expect(within(restArea()).queryByText("clash.txt.mine")).toBeNull();
    expect(within(restArea()).getByText("clash.txt")).toBeTruthy();
  });

  it("shows no hidden-copy note when nothing was hidden", () => {
    renderChangesView();
    expect(screen.queryByTestId("hidden-conflict-artifacts")).toBeNull();
  });

  it.each([
    ["text", { itemStatus: "conflicted" }],
    ["property", { propertyStatus: "conflicted" }],
    ["tree", { treeConflicted: true }],
  ] as const)("keeps review disabled while a staged item has a %s conflict", async (_label, conflict) => {
    const user = userEvent.setup();
    const conflicted: StatusItem = { ...status("clash.txt", "modified", true), ...conflict };
    renderChangesView({
      customSnapshot: {
        ...snapshot,
        hash: `status-hash-conflict-${_label}`,
        items: [...snapshot.items, conflicted],
        tree: [...snapshot.tree, fileNode(conflicted)],
      },
    });
    const reviewButton = () => document.querySelector<HTMLButtonElement>("[data-commit-review]")!;

    await stageRows(user, ["modified.txt", "clash.txt"]);
    await waitFor(() => expect(reviewButton().title).toBe("先解决冲突再提交：clash.txt"));
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Ship it");
    expect(reviewButton().disabled).toBe(true);
    expect(reviewButton().title).toBe("先解决冲突再提交：clash.txt");
  });

  it("runs the compact confirmation to execution", async () => {
    const user = userEvent.setup();
    const { executeCommit, onJobStarted, composer } = renderChangesView();

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Ship it");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    const inline = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    // Writing the repository is the normal purpose of a commit, not a warning:
    // the compact confirmation lists the exact paths without a generic risk line.
    expect(inline.textContent).toContain("modified.txt");
    expect(inline.textContent).not.toContain("写入仓库");
    // A short exact-path list is open by default.
    const exactPaths = [...inline.querySelectorAll("details")].find((details) => details.querySelector("summary")?.textContent === "路径 · 1");
    expect(exactPaths?.open).toBe(true);
    await user.click(within(inline).getByRole("button", { name: "提交这 1 项" }));

    await waitFor(() => expect(executeCommit).toHaveBeenCalledWith("commit-preview"));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
  });

  it("runs Add and Commit as one task through one lease", async () => {
    const user = userEvent.setup();
    const {
      previewAdd,
      previewCommit,
      executeAdd,
      executeCommit,
      onJobStarted,
      onAcquireWriteIntent,
      composer,
    } = renderChangesView();

    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Add and commit");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));

    // The review previews the Add only: no commit preview, no SVN write yet.
    await waitFor(() => expect(previewAdd).toHaveBeenCalledWith(["new.txt"]));
    expect(previewCommit).not.toHaveBeenCalled();
    expect(executeAdd).not.toHaveBeenCalled();
    expect(executeCommit).not.toHaveBeenCalled();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);

    const addPhase = await screen.findByRole("dialog", { name: "确认加入并提交" });
    expect(within(addPhase).getByText("new.txt")).toBeTruthy();
    expect(addPhase.textContent).not.toContain("会先加入 SVN 再提交");
    expect(addPhase.textContent).not.toContain("被忽略的路径不会出现在清单中");
    expect(within(addPhase).getByRole("button", { name: "添加并提交 2 项" })).toBeTruthy();

    // One decision covers the whole task: the Add runs, the chained commit
    // preview matches the reviewed intent, and the commit executes without a
    // second confirmation.
    await user.click(within(addPhase).getByRole("button", { name: "添加并提交 2 项" }));
    await waitFor(() => expect(executeAdd).toHaveBeenCalledWith("add-preview"));
    await waitFor(() => expect(previewCommit).toHaveBeenCalledWith(["modified.txt", "new.txt"], "Add and commit"));
    await waitFor(() => expect(executeCommit).toHaveBeenCalledWith("commit-preview"));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).toBeNull();

    // Only the final commit job is reported, and it carries the lease first
    // acquired for the Add preview.
    const firstLease = onAcquireWriteIntent.mock.results[0]?.value;
    expect(onJobStarted.mock.calls[0]?.[3]).toBe(firstLease);
    // Wiring: the commit job hands the current draft revision to the App
    // settle path, so a late result from an older job cannot clear a newer
    // draft.
    const stored = readWorkingCopyUiState(window.sessionStorage, {
      scopeId: "staging-fixture-scope",
      repositoryUuid: snapshot.info.repositoryUuid,
    });
    expect(onJobStarted.mock.calls[0]?.[2]).toBe(stored?.changes.commitDraftRevision);
    expect(typeof onJobStarted.mock.calls[0]?.[2]).toBe("number");
  });

  it("pauses the chained task when the commit scope changes after the Add", async () => {
    const user = userEvent.setup();
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockImplementation((paths, message) => Promise.resolve({
        previewId: "commit-preview",
        expiresAt: "2026-09-01T01:00:00.000Z",
        message,
        paths: ["modified.txt", "new.txt", "extra.txt"],
        snapshotHash: snapshot.hash,
        plan: commitPlan(["modified.txt", "new.txt", "extra.txt"]),
      }));
    const { executeAdd, executeCommit, onJobStarted, composer } = renderChangesView({ previewCommit });

    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Add and commit");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));
    const addPhase = await screen.findByRole("dialog", { name: "确认加入并提交" });
    await user.click(within(addPhase).getByRole("button", { name: "添加并提交 2 项" }));

    await waitFor(() => expect(executeAdd).toHaveBeenCalledWith("add-preview"));
    // The chained preview came back wider than the reviewed intent: the task
    // pauses on a fresh confirmation instead of executing silently.
    const commitPhase = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    expect(commitPhase.textContent).toContain("已加入 SVN");
    expect(within(commitPhase).getByText("extra.txt")).toBeTruthy();
    expect(executeCommit).not.toHaveBeenCalled();

    await user.click(within(commitPhase).getByRole("button", { name: "提交这 3 项" }));
    await waitFor(() => expect(executeCommit).toHaveBeenCalledWith("commit-preview"));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
  });

  it("writes nothing when the Add phase is cancelled", async () => {
    const user = userEvent.setup();
    const { previewAdd, previewCommit, executeAdd, executeCommit, onRefresh, composer } = renderChangesView();

    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Add and commit");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));

    const addPhase = await screen.findByRole("dialog", { name: "确认加入并提交" });
    await user.click(within(addPhase).getByRole("button", { name: "取消" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "确认加入并提交" })).toBeNull());
    expect(previewAdd).toHaveBeenCalledTimes(1);
    expect(executeAdd).not.toHaveBeenCalled();
    expect(previewCommit).not.toHaveBeenCalled();
    expect(executeCommit).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // No write happened, so no refresh; the draft message survives.
    expect(onRefresh).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Add and commit");
  });

  it("keeps the added state visible when the commit phase is cancelled after a successful Add", async () => {
    const user = userEvent.setup();
    // Force the chain to pause after the Add: the chained commit preview comes
    // back wider than the reviewed intent, so phase two waits for the user.
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockImplementation((paths, message) => Promise.resolve({
        previewId: "commit-preview",
        expiresAt: "2026-09-01T01:00:00.000Z",
        message,
        paths: ["modified.txt", "new.txt", "extra.txt"],
        snapshotHash: snapshot.hash,
        plan: commitPlan(["modified.txt", "new.txt", "extra.txt"]),
      }));
    const { executeAdd, executeCommit, onRefresh, composer } = renderChangesView({ previewCommit });

    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Add and commit");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));

    const addPhase = await screen.findByRole("dialog", { name: "确认加入并提交" });
    await user.click(within(addPhase).getByRole("button", { name: "添加并提交 2 项" }));
    await waitFor(() => expect(executeAdd).toHaveBeenCalledWith("add-preview"));
    const commitPhase = await screen.findByRole("dialog", { name: "确认 SVN 提交" });

    await user.click(within(commitPhase).getByRole("button", { name: "取消" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "确认 SVN 提交" })).toBeNull());
    expect(previewCommit).toHaveBeenCalledTimes(1);
    expect(executeCommit).not.toHaveBeenCalled();
    // The Add already wrote to the working copy: cancelling phase two must not
    // revert it, and the list refreshes to show the real added status.
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });

  it("keeps the standalone Add preview on the modal gate", async () => {
    const user = userEvent.setup();
    const { previewAdd, previewCommit } = renderChangesView();

    await stageRows(user, ["new.txt"]);
    await user.click(screen.getByRole("button", { name: "加入 SVN（1）" }));

    await waitFor(() => expect(previewAdd).toHaveBeenCalledWith(["new.txt"]));
    expect(previewCommit).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "确认加入 SVN" })).toBeTruthy();
  });

  it("keeps the chained commit confirmation open for re-check when the commit execution fails", async () => {
    const user = userEvent.setup();
    const executeCommit = vi.fn<(previewId: string) => Promise<OperationJobSnapshot>>()
      .mockRejectedValue(new ApiError("Commit failed: network unreachable", 500));
    const { previewCommit, executeAdd, onNotice, onRefresh, composer } = renderChangesView({ executeCommit });

    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Add and commit");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));
    const addPhase = await screen.findByRole("dialog", { name: "确认加入并提交" });
    await user.click(within(addPhase).getByRole("button", { name: "添加并提交 2 项" }));
    await waitFor(() => expect(executeAdd).toHaveBeenCalledWith("add-preview"));
    // The chained commit executes as the same task and fails.
    await waitFor(() => expect(executeCommit).toHaveBeenCalledWith("commit-preview"));

    // The Add already wrote to the working copy: the confirmation stays open
    // with the failure, no automatic refresh rewrites the list underneath the
    // user, and the draft is untouched.
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toContain("network unreachable");
    expect(screen.getByRole("dialog", { name: "确认 SVN 提交" })).toBeTruthy();
    expect(onNotice).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Add and commit");

    // Re-check re-previews the same intent; the user then retries the commit.
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(previewCommit).toHaveBeenCalledTimes(2));
    expect(previewCommit).toHaveBeenNthCalledWith(2, ["modified.txt", "new.txt"], "Add and commit");
    const reopened = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    await user.click(within(reopened).getByRole("button", { name: "提交这 2 项" }));
    await waitFor(() => expect(executeCommit).toHaveBeenCalledTimes(2));
    await within(screen.getByRole("dialog")).findByRole("alert");

    // Cancelling afterwards refreshes so the already-added paths show their
    // real status; nothing reverts them.
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "确认 SVN 提交" })).toBeNull());
    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1));
  });

  it("keeps the draft and staging when the credentials prompt is cancelled", async () => {
    const user = userEvent.setup();
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockRejectedValue(new ApiError("Authentication required", 401, "SVN_AUTH_REQUIRED"));
    let cancelAuth: (() => void) | undefined;
    const onAuthRequired = vi.fn((retry: () => Promise<void>, repositoryRoot?: string, onCancel?: () => void) => {
      cancelAuth = onCancel;
    });
    renderChangesView({ previewCommit, onAuthRequired });

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Needs auth");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));

    await waitFor(() => expect(onAuthRequired).toHaveBeenCalledTimes(1));
    // The user dismisses the credentials prompt: the lease is released, no
    // confirmation opens, and the draft plus staging survive intact.
    cancelAuth?.();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Needs auth");
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" })).toBeTruthy();
  });

  it("notifies when migrated or stored inclusions vanish from the current status", async () => {
    // Simulate a v1 session payload whose draft names a path that no longer
    // appears in the status: the migration keeps the draft, and the snapshot
    // reconcile must tell the user what dropped out instead of vanishing it.
    window.sessionStorage.setItem(
      workingCopyUiStateStorageKey("staging-fixture-scope"),
      JSON.stringify({
        version: 1,
        repositoryUuid: snapshot.info.repositoryUuid,
        changes: {
          treeStateInitialized: true,
          selectedPaths: ["gone.txt", "modified.txt"],
          selectedExpandedPaths: ["retired"],
          commitMessage: "Migrated draft",
        },
      }),
    );
    const { onNotice } = renderChangesView();

    const dropped = document.querySelector(".changes-draft-notice")!;
    await waitFor(() => expect(dropped).toBeTruthy());
    expect(dropped.querySelector("summary")?.textContent).toContain("1");
    expect(dropped.querySelector("summary")?.textContent).not.toContain("gone.txt");
    expect(dropped.querySelector("li")?.textContent).toBe("gone.txt");
    expect(onNotice).not.toHaveBeenCalled();
    // The surviving member lands in the commit area and the message migrates.
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" })).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Migrated draft");
    expect(screen.queryByRole("checkbox", { name: "选择 gone.txt" })).toBeNull();
  });

  it("keeps consequence-tier commit confirmations on the modal gate", async () => {
    const user = userEvent.setup();
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockImplementation((paths, message) => Promise.resolve({
        previewId: "commit-preview",
        expiresAt: "2026-09-01T01:00:00.000Z",
        message,
        paths: [...paths],
        snapshotHash: snapshot.hash,
        plan: commitPlan([...paths], [], "consequence"),
      }));
    const { executeCommit, composer } = renderChangesView({ previewCommit });

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Risky");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "确认 SVN 提交" })).toBeTruthy();
    expect(within(dialog).getByText(/删除或复制完整的目录子树/)).toBeTruthy();
    expect(document.querySelector(".commit-review")).toBeNull();

    await user.click(within(dialog).getByRole("button", { name: "提交" }));
    await waitFor(() => expect(executeCommit).toHaveBeenCalledWith("commit-preview"));
  });

  it("shows a stale preview inline with the plan diff and keeps the draft on re-check", async () => {
    const user = userEvent.setup();
    const stalePreview: CommitPreview = {
      previewId: "commit-preview-stale",
      expiresAt: "2026-09-01T01:00:00.000Z",
      message: "Reviewed selection",
      paths: ["Src/a.txt"],
      snapshotHash: snapshot.hash,
      plan: commitPlan(["Src/a.txt"]),
    };
    const renewedPreview: CommitPreview = {
      ...stalePreview,
      previewId: "commit-preview-renewed",
      paths: ["Src", "Src/a.txt"],
      plan: commitPlan(["Src/a.txt"], ["Src"]),
    };
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockResolvedValueOnce(stalePreview)
      .mockResolvedValue(renewedPreview);
    const executeCommit = vi.fn<(previewId: string) => Promise<OperationJobSnapshot>>()
      .mockRejectedValueOnce(new ApiError("Commit preview expired; review the current status again.", 409, "PREVIEW_CONFLICT"))
      .mockResolvedValue({
        id: "job-1",
        kind: "commit",
        state: "queued",
        createdAt: "2026-09-01T00:00:00.000Z",
        cancellable: true,
        progress: { phase: "queued", message: "Waiting to start.", processedItems: 0 },
        recentEvents: [],
        resultMayBePartial: false,
        remoteOutcomeNeedsVerification: false,
      });
    const { onJobStarted, onNotice, onRefresh, composer } = renderChangesView({ previewCommit, executeCommit });

    await stageRows(user, ["a.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Reviewed selection");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    const inline = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    await user.click(within(inline).getByRole("button", { name: "提交这 1 项" }));

    // The stale preview stays in the same dialog, preserving the draft without a toast.
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert.textContent).toContain("已复核的状态不再是最新");
    expect(alert.textContent).toContain("Commit preview expired");
    expect((within(inline).getByRole("button", { name: "提交这 1 项" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("dialog")).toBe(inline);
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Reviewed selection");
    expect(onJobStarted).not.toHaveBeenCalled();
    expect(onNotice).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(previewCommit).toHaveBeenCalledTimes(2));
    expect(previewCommit).toHaveBeenNthCalledWith(2, ["Src/a.txt"], "Reviewed selection");
    // The renewed plan diff lists the newly required ancestor inline.
    await within(screen.getByRole("dialog")).findByText("+ Src");

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "提交这 2 项" }));
    await waitFor(() => expect(executeCommit).toHaveBeenCalledTimes(2));
    expect(executeCommit).toHaveBeenNthCalledWith(2, "commit-preview-renewed");
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
  });

  it("invalidates approval while keeping the task, input node and composition in place", async () => {
    const user = userEvent.setup();
    const { previewCommit, composer } = renderChangesView();

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Draft");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    const review = await screen.findByRole("dialog", { name: "确认 SVN 提交" });

    const input = screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(5, 5);
    fireEvent.compositionStart(input);
    fireEvent.input(input, { target: { value: "Draft 中文" }, isComposing: true });
    expect(await within(screen.getByRole("dialog")).findByText(/内容已修改/u)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "确认 SVN 提交" })).toBe(review);
    expect(screen.getByRole("textbox", { name: "提交说明" })).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(composer.closest("[inert]")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBe(review);
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "提交这 1 项" })).toBeNull();
    fireEvent.compositionEnd(input);
    await user.click(screen.getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(previewCommit).toHaveBeenNthCalledWith(2, ["modified.txt"], "Draft 中文"));
    expect(within(screen.getByRole("dialog")).queryByText(/内容已修改/u)).toBeNull();
    expect(previewCommit).toHaveBeenCalledTimes(2);
  });

  it("shows a checking state while the preview runs and lets the user cancel it", async () => {
    const user = userEvent.setup();
    let releasePreview!: (value: CommitPreview) => void;
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockImplementation((paths, message) => new Promise((resolve) => {
        releasePreview = () => resolve({
          previewId: "commit-preview",
          expiresAt: "2026-09-01T01:00:00.000Z",
          message,
          paths: [...paths],
          snapshotHash: snapshot.hash,
          plan: commitPlan([...paths]),
        });
      }));
    const { composer } = renderChangesView({ previewCommit });

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Guard");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));

    // The button immediately reports the check and blocks repeats; no fake
    // percentage, and cancelling withdraws the request.
    await screen.findByText("正在检查待提交文件…");
    const pending = screen.getByRole("button", { name: "重新检查" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    await user.click(screen.getByRole("button", { name: "取消" }));

    releasePreview();
    await waitFor(() => expect(screen.getByRole("button", { name: "检查提交内容（1）" })).toBeTruthy());
    // A late response after the cancel never opens a confirmation.
    expect(screen.queryByRole("dialog", { name: "确认 SVN 提交" })).toBeNull();
    expect(previewCommit).toHaveBeenCalledTimes(1);
  });

  it("traps review focus and restores the draft trigger on Escape without writing", async () => {
    const user = userEvent.setup();
    const { executeCommit, composer } = renderChangesView();
    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Keep this message");
    const trigger = screen.getByRole("button", { name: "检查提交内容（1）" });
    await user.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    const confirm = within(dialog).getByRole("button", { name: "提交这 1 项" });
    const input = within(dialog).getByRole("textbox", { name: "提交说明" });
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" })));
    confirm.focus();
    await user.tab();
    expect(document.activeElement).toBe(input);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(confirm);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(composer.closest("[inert]")).toBeNull();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep this message");
    expect(executeCommit).not.toHaveBeenCalled();
  });

  it("shows the hidden-inclusion badge when filters hide staged paths", async () => {
    const user = userEvent.setup();
    const { composer } = renderChangesView();

    await stageRows(user, ["new.txt"]);
    await user.type(screen.getByPlaceholderText("筛选文件或状态"), "modified");

    // new.txt stays staged although the filter hides it; the badge says so.
    const badge = await within(composer).findByText(/已纳入 1 项/);
    expect(badge.textContent).toContain("1 项被筛选隐藏");
  });

  it("keeps the staged area display and its actions on the same visible set", async () => {
    const user = userEvent.setup();
    const { onOperation } = renderChangesView();

    // Stage one path, then hide it behind the text filter.
    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByPlaceholderText("筛选文件或状态"), "Src");

    // The search still applies inside the staged area: the row is hidden
    // instead of being rendered without matching actions, and the composer
    // badge keeps reporting the hidden inclusion.
    expect(within(stagedArea()).queryByRole("checkbox", { name: "选择 modified.txt" })).toBeNull();
    const composer = document.querySelector(".commit-composer")!;
    const badge = await within(composer as HTMLElement).findByText(/已纳入 1 项/);
    expect(badge.textContent).toContain("1 项被筛选隐藏");

    // Clearing the search brings the staged row back, visible and actionable.
    await user.clear(screen.getByPlaceholderText("筛选文件或状态"));
    await user.click(within(stagedArea()).getByRole("button", { name: "modified.txt" }));
    await user.click(within(stagedArea()).getByRole("button", { name: "SVN 操作" }));
    await user.click(await screen.findByRole("menuitem", { name: /还原所选变更/u }));
    expect(onOperation).toHaveBeenCalledWith("revert", ["modified.txt"]);
  });

  it("disables single-target SVN Switch for empty or multi selections instead of widening the scope", async () => {
    const user = userEvent.setup();
    const { onOperation } = renderChangesView();

    // No selection: the single-target action is disabled with an explanation.
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    let switchItem = screen.getByRole("menuitem", { name: /切换 SVN 位置/u }) as HTMLButtonElement;
    expect(switchItem.disabled).toBe(true);
    expect(switchItem.title).toContain("一次只能切换一个");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());

    // Multi selection: still disabled, never widened to the whole working copy.
    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.keyboard("{Control>}");
    await user.click(within(restArea()).getByRole("button", { name: "b.txt" }));
    await user.keyboard("{/Control}");
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    switchItem = screen.getByRole("menuitem", { name: /切换 SVN 位置/u }) as HTMLButtonElement;
    expect(switchItem.disabled).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());

    // Exactly one versioned row: enabled, and passes exactly that path.
    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    switchItem = screen.getByRole("menuitem", { name: /切换 SVN 位置/u }) as HTMLButtonElement;
    expect(switchItem.disabled).toBe(false);
    await user.click(switchItem);
    expect(onOperation).toHaveBeenCalledWith("switch", ["modified.txt"]);
  });

  it("toggles only the visible descendants from a tree directory checkbox and keeps hidden selections", async () => {
    const user = userEvent.setup();
    renderChangesView();

    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 Src" }));
    expect((within(restArea()).getByRole("checkbox", { name: "选择 a.txt" }) as HTMLInputElement).checked).toBe(true);
    expect((within(restArea()).getByRole("checkbox", { name: "选择 b.txt" }) as HTMLInputElement).checked).toBe(true);

    // Hide b.txt, then uncheck the directory: only visible members drop out.
    await user.type(screen.getByPlaceholderText("筛选文件或状态"), "a.txt");
    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 Src" }));
    expect((within(restArea()).getByRole("checkbox", { name: "选择 a.txt" }) as HTMLInputElement).checked).toBe(false);

    await user.clear(screen.getByPlaceholderText("筛选文件或状态"));
    expect((within(restArea()).getByRole("checkbox", { name: "选择 b.txt" }) as HTMLInputElement).checked).toBe(true);
  });

  it("toggles only the directory itself from a flat-mode directory checkbox", async () => {
    const user = userEvent.setup();
    renderChangesView();

    await user.click(within(restArea()).getByRole("button", { name: "平铺视图" }));
    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 Src" }));

    expect((within(restArea()).getByRole("checkbox", { name: "选择 Src" }) as HTMLInputElement).checked).toBe(true);
    expect((within(restArea()).getByRole("checkbox", { name: "选择 Src/a.txt" }) as HTMLInputElement).checked).toBe(false);
  });

  it("stages every change under a row-selected directory regardless of filters", async () => {
    const user = userEvent.setup();
    renderChangesView();

    // Row-select the directory, hide b.txt, then use the explicit command.
    await user.click(within(restArea()).getByRole("button", { name: "Src" }));
    await user.type(screen.getByPlaceholderText("筛选文件或状态"), "a.txt");
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    await user.click(screen.getByRole("menuitem", { name: "加入目录全部变更" }));

    await user.clear(screen.getByPlaceholderText("筛选文件或状态"));
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src" })).toBeTruthy();
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/b.txt" })).toBeTruthy();
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/a.txt" })).toBeTruthy();
  });

  it("starts only one commit execution when the confirm button is clicked repeatedly", async () => {
    const user = userEvent.setup();
    let releaseExecute!: (value: OperationJobSnapshot) => void;
    const executeCommit = vi.fn<(previewId: string) => Promise<OperationJobSnapshot>>()
      .mockImplementation(() => new Promise((resolve) => { releaseExecute = resolve; }));
    const { onJobStarted, composer, previewCommit: previewCommitMock } = renderChangesView({ executeCommit });

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Guard");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    await waitFor(() => expect(previewCommitMock).toHaveBeenCalledTimes(1));
    const inline = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    const confirmButton = within(inline).getByRole("button", { name: "提交这 1 项" });
    await user.click(confirmButton);
    await waitFor(() => expect(
      (within(inline).getByRole("button", { name: /正在提交|提交这 1 项/u }) as HTMLButtonElement).disabled,
    ).toBe(true));
    await user.click(confirmButton);

    expect(executeCommit).toHaveBeenCalledTimes(1);
    releaseExecute({
      id: "job-1",
      kind: "commit",
      state: "queued",
      createdAt: "2026-09-01T00:00:00.000Z",
      cancellable: true,
      progress: { phase: "queued", message: "Waiting to start.", processedItems: 0 },
      recentEvents: [],
      resultMayBePartial: false,
      remoteOutcomeNeedsVerification: false,
    });
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
  });

  it("keeps revert available for a mixed selection and explains the unrevertable paths", async () => {
    const user = userEvent.setup();
    renderChangesView();

    // The area batch selection (not the commit set) feeds the SVN action menu.
    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.keyboard("{Control>}");
    await user.click(within(restArea()).getByRole("button", { name: "new.txt" }));
    await user.keyboard("{/Control}");

    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    const revertItem = screen.getByRole("menuitem", { name: /还原所选变更/u }) as HTMLButtonElement;
    // a partially revertable selection stays available. The task
    // dialog names the excluded paths, so the blocked ones are explained by the
    // confirmation surface instead of disabling the whole action.
    expect(revertItem.disabled).toBe(false);
    expect(revertItem.title).toContain("new.txt");
  });

  it("keeps revert available for a homogeneous versioned row selection", async () => {
    const user = userEvent.setup();
    renderChangesView();

    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    const revertItem = screen.getByRole("menuitem", { name: /还原所选变更/u }) as HTMLButtonElement;
    expect(revertItem.disabled).toBe(false);
    expect(revertItem.title).toBe("");
  });

  it("reports a plan-blocked commit preview with the localized blocker message", async () => {
    const user = userEvent.setup();
    const previewCommit = vi.fn<(paths: string[], message: string) => Promise<CommitPreview>>()
      .mockRejectedValue(new ApiError(
        "Commit selection is incomplete:\n- \"del/f1.txt\" is inside the deleted directory \"del\", which is not part of this commit; select \"del\" itself (its deletion commits recursively).",
        422,
        "OPERATION_PLAN_BLOCKED",
        { blocker: "deleted-ancestor-not-selected", path: "del/f1.txt", relatedPath: "del" },
      ));
    const { onNotice, composer } = renderChangesView({ previewCommit });

    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Blocked selection");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));

    // The planner rejection surfaces as a localized blocker message, not the
    // raw English fallback, and no confirmation opens for a blocked preview.
    const failure = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(failure.textContent).toContain("del/f1.txt");
    expect(failure.textContent).toContain("已删除目录");
    expect(failure.querySelector("p")?.textContent).not.toContain("Commit selection is incomplete");
    expect(failure.querySelector("details")?.textContent).toContain("Commit selection is incomplete");
    expect(onNotice).not.toHaveBeenCalled();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "提交（1）" })).toBeNull();

  });

  it("lists required added parents as dependencies instead of staged rows", async () => {
    const user = userEvent.setup();
    renderChangesView({ previewCommit: async (paths, message) => ({ previewId: "parent-plan", expiresAt: "2026-09-01T01:00:00.000Z", message, paths: ["Src", ...paths], snapshotHash: snapshot.hash, plan: commitPlan(paths, ["Src"]) }) });

    // Staging only the file must not stage its added ancestors; the composer
    // lists them as required dependencies instead.
    await stageRows(user, ["a.txt"]);
    // Src appears in the staged area only as a structural container: its name
    // is not an actionable row button.
    expect(within(stagedArea()).queryByRole("button", { name: "Src" })).toBeNull();
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 Src/a.txt" })).toBeTruthy();

    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Include required parent");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    const dependencies = await screen.findByText(/父目录/u);
    const region = dependencies.closest(".commit-review");
    expect(region?.textContent).toContain("Src");
  });
});

const NO_TARGETS = { versioned: [], lockable: [], conflicted: [], unversioned: [] };

type ActionTargetsReporter = ReturnType<typeof vi.fn>;
type ActionTargets = { versioned: string[]; lockable: string[]; conflicted: string[]; unversioned: string[] };

function reportedTargets(onActionTargetsChange: ActionTargetsReporter): ActionTargets {
  const calls = onActionTargetsChange.mock.calls as unknown as Array<[ActionTargets]>;
  if (!calls.length) throw new Error("ChangesView reported no action targets.");
  return calls[calls.length - 1]![0];
}

describe("ChangesView application-menu action targets", () => {
  it("reports the same object the area toolbar acts on", async () => {
    const user = userEvent.setup();
    const { onOperation, onActionTargetsChange } = renderChangesView();

    // No batch selection: the application menu has nothing to inherit.
    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual(NO_TARGETS));

    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual({
      versioned: ["modified.txt"],
      lockable: ["modified.txt"],
      conflicted: [],
      unversioned: [],
    }));

    // The area toolbar hands over exactly that path set.
    await user.click(within(restArea()).getByRole("button", { name: "SVN 操作" }));
    await user.click(await screen.findByRole("menuitem", { name: /重命名所选路径/u }));
    expect(onOperation).toHaveBeenCalledWith("rename", ["modified.txt"]);
  });

  it("follows the area the rows were last selected in", async () => {
    const user = userEvent.setup();
    const { onActionTargetsChange } = renderChangesView();

    // Rows moved to the commit area land selected there, so that area owns the
    // reported targets until the user selects somewhere else.
    await stageRows(user, ["modified.txt"]);
    await waitFor(() => expect(reportedTargets(onActionTargetsChange).versioned).toEqual(["modified.txt"]));

    await user.click(within(restArea()).getByRole("button", { name: "Src" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange).versioned).toEqual(["Src"]));

    await user.click(within(stagedArea()).getByRole("button", { name: "modified.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange).versioned).toEqual(["modified.txt"]));
  });

  it("keeps versioned, lockable, and unversioned targets distinct", async () => {
    const user = userEvent.setup();
    const { onActionTargetsChange } = renderChangesView();

    // An unversioned row is never a versioned menu target, but it stays
    // reported for Ignore.
    await user.click(within(restArea()).getByRole("button", { name: "new.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual({
      versioned: [],
      lockable: [],
      conflicted: [],
      unversioned: ["new.txt"],
    }));

    // Src/a.txt is added, so it is a versioned target without being lockable.
    await user.click(within(restArea()).getByRole("button", { name: "a.txt" }));
    await user.keyboard("{Control>}");
    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await user.keyboard("{/Control}");

    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual({
      versioned: ["Src/a.txt", "modified.txt"],
      lockable: ["modified.txt"],
      conflicted: [],
      unversioned: [],
    }));
  });

  it("reports conflicted rows for Resolve without making them lockable", async () => {
    const user = userEvent.setup();
    const conflict = status("Src/conflict.txt", "conflicted", true);
    const { onActionTargetsChange } = renderChangesView({
      customSnapshot: { ...snapshot, items: [conflict], tree: [fileNode(conflict)] },
    });

    await user.click(within(restArea()).getByRole("button", { name: "conflict.txt" }));

    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual({
      versioned: ["Src/conflict.txt"],
      lockable: [],
      conflicted: ["Src/conflict.txt"],
      unversioned: [],
    }));
  });

  it("clears the reported targets when the selection empties or the view unmounts", async () => {
    const user = userEvent.setup();
    const { onActionTargetsChange, view } = renderChangesView();

    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 modified.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange).versioned).toEqual(["modified.txt"]));

    await user.click(within(restArea()).getByRole("checkbox", { name: "选择 modified.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange)).toEqual(NO_TARGETS));

    await user.click(within(restArea()).getByRole("button", { name: "modified.txt" }));
    await waitFor(() => expect(reportedTargets(onActionTargetsChange).versioned).toEqual(["modified.txt"]));

    // Leaving the view drops the snapshot instead of leaking it to the shell.
    view.unmount();
    expect(reportedTargets(onActionTargetsChange)).toEqual(NO_TARGETS);
  });
});


describe("commit task error recovery", () => {
  it("retains an ordinary failed commit request in review for explicit re-check", async () => {
    const user = userEvent.setup();
    const executeCommit = vi.fn().mockRejectedValue(new ApiError("Repository offline", 503));
    const state = renderChangesView({ executeCommit });
    await stageRows(user, ["modified.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Keep intent");
    await user.click(screen.getByRole("button", { name: "检查提交内容（1）" }));
    const dialog = await screen.findByRole("dialog", { name: "确认 SVN 提交" });
    await user.click(within(dialog).getByRole("button", { name: "提交这 1 项" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Repository offline");
    expect(state.onNotice).not.toHaveBeenCalled();
    expect(state.onRefresh).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep intent");
    await user.click(within(dialog).getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(state.previewCommit).toHaveBeenCalledTimes(2));
    expect(executeCommit).toHaveBeenCalledTimes(1);
  });
  it.each(["commit", "add", "add-commit"])("cancels a first %s preview failure without losing the draft or writing", async (kind) => {
    const user = userEvent.setup();
    const rejected = vi.fn().mockRejectedValue(new Error("Temporary preview failure"));
    const state = renderChangesView(kind === "commit" ? { previewCommit: rejected } : { previewAdd: rejected });
    await stageRows(user, kind === "commit" ? ["modified.txt"] : ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Keep my draft");
    await user.click(screen.getByRole("button", { name: kind === "commit" ? "检查提交内容（1）" : kind === "add" ? "加入 SVN（1）" : "添加并提交 2 项" }));
    await screen.findByRole("alert");
    expect(state.composer.closest("[inert]")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: kind === "commit" ? "确认 SVN 提交" : kind === "add" ? "确认加入 SVN" : "确认加入并提交" }).parentElement?.parentElement).toBe(document.body);
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(state.composer.closest("[inert]")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep my draft");
    expect(within(stagedArea()).getByRole("checkbox", { name: "选择 modified.txt" })).toBeTruthy();
    if (kind !== "commit") expect(within(stagedArea()).getByRole("checkbox", { name: "选择 new.txt" })).toBeTruthy();
    expect(state.executeCommit).not.toHaveBeenCalled();
    expect(state.executeAdd).not.toHaveBeenCalled();
    expect(state.onRefresh).not.toHaveBeenCalled();
    expect(state.onNotice).not.toHaveBeenCalled();
  });

  it.each([false, true])("retries an Add failure with the original chained=%s intent", async (chained) => {
    const user = userEvent.setup();
    const previewAdd = vi.fn().mockRejectedValueOnce(new Error("Temporary Add failure")).mockResolvedValue({
      previewId: "retry-add", paths: ["new.txt"], snapshotHash: snapshot.hash, expiresAt: "2026-09-01T01:00:00Z",
    });
    const state = renderChangesView({ previewAdd });
    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Preserved intent");
    await user.click(screen.getByRole("button", { name: chained ? "添加并提交 2 项" : "加入 SVN（1）" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(previewAdd).toHaveBeenCalledTimes(2));
    expect(previewAdd).toHaveBeenNthCalledWith(2, ["new.txt"]);
    expect(state.previewCommit).not.toHaveBeenCalled();
    if (chained) {
      await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "添加并提交 2 项" }));
      await waitFor(() => expect(state.previewCommit).toHaveBeenCalledWith(["modified.txt", "new.txt"], "Preserved intent"));
      await waitFor(() => expect(state.executeCommit).toHaveBeenCalledTimes(1));
    } else {
      const dialog = await screen.findByRole("dialog", { name: "确认加入 SVN" });
      await user.click(within(dialog).getByRole("button", { name: "加入 SVN" }));
      await waitFor(() => expect(state.executeAdd).toHaveBeenCalledWith("retry-add"));
      expect(state.previewCommit).not.toHaveBeenCalled();
      expect(state.executeCommit).not.toHaveBeenCalled();
    }
  });

  it("ignores a cancelled Add preview arriving after a newer task has its own lease", async () => {
    const user = userEvent.setup();
    const late = createDeferred<AddPreview>();
    const previewAdd = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue({ previewId: "new-preview", paths: ["new.txt"], snapshotHash: snapshot.hash, expiresAt: "2026-09-01T01:00:00Z" });
    const state = renderChangesView({ previewAdd });
    await stageRows(user, ["new.txt"]);
    await user.click(screen.getByRole("button", { name: "加入 SVN（1）" }));
    await user.click(screen.getByRole("button", { name: "取消" }));
    await user.click(screen.getByRole("button", { name: "加入 SVN（1）" }));
    await screen.findByRole("dialog", { name: "确认加入 SVN" });
    const releaseCount = state.onReleaseWriteIntent.mock.calls.length;
    await act(async () => { late.resolve({ previewId: "old-preview", paths: ["unrelated.txt"], snapshotHash: snapshot.hash, expiresAt: "2026-09-01T01:00:00Z" }); });
    expect(screen.queryByText("unrelated.txt")).toBeNull();
    expect(state.onReleaseWriteIntent).toHaveBeenCalledTimes(releaseCount);
    expect(state.executeAdd).not.toHaveBeenCalled();
  });

  it("cancels a failed commit precheck after a completed Add by refreshing, never adding twice", async () => {
    const user = userEvent.setup();
    const previewCommit = vi.fn().mockRejectedValue(new Error("Commit precheck offline"));
    const state = renderChangesView({ previewCommit });
    await stageRows(user, ["modified.txt", "new.txt"]);
    await user.type(screen.getByRole("textbox", { name: "提交说明" }), "Keep added paths");
    await user.click(screen.getByRole("button", { name: "添加并提交 2 项" }));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "添加并提交 2 项" }));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "重新检查" }));
    await waitFor(() => expect(previewCommit).toHaveBeenCalledTimes(2));
    expect(state.previewAdd).toHaveBeenCalledTimes(1);
    expect(state.executeAdd).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(state.onRefresh).toHaveBeenCalledTimes(1));
    expect(state.executeCommit).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox", { name: "提交说明" }) as HTMLTextAreaElement).value).toBe("Keep added paths");
  });

  it("starts an unversioned directory collapsed and opens it level by level", async () => {
    const user = userEvent.setup();
    const assets = status("Assets", "unversioned", false, true);
    const pack = status("Assets/Pack", "unversioned", false, true);
    const asset = status("Assets/Pack/Rock.uasset", "unversioned", false);
    renderChangesView({
      customSnapshot: {
        ...snapshot,
        hash: "large-unversioned",
        items: [modified, assets, pack, asset],
        tree: [fileNode(modified), {
          ...fileNode(assets),
          descendantChangeCount: 3,
          children: [{ ...fileNode(pack), descendantChangeCount: 2, children: [fileNode(asset)] }],
        }],
      },
    });
    expect(within(restArea()).getByRole("button", { name: "Assets" })).toBeTruthy();
    expect(within(restArea()).queryByRole("button", { name: "Pack" })).toBeNull();
    expect(screen.queryByText(/尚未纳入检查/u)).toBeNull();
    await user.click(within(restArea()).getByRole("button", { name: "展开 Assets" }));
    expect(within(restArea()).getByRole("button", { name: "Pack" })).toBeTruthy();
    expect(within(restArea()).queryByRole("button", { name: "Rock.uasset" })).toBeNull();
    await user.click(within(restArea()).getByRole("button", { name: "展开 Pack" }));
    expect(within(restArea()).getByRole("button", { name: "Rock.uasset" })).toBeTruthy();
  });

  it("notes a directory past the item ceiling on its row without a warning banner", () => {
    const assets = status("Assets", "unversioned", false, true);
    renderChangesView({
      customSnapshot: {
        ...snapshot,
        hash: "oversized",
        items: [modified, assets],
        tree: [fileNode(modified), fileNode(assets)],
        unversionedExpansionIssues: [{ path: "Assets", reason: "limit" }],
      },
    });
    expect(screen.queryByText(/尚未纳入检查/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    const note = within(restArea()).getByText("未列出");
    expect(note.closest(".tree-row")?.querySelector(".tree-row__count")).toBeNull();
  });

  it("stops following a folder from its context menu and follows it again from the header", async () => {
    const user = userEvent.setup();
    const state = renderChangesView();
    await waitFor(() => expect(state.api.changeFocus).toHaveBeenCalled());
    const row = within(restArea()).getByRole("button", { name: "Src" }).closest(".tree-row")!;
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    await user.click(await screen.findByRole("menuitem", { name: "不关注此目录" }));
    expect(state.api.setChangeFocus).toHaveBeenCalledWith({ unfollow: "Src" });
    await waitFor(() => expect(state.onRefresh).toHaveBeenCalledTimes(1));
    await user.click(within(restArea()).getByRole("button", { name: "不关注 1 个目录" }));
    await user.click(await screen.findByRole("menuitem", { name: "恢复关注 Src" }));
    expect(state.api.setChangeFocus).toHaveBeenLastCalledWith({ follow: "Src" });
    await waitFor(() => expect(state.onRefresh).toHaveBeenCalledTimes(2));
    expect(within(restArea()).queryByRole("button", { name: /不关注/u })).toBeNull();
  });

  it("keeps the retry warning for an unreadable unversioned directory", () => {
    const locked = status("Locked", "unversioned", false, true);
    const state = renderChangesView({
      customSnapshot: {
        ...snapshot,
        hash: "unreadable",
        items: [modified, locked],
        tree: [fileNode(modified), fileNode(locked)],
        unversionedExpansionIssues: [{ path: "Locked", reason: "read-failed" }],
      },
    });
    expect(screen.getByText("1 个目录未展开，其中内容尚未纳入检查")).toBeTruthy();
    expect(screen.queryByTestId("changes-oversized-directories")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(state.onRefresh).toHaveBeenCalled();
  });
});
