import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: the controller tests execute single-flight and
// settlement behavior. These checks pin the reviewed UI intents to that
// controller and ensure dependent mutations stay behind the accepted result.
// Switching conflicts keeps each draft, so only the explicit reload in the
// editor, and the app-level exits, still ask for a discard confirmation.
describe("STATIC COUPLING REGISTRY: discard confirmation wiring", () => {
  it("routes the dirty-state intents that still discard through the shared controller", async () => {
    const [app, conflictEditor] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/components/ConflictEditor.tsx"),
    ]);

    expect(app.match(/await requestDiscardConfirmation\(\{/gu)).toHaveLength(2);
    expect(app.match(/return requestDiscardConfirmation\(\{/gu)).toHaveLength(2);
    expect(conflictEditor.match(/await onRequestDiscardConfirmation\(\{/gu)).toHaveLength(1);
    expect(app).toContain('confirmLabel: t("discard.discardAndLeave")');
    expect(app).toContain('confirmLabel: t("discard.discardAndSwitch")');
    expect(conflictEditor).toContain('confirmLabel: t("conflict.discard.reloadConfirm")');
    expect(conflictEditor).not.toContain("conflict.discard.openConfirm");
  });

  it("defers navigation-dependent mutations until confirmation is accepted", async () => {
    const app = await source("ui/src/App.tsx");
    const navigate = app.match(
      /const navigateToView = useCallback\(async \([\s\S]*?\n  \}, \[[\s\S]*?requestDiscardConfirmation,[\s\S]*?\]\);/u,
    )?.[0] ?? "";

    expect(navigate).toContain("if (!accepted || viewRef.current !== currentView) return false");
    expect(navigate.indexOf("onAccepted?.()")).toBeLessThan(navigate.indexOf("setView(nextView)"));
    expect(app).toMatch(
      /void navigateToView\("tools", \(\) => \{\s*setRepositoryToolsTab\(tab\);[\s\S]*persistWorkingCopyUiState/u,
    );
    expect(app).toMatch(
      /void navigateToView\("conflicts", \(\) => \{[\s\S]*setConflictReviewPath\(path\);[\s\S]*dismissForConflictEditor\(\);/u,
    );
    expect(app.match(/if \(!await navigateToView\("changes"\)\) return;/gu)).toHaveLength(3);
    expect(app).toContain('const navigateToIncoming = useCallback(() => navigateToView("incoming"), [navigateToView]);');
    expect(app).toContain("navigateToIncoming,");
  });

  it("revalidates delayed conflict intents and suppresses unload only after a successful handoff", async () => {
    const [app, conflictEditor] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/components/ConflictEditor.tsx"),
    ]);
    const handoff = app.match(
      /const adoptWorkingCopySession = useCallback\(\([\s\S]*?\): boolean => \{([\s\S]*?)\n  \}, \[\]\);/u,
    )?.[1] ?? "";

    expect(conflictEditor.match(/isConflictDiscardIntentCurrent\(intent,/gu)).toHaveLength(1);
    expect(conflictEditor).toContain("selectedPathCurrent.current = selectedPath");
    expect(conflictEditor).toContain("pathsCurrent.current = paths");
    expect(app).toMatch(/if \(!conflictDirty\.current && !repositoryToolsDirty\.current && !hasUnsavedCommitMessages\(api\)\) return;[\s\S]*beforeunload/u);
    expect(conflictEditor).not.toContain("beforeunload");
    expect(handoff.indexOf("workingCopyHandoffPermitIsCurrent")).toBeLessThan(handoff.indexOf("writeSessionToken(nextToken)"));
    expect(handoff.indexOf("writeSessionToken(nextToken)")).toBeLessThan(handoff.indexOf("conflictDirty.current = false"));
    expect(handoff.indexOf("writeSessionToken(nextToken)")).toBeLessThan(handoff.indexOf("repositoryToolsDirty.current = false"));
    expect(handoff.indexOf("conflictDirty.current = false")).toBeLessThan(handoff.indexOf("window.location.reload()"));
    expect(handoff.indexOf("repositoryToolsDirty.current = false")).toBeLessThan(handoff.indexOf("window.location.reload()"));
  });
});
