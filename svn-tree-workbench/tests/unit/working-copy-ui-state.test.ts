import { describe, expect, it } from "vitest";
import {
  clearWorkingCopyUiState,
  DEFAULT_GLOBAL_LAYOUT_STATE,
  markWorkingCopyCommitStarted,
  readGlobalLayoutState,
  readWorkingCopyUiState,
  settleWorkingCopyCommit,
  updateGlobalLayoutState,
  updateWorkingCopyCommitDraft,
  updateWorkingCopyUiState,
  workingCopyUiStateStorageKey,
  type StorageLike,
  type WorkingCopyUiStateContext,
} from "../../ui/src/lib/working-copy-ui-state.js";

class MemoryStorage implements StorageLike {
  readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const copyA: WorkingCopyUiStateContext = {
  scopeId: "copy-a",
  repositoryUuid: "repo-a",
};
const copyB: WorkingCopyUiStateContext = {
  scopeId: "copy-b",
  repositoryUuid: "repo-b",
};

describe("working-copy UI state", () => {
  it("isolates safe continuation state by stable working-copy identity", () => {
    const storage = new MemoryStorage();
    updateWorkingCopyUiState(storage, copyA, {
      shell: {
        view: "tools",
        repositoryToolsTab: "properties",
        changeFilters: ["modified", "locked"],
        changeKindFilters: ["files"],
        includeExternals: false,
      },
      changes: {
        includedForCommit: ["one.txt", "two.txt"],
        expandedPaths: ["folder"],
        commitMessage: "Keep this draft",
        diffPath: "two.txt",
      },
    });

    expect(readWorkingCopyUiState(storage, copyA)).toMatchObject({
      version: 2,
      repositoryUuid: "repo-a",
      shell: {
        view: "tools",
        repositoryToolsTab: "properties",
        changeFilters: ["modified", "locked"],
        changeKindFilters: ["files"],
        includeExternals: false,
      },
      changes: {
        includedForCommit: ["one.txt", "two.txt"],
        expandedPaths: ["folder"],
        commitMessage: "Keep this draft",
        diffPath: "two.txt",
      },
    });
    expect(readWorkingCopyUiState(storage, copyB)).toBeUndefined();
  });

  it("rejects stale repository identities and malformed payloads", () => {
    const storage = new MemoryStorage();
    updateWorkingCopyUiState(storage, copyA, {
      changes: { commitMessage: "belongs to repo-a" },
    });

    expect(readWorkingCopyUiState(storage, {
      scopeId: copyA.scopeId,
      repositoryUuid: "different-repository",
    })).toBeUndefined();

    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), "{broken");
    expect(readWorkingCopyUiState(storage, copyA)).toBeUndefined();

    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), JSON.stringify({
      version: 99,
      repositoryUuid: copyA.repositoryUuid,
    }));
    expect(readWorkingCopyUiState(storage, copyA)).toBeUndefined();
  });

  it("migrates a version 1 payload into the version 2 commit-inclusion schema", () => {
    const storage = new MemoryStorage();
    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), JSON.stringify({
      version: 1,
      repositoryUuid: copyA.repositoryUuid,
      shell: { view: "changes" },
      changes: {
        treeStateInitialized: true,
        selectedPaths: ["kept.txt", "dir/also-kept.txt"],
        expandedPaths: ["dir"],
        selectedExpandedPaths: ["dropped-panel-expansion"],
        commitMessage: "Draft survives migration",
        diffPath: "kept.txt",
        commitDraftRevision: 7,
        pendingCommit: { jobId: "job-1", draftRevision: 7 },
      },
    }));

    const migrated = readWorkingCopyUiState(storage, copyA);
    expect(migrated).toMatchObject({
      version: 2,
      changes: {
        treeStateInitialized: true,
        includedForCommit: ["kept.txt", "dir/also-kept.txt"],
        expandedPaths: ["dir"],
        commitMessage: "Draft survives migration",
        diffPath: "kept.txt",
        commitDraftRevision: 7,
        pendingCommit: { jobId: "job-1", draftRevision: 7 },
      },
    });
    expect(migrated?.changes).not.toHaveProperty("selectedPaths");
    expect(migrated?.changes).not.toHaveProperty("selectedExpandedPaths");

    // The next write re-persists as v2: legacy keys never reappear.
    updateWorkingCopyUiState(storage, copyA, { changes: { commitMessage: "touched" } });
    const serialized = storage.getItem(workingCopyUiStateStorageKey(copyA.scopeId)) ?? "";
    expect(serialized).toContain('"version":2');
    expect(serialized).not.toMatch(/selectedPaths|selectedExpandedPaths/u);
    expect(serialized).toContain("kept.txt");
  });

  it("never migrates credentials, tokens, or preview identifiers from a v1 payload", () => {
    const storage = new MemoryStorage();
    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), JSON.stringify({
      version: 1,
      repositoryUuid: copyA.repositoryUuid,
      token: "v1-token",
      password: "v1-password",
      previewId: "v1-preview",
      changes: {
        selectedPaths: ["kept.txt"],
        commitMessage: "draft",
        previewId: "v1-changes-preview",
        authToken: "v1-auth",
        pendingCommit: { jobId: "job-1", draftRevision: 3, previewId: "nested-preview" },
      },
    }));

    const migrated = readWorkingCopyUiState(storage, copyA);
    // The draft migrates, but no authorization artifact does: pendingCommit
    // keeps only the job/draft pair, and a stored preview never restores a
    // write authorization.
    expect(migrated?.changes.includedForCommit).toEqual(["kept.txt"]);
    expect(migrated?.changes.pendingCommit).toEqual({ jobId: "job-1", draftRevision: 3 });
    expect(migrated).not.toHaveProperty("token");
    expect(migrated).not.toHaveProperty("password");
    expect(migrated).not.toHaveProperty("previewId");

    updateWorkingCopyUiState(storage, copyA, { changes: { commitMessage: "touched" } });
    const serialized = storage.getItem(workingCopyUiStateStorageKey(copyA.scopeId)) ?? "";
    expect(serialized).not.toMatch(/token|password|previewId|authToken/iu);
  });

  it("normalizes enums, paths, bounds, and unknown sensitive fields", () => {
    const storage = new MemoryStorage();
    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), JSON.stringify({
      version: 2,
      repositoryUuid: copyA.repositoryUuid,
      token: "must-not-survive",
      password: "must-not-survive",
      previewId: "must-not-survive",
      shell: {
        view: "invalid",
        repositoryToolsTab: "invalid",
        changeFilters: ["modified", "modified", "invalid"],
        changeKindFilters: ["files", "invalid"],
        includeExternals: "yes",
      },
      changes: {
        includedForCommit: ["", " one.txt ", "one.txt", 12],
        expandedPaths: "invalid",
        commitMessage: 12,
        diffPath: 42,
        checked: ["dangerous-old-target"],
        search: "hidden-list",
      },
      job: { state: "running" },
    }));

    const restored = readWorkingCopyUiState(storage, copyA);
    expect(restored).toMatchObject({
      shell: {
        view: "changes",
        repositoryToolsTab: "branch-tag",
        changeFilters: ["modified"],
        changeKindFilters: ["files"],
        includeExternals: true,
      },
      changes: {
        includedForCommit: [" one.txt ", "one.txt"],
        expandedPaths: [],
        commitMessage: "",
        diffPath: "",
      },
    });

    updateWorkingCopyUiState(storage, copyA, { shell: { view: "incoming" } });
    const serialized = storage.getItem(workingCopyUiStateStorageKey(copyA.scopeId)) ?? "";
    expect(serialized).not.toMatch(/token|password|previewId|checked|search|job/u);
  });

  it("upgrades the former default summary selection to the complete status set", () => {
    const storage = new MemoryStorage();
    storage.setItem(workingCopyUiStateStorageKey(copyA.scopeId), JSON.stringify({
      version: 2,
      repositoryUuid: copyA.repositoryUuid,
      shell: {
        changeFilters: ["modified", "added", "deleted", "conflicted", "locked"],
        changeKindFilters: ["files", "directories"],
      },
      changes: {},
    }));

    expect(readWorkingCopyUiState(storage, copyA)?.shell.changeFilters).toEqual([
      "modified",
      "added",
      "deleted",
      "unversioned",
      "conflicted",
      "locked",
      "blocked",
    ]);
  });

  it("patches one section without replacing its sibling and can forget state", () => {
    const storage = new MemoryStorage();
    updateWorkingCopyUiState(storage, copyA, {
      shell: { view: "incoming" },
      changes: { commitMessage: "draft" },
    });
    updateWorkingCopyUiState(storage, copyA, {
      shell: { includeExternals: false },
    });

    expect(readWorkingCopyUiState(storage, copyA)).toMatchObject({
      shell: { view: "incoming", includeExternals: false },
      changes: { commitMessage: "draft" },
    });

    clearWorkingCopyUiState(storage, copyA.scopeId);
    expect(readWorkingCopyUiState(storage, copyA)).toBeUndefined();
  });

  it("preserves a newer commit draft when an older commit finishes", () => {
    const storage = new MemoryStorage();
    const first = updateWorkingCopyCommitDraft(storage, copyA, {
      includedForCommit: ["first.txt"],
      commitMessage: "First commit",
    });
    expect(markWorkingCopyCommitStarted(
      storage,
      copyA,
      "11111111-1111-4111-8111-111111111111",
      first.changes.commitDraftRevision,
    )).toBe(true);

    updateWorkingCopyCommitDraft(storage, copyA, {
      includedForCommit: ["second.txt"],
      commitMessage: "Second commit",
    });
    expect(settleWorkingCopyCommit(
      storage,
      copyA,
      "11111111-1111-4111-8111-111111111111",
      true,
    )).toBe(false);
    expect(readWorkingCopyUiState(storage, copyA)?.changes).toMatchObject({
      includedForCommit: ["second.txt"],
      commitMessage: "Second commit",
      pendingCommit: null,
    });
  });

  it("clears only an unchanged successful commit draft and retains failed drafts", () => {
    const storage = new MemoryStorage();
    const successful = updateWorkingCopyCommitDraft(storage, copyA, {
      includedForCommit: ["done.txt"],
      commitMessage: "Done",
    });
    expect(markWorkingCopyCommitStarted(
      storage,
      copyA,
      "22222222-2222-4222-8222-222222222222",
      successful.changes.commitDraftRevision,
    )).toBe(true);
    expect(settleWorkingCopyCommit(
      storage,
      copyA,
      "22222222-2222-4222-8222-222222222222",
      true,
    )).toBe(true);
    expect(readWorkingCopyUiState(storage, copyA)?.changes).toMatchObject({
      includedForCommit: [],
      commitMessage: "",
      pendingCommit: null,
    });

    const failed = updateWorkingCopyCommitDraft(storage, copyA, {
      includedForCommit: ["retry.txt"],
      commitMessage: "Retry",
    });
    expect(markWorkingCopyCommitStarted(
      storage,
      copyA,
      "33333333-3333-4333-8333-333333333333",
      failed.changes.commitDraftRevision,
    )).toBe(true);
    expect(settleWorkingCopyCommit(
      storage,
      copyA,
      "33333333-3333-4333-8333-333333333333",
      false,
    )).toBe(false);
    expect(readWorkingCopyUiState(storage, copyA)?.changes).toMatchObject({
      includedForCommit: ["retry.txt"],
      commitMessage: "Retry",
      pendingCommit: null,
    });
  });

  it("keeps global layout separate and clamps invalid dimensions", () => {
    const storage = new MemoryStorage();
    expect(readGlobalLayoutState(storage)).toEqual({
      version: 2,
      changeViewMode: "tree",
      stagedViewMode: "flat",
      commitComposerHeight: 196,
      changesSplitRatio: 0.5,
      conflictJoinOrder: "mine-first",
      conflictPathsWidth: 300,
    });

    updateGlobalLayoutState(storage, {
      changeViewMode: "flat",
      stagedViewMode: "flat",
      commitComposerHeight: 12,
    });
    expect(readGlobalLayoutState(storage)).toEqual({
      version: 2,
      changeViewMode: "flat",
      stagedViewMode: "flat",
      // Below the line-based floor the stored preference migrates to the new
      // default instead of clamping to the old barely usable minimum.
      commitComposerHeight: 196,
      changesSplitRatio: 0.5,
      conflictJoinOrder: "mine-first",
      conflictPathsWidth: 300,
    });

    updateGlobalLayoutState(storage, { stagedViewMode: "tree" });
    expect(readGlobalLayoutState(storage)).toMatchObject({ changeViewMode: "flat", stagedViewMode: "tree" });
    updateGlobalLayoutState(storage, { commitComposerHeight: 500 });
    expect(readGlobalLayoutState(storage).commitComposerHeight).toBe(360);

    updateGlobalLayoutState(storage, { changesSplitRatio: 2 });
    expect(readGlobalLayoutState(storage).changesSplitRatio).toBe(0.85);
    updateGlobalLayoutState(storage, { changesSplitRatio: 0.01 });
    expect(readGlobalLayoutState(storage).changesSplitRatio).toBe(0.15);

    updateGlobalLayoutState(storage, { conflictPathsWidth: 5000 });
    expect(readGlobalLayoutState(storage).conflictPathsWidth).toBe(900);
    updateGlobalLayoutState(storage, { conflictPathsWidth: 20 });
    expect(readGlobalLayoutState(storage).conflictPathsWidth).toBe(180);
  });

  it("reads a version 1 global layout tolerantly and re-persists without retired keys", () => {
    const storage = new MemoryStorage();
    updateGlobalLayoutState(storage, { changeViewMode: "flat" });
    // Simulate a v1 payload left by an older build at the same storage key.
    const layoutKey = [...storage.values.keys()][0]!;
    storage.setItem(layoutKey, JSON.stringify({
      version: 1,
      changeViewMode: "flat",
      selectedChangeViewMode: "tree",
      changeSplitRatio: 63,
      commitComposerHeight: 200,
    }));

    expect(readGlobalLayoutState(storage)).toEqual({
      version: 2,
      changeViewMode: "flat",
      stagedViewMode: "flat",
      commitComposerHeight: 200,
      changesSplitRatio: 0.5,
      conflictJoinOrder: "mine-first",
      conflictPathsWidth: 300,
    });

    updateGlobalLayoutState(storage, { commitComposerHeight: 220 });
    const serialized = storage.getItem(layoutKey) ?? "";
    expect(serialized).toContain('"version":2');
    expect(serialized).not.toMatch(/selectedChangeViewMode|changeSplitRatio/u);
  });

  it("falls back to layout defaults on malformed or retired-only payloads", () => {
    const storage = new MemoryStorage();
    updateGlobalLayoutState(storage, { changeViewMode: "flat" });
    const layoutKey = [...storage.values.keys()][0]!;

    storage.setItem(layoutKey, "{broken");
    expect(readGlobalLayoutState(storage)).toEqual({ ...DEFAULT_GLOBAL_LAYOUT_STATE });

    // A payload carrying only retired v1 keys must not fail startup either.
    storage.setItem(layoutKey, JSON.stringify({
      version: 1,
      selectedChangeViewMode: "flat",
      changeSplitRatio: 63,
    }));
    expect(readGlobalLayoutState(storage)).toEqual({ ...DEFAULT_GLOBAL_LAYOUT_STATE });
  });
});
