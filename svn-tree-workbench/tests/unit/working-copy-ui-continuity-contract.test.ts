import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: these source checks pin App/ChangesView integration
// points but do not execute hydration. working-copy-ui-state and persisted-state
// suites provide the corresponding storage and commit-race behavior coverage.
describe("STATIC COUPLING REGISTRY: working-copy UI continuity wiring", () => {
  it("hydrates shell context by working-copy and repository identity", async () => {
    const app = await source("ui/src/App.tsx");

    expect(app).toContain("const nextStorageScope = nextSession.workingCopyId ?? nextSession.sessionId");
    expect(app).toContain("repositoryUuid: nextSession.info.repositoryUuid");
    expect(app).toContain("readWorkingCopyUiState(window.sessionStorage, nextUiStateContext)");
    expect(app).toContain("setRepositoryToolsTab(restoredUiState.shell.repositoryToolsTab)");
    expect(app).toContain("setChangeFilters(new Set(restoredUiState.shell.changeFilters))");
    expect(app).toContain("setChangeKindFilters(new Set(restoredUiState.shell.changeKindFilters))");
    expect(app).toContain("setIncludeExternals(restoredUiState.shell.includeExternals)");
    expect(app).toContain("pendingInitialConflictView.current");
    expect(app).toContain("next.conflicts.length > 0");
  });

  it("stores safe changes context synchronously and leaves action targets transient", async () => {
    const changes = await source("ui/src/components/ChangesView.tsx");

    expect(changes).toContain("useSynchronousStoredValue");
    expect(changes).toContain("includedForCommit");
    expect(changes).toContain("expandedPaths");
    expect(changes).not.toContain("selectedPaths");
    expect(changes).not.toContain("selectedExpandedPaths");
    const sharedHook = await source("ui/src/hooks/useSharedCommitDraft.ts");
    expect(sharedHook).toContain("commitMessage");
    expect(changes).toContain("diffPath");
    const draft = await source("ui/src/lib/shared-commit-draft.ts");
    expect(draft).toContain("this.api.commitList()");
    expect(draft).toContain("this.api.changeCommitList(mode, paths)");
    expect(changes).not.toContain("persistChanges({ includedForCommit:");
    // Per-area batch selection is the transient action-target set in the
    // staging model: session-only useState, never persisted.
    expect(changes).toContain("const [restSelection, setRestSelection] = useState");
    expect(changes).toContain("const [stagedSelection, setStagedSelection] = useState");
    expect(changes).toContain('const [workingFilter, setWorkingFilter] = useState("")');
    expect(changes).not.toContain("useStoredSet");
    expect(changes).not.toMatch(/localStorage\.setItem\(`svn-tree:(?:selected|expanded|selected-expanded):/u);
  });

  it("keeps layout global and clears only the unchanged draft from a successful commit", async () => {
    const app = await source("ui/src/App.tsx");
    const changes = await source("ui/src/components/ChangesView.tsx");
    const state = await source("ui/src/lib/working-copy-ui-state.ts");

    expect(changes).toContain("readGlobalLayoutState(window.localStorage)");
    expect(changes).toContain("changeViewMode");
    expect(changes).not.toContain("changeSplitRatio");
    expect(changes).toContain("commitComposerHeight");
    expect(app).toContain("markWorkingCopyCommitStarted(");
    expect(app).toContain("settleWorkingCopyCommit(");
    expect(state).toContain("current.changes.commitDraftRevision === pending.draftRevision");
    expect(state).toMatch(/clearDraft[\s\S]*includedForCommit: \[\],[\s\S]*commitMessage: ""/u);
    expect(app).toContain("setCommitCompletionKey((current) => current + 1)");
    expect(changes).toContain("previousCommitCompletionKey.current");
  });
});
