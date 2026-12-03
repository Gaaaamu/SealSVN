import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: these source-text assertions are deliberate refactor
// tripwires, not runtime behavior coverage. Conflict inventory, navigation, and
// postflight behavior live in their focused unit and HTTP/integration suites.
describe("STATIC COUPLING REGISTRY: conflict editor and repository browser UI safety", () => {
  it("uses the owner-aware inventory as conflict truth and never presents a partial scan as clean", async () => {
    const [app, refreshCoordinator] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/hooks/useWorkingCopyRefreshCoordinator.ts"),
    ]);
    const api = await source("ui/src/api.ts");
    const sidebar = await source("ui/src/components/WorkspaceSidebar.tsx");
    const editor = await source("ui/src/components/ConflictEditor.tsx");
    const inventory = await source("ui/src/lib/conflict-inventory.ts");
    const styles = await source("ui/src/styles.css");

    expect(api).toContain('return this.request("/api/conflicts", { signal })');
    expect(refreshCoordinator).toMatch(/conflictInventory\?\.conflicts\.map\(\(item\) => item\.path\)/u);
    expect(refreshCoordinator).not.toMatch(/const conflictedPaths[\s\S]{0,260}snapshot\?\.items/u);
    expect(sidebar).toContain("conflictInventory?.conflicts.length");
    expect(sidebar).toContain("conflictInventory?.state === \"partial\"");
    expect(sidebar).toContain('Icon name={conflictScanning ? "loading" : "warning"}');
    expect(styles).toMatch(/\.nav-item--conflict-scanning \.nav-item__icon \.codicon\s*\{[\s\S]*animation: spin/u);
    expect(styles).toMatch(/\.nav-item--conflict-partial \.nav-item__icon\s*\{[\s\S]*color: var\(--color-warning\)/u);
    expect(styles).toMatch(/\.conflict-scan-control--running \.codicon\s*\{[\s\S]*animation: spin/u);
    expect(editor).toContain('t("conflict.empty.partial")');
    expect(editor).toContain('t("conflict.editor.partialInventory")');
    expect(editor).toContain('role="status" aria-live="polite"');
    expect(editor).toContain("conflict-path--stale");
    // A refactor moved the resolution entry points into routed options: a tree
    // conflict the editor cannot text-merge is offered as explicit whole-file
    // choices instead of one ambiguous button.
    expect(editor).toContain("routeConflict(document");
    expect(editor).toContain('routing.options.filter((option) => option.choice !== "merge-directories" || canMergeDirectories).map((option) => (');
    expect(editor).toContain('onClick={() => onResolvePath(selectedPath, option.choice)}');
    expect(app).toContain('onResolvePath={(path, choice) => beginOperation("resolve", [path], choice)}');
    expect(inventory).toContain("Keep the last-known");
    expect(refreshCoordinator).toContain("mergeConflictInventory(conflictInventoryReference.current, next)");
    // The first status read no longer holds the window; it and the conflict
    // inventory start together, and conflict artifacts are still filtered.
    expect(app).toMatch(/void loadInitialStatus\(bootstrapSignal\);[\s\S]{0,500}void refreshInitialConflictInventory\(\)/u);
    expect(await source("ui/src/hooks/useInitialStatusRead.ts")).toContain("withoutConflictArtifacts(await api.status(signal))");
  });

  it("invalidates a pending conflict preview whenever an acknowledgement changes", async () => {
    const component = await source("ui/src/components/ConflictEditor.tsx");
    expect(component).toMatch(/const changeAcknowledgement[\s\S]*draftVersion\.current \+= 1;[\s\S]*invalidateReviewedWrite\(\);/u);
    expect(component).toMatch(/checked=\{acknowledgeAdditionalAspects\} disabled=\{saving \|\| writeInFlight\} onChange=\{\(event\) => changeAcknowledgement\("additional"/u);
    expect(component).toMatch(/checked=\{acknowledgeMarkers\} disabled=\{saving \|\| writeInFlight\} onChange=\{\(event\) => changeAcknowledgement\("markers"/u);
    expect(component).toContain('mode === "save-and-resolve" ? "conflict.preview.saveAndResolve"');
  });

  it("binds conflict authentication retries and busy publication to the current immutable intent", async () => {
    const component = await source("ui/src/components/ConflictEditor.tsx");

    expect(component).toMatch(
      /onAuthenticationRequired\(async \(\) => \{\s*if \(requestController\.current !== controller \|\| controller\.signal\.aborted\) return;\s*await loadConflict\(path\);/u,
    );
    expect(component.match(
      /requestController\.current !== controller \|\| controller\.signal\.aborted/gu,
    )).toHaveLength(3);
    expect(component).toContain(
      "requestController.current === controller && !controller.signal.aborted",
    );
    expect(component).toMatch(
      /onAuthenticationRequired\(async \(\) => \{[\s\S]{0,300}!conflictWriteRequestIsCurrent\(writeRequestGate\.current, ticket\)[\s\S]{0,180}!writeIntentIsCurrent\(intent\)[\s\S]{0,180}await requestConflictPreview\(intent, lease\);/u,
    );
    expect(component).toMatch(
      /onAuthenticationRequired\(async \(\) => \{[\s\S]{0,300}!conflictWriteRequestIsCurrent\(writeRequestGate\.current, ticket\)[\s\S]{0,220}!writeIntentIsCurrent\(pendingWrite\.intent\)[\s\S]{0,180}await requestConflictPreview\(pendingWrite\.intent, lease\);/u,
    );
    expect(component.match(/beginConflictWriteRequest\(writeRequestGate\.current, "(?:preview|execute)"\)/gu)).toHaveLength(2);
    expect(component.match(/conflictWriteRequestIsCurrent\(writeRequestGate\.current, ticket\)/gu)).toHaveLength(6);
    expect(component.match(/finishConflictWriteRequest\(writeRequestGate\.current, ticket\)/gu)).toHaveLength(2);
    expect(component).toContain("disposeConflictWriteRequestGate(writeRequestGate.current)");
    // A routine save may hand its pending write straight to the executor, so the
    // contract asserts the immutable snapshot rather than one assignment form.
    expect(component).toContain("const pendingWrite = pending ?? reviewedWrite;");
    expect(component).toContain("api.executeConflict(pendingWrite.preview.previewId)");
    expect(component).toContain("preview={reviewedWrite.preview}");
    expect(component).toContain("path={reviewedWrite.intent.request.path}");
    expect(component).toContain("mode={reviewedWrite.intent.request.mode}");
    expect(component).toContain("onCancel={invalidateReviewedWrite}");
    const submittedIndex = component.indexOf("setSubmittedWrite({ jobId: job.id");
    const handoffIndex = component.indexOf("onJobStarted(job, lease)", submittedIndex);
    expect(submittedIndex).toBeGreaterThan(-1);
    expect(handoffIndex).toBeGreaterThan(submittedIndex);
    expect(component).not.toContain("reviewSave(pendingMode)");
    expect(component).not.toContain("setPendingMode(");
  });

  it("navigates the current result and advances only after a resolved path leaves the refreshed inventory", async () => {
    const component = await source("ui/src/components/ConflictEditor.tsx");
    const navigation = await source("ui/src/lib/conflict-navigation.ts");

    expect(component).toContain("scanResultConflictMarkers(result)");
    // The call carries the user-chosen join order as a fourth argument, so the
    // contract asserts the call rather than one exact argument list.
    expect(component).toContain("applyResultConflictChoice(result, activeHunk, choice,");
    expect(component).not.toContain("closestOccurrence");
    expect(component).toContain('aria-label={t("conflict.editor.navigation")}');
    expect(component).toContain("decideConflictAdvance(pendingAdvance, conflictPostflight, paths)");
    expect(component).toContain("pendingAdvance.token !== navigationIntent.current");
    expect(component).toContain("navigationIntent.current += 1");
    expect(component).toContain('decision.reason === "inventory-unverified"');
    expect(component).toContain("heldConflict?.path === selectedPath");
    expect(component).toContain("heldConflict.token !== navigationIntent.current");
    expect(component).toContain("transitionToPath(decision.nextPath)");
    expect(component).toContain("&& !awaitingPostflight");
    expect(component).toContain("&& !selectedPathStale");
    expect(navigation).toContain("Newly discovered targets are only a fallback.");
    expect(navigation).toContain("complete postflight inventory produced for the exact");
    expect(navigation).toContain("Any orphaned, nested, or incomplete marker");
  });

  it("keeps compact conflict controls named and exposes malformed-marker help to keyboard users", async () => {
    const component = await source("ui/src/components/ConflictEditor.tsx");

    expect(component).toContain('aria-label={t("conflict.action.acceptMine")}');
    expect(component).toContain('aria-label={t("conflict.action.acceptIncoming")}');
    expect(component).toContain('aria-label={t("conflict.action.acceptBoth")}');
    expect(component).toContain('id="conflict-marker-warning"');
    expect(component).toContain('label={t("conflict.error.malformedMarkers")}');
    expect(component).toContain('role="status" aria-live="polite" aria-atomic="true"');
    expect(component).toContain('ref={emptyStateReference} class="empty-state" role="status"');
  });

  it("keeps visible focus after repository navigation and on the result editor", async () => {
    const component = await source("ui/src/components/RepositoryBrowserView.tsx");
    const styles = await source("ui/src/styles.css");
    expect(component).toContain("const listStateReference = useRef<HTMLDivElement>(null)");
    expect(component).toMatch(/querySelector<HTMLButtonElement>\("button"\) \?\? listStateReference\.current/u);
    expect(component).toMatch(/role="alert" tabIndex=\{-1\}/u);
    expect(component).toMatch(/role="status" tabIndex=\{-1\}/u);
    expect(styles).toMatch(/\.conflict-pane textarea:focus-visible\s*\{\s*box-shadow: inset 2px 0 0 var\(--color-accent\), var\(--focus-ring\);\s*\}/u);
  });
});
