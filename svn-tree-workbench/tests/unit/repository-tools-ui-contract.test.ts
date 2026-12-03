import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: these source-text assertions flag reviewed UI wiring
// changes but do not execute the interaction. Request-generation, service safety,
// and isolated repository behavior are covered by their focused test suites.
describe("STATIC COUPLING REGISTRY: Repository Tools UI safety wiring", () => {
  it("shares safe integer parsing and caps patch strip at the server boundary", async () => {
    const tools = await source("ui/src/components/RepositoryToolsView.tsx");
    const browser = await source("ui/src/components/RepositoryBrowserView.tsx");

    expect(tools).toContain('from "../lib/numeric-input"');
    expect(browser).toContain('from "../lib/numeric-input"');
    expect(tools).toContain("strip > 100");
    expect(tools).toContain('type="number" min="0" max="100"');
  });

  it("requires server previews before Branch, Tag, and Property browser confirmation", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const app = await source("ui/src/App.tsx");
    expect(component).toContain("await actions.previewBranchOrTag(request)");
    expect(component).toContain("await actions.runBranchOrTag(branchReview.request, branchReview.preview)");
    expect(component).toContain("await actions.previewPropertyChange(change)");
    expect(component).toContain("await actions.runPropertyChange(propertyReview.change, propertyReview.preview)");
    expect(component).toContain("<OperationPreviewDetails preview={branchReview.preview}");
    expect(component).toContain("<OperationPreviewDetails preview={propertyReview.preview}");
    expect(app).toContain("previewBranchOrTag: async (request)");
    expect(app).toContain("previewPropertyChange: async (change)");
    expect(app).not.toMatch(/createBranchOrTag:\s*async/u);
  });

  it("invalidates stale patch and property confirmations when their source changes", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    expect(component).toMatch(/const exportPatch = async \(\) => \{[\s\S]*invalidateReview\("patch"\);[\s\S]*setPatchText\(document\.text\);/u);
    expect(component).toMatch(/const loadPatchFile = async[\s\S]*invalidateReview\("patch"\);[\s\S]*setPatchRawBase64\(bytesToBase64\(bytes\)\);/u);
    expect(component).toMatch(/aria-label=\{t\("repositoryTools\.patchText"\)\}[\s\S]*setPatchRawBase64\(undefined\);[\s\S]*invalidateReview\("patch"\);/u);
    expect(component).toMatch(/setPropertyValue\(event\.currentTarget\.value\); invalidateReview\("property"\);/u);
  });

  it("reports writes as started and defers a terminal property refresh until busy work ends", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    expect(component).toContain('report(t("repositoryTools.propertyChangeStarted"');
    expect(component).not.toMatch(/Property .* was (?:updated|deleted)/u);
    expect(component).toContain("observedRefreshKey.current === refreshKey");
    expect(component).toMatch(/if \(operationBusy\) return;[\s\S]*observedRefreshKey\.current = refreshKey;[\s\S]*void loadProperties\(\);/u);
    expect(component).toContain("[operationBusy, properties, propertyPath, refreshKey]");
  });

  it("preserves raw patch bytes and shows exact server metadata at confirmation", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const app = await source("ui/src/App.tsx");
    expect(component).toContain("rawBase64?: string");
    expect(component).toContain("if (!patchText && !patchRawBase64) return");
    expect(component).toContain("disabled={operationBusy || (!patchText && !patchRawBase64)}");
    expect(component).toContain('t("repositoryTools.savePatch")');
    expect(component).toContain("patchReview.preview.byteLength");
    expect(component).toContain("patchReview.preview.sha256");
    expect(component).not.toContain("patchReview.preview.sha256.slice");
    expect(app).toContain('patchEncoding: request.rawBase64 ? "base64" : "utf8"');
    expect(app).toContain("rawBase64: result.patchBase64");
    expect(app).toContain('previewDetail(preview, "patch-bytes")');
    expect(app).toContain('previewDetail(preview, "patch-sha256")');
  });

  it("restores confirmation focus only for explicit dismissal or focus that remains inside", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    expect(component).toContain("restoreFocus.current || focusRemainedInside");
    expect(component).toContain("const focusTarget = returnFocus ?? activeFocus");
    expect(component).toContain("rememberConfirmationOrigin();");
    expect(component).toContain("returnFocus={confirmationReturnFocus.current}");
    expect(component).toMatch(/const cancel = \(\) => \{[\s\S]*restoreFocus\.current = true;[\s\S]*onCancel\(\);/u);
    expect(component).toMatch(/const confirm = \(\) => \{[\s\S]*restoreFocus\.current = true;[\s\S]*onConfirm\(\);/u);
    expect(component).not.toContain("return () => returnFocus?.focus()");
  });

  it("rejects stale preview responses by channel generation and repository context", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    for (const channel of ["branch", "merge", "property", "patch"]) {
      expect(component).toContain(`beginPreviewRequest(previewGenerations.current, "${channel}", repositoryContextSnapshot(context))`);
    }
    expect(component.match(/!previewStillCurrent\(ticket\)/gu)).toHaveLength(8);
    expect(component).toContain("invalidatePreviewRequest(previewGenerations.current)");
  });

  it("gates every async handler publication while preserving confirmed write execution", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const handlers = [
      "previewBranch",
      "submitBranch",
      "previewMerge",
      "runMerge",
      "loadBlame",
      "loadProperties",
      "previewPropertyChange",
      "confirmPropertyChange",
      "exportPatch",
      "loadPatchFile",
      "previewPatch",
      "applyPatch",
    ];
    const blocks = new Map<string, string>();
    handlers.forEach((handler, index) => {
      const start = component.indexOf(`const ${handler} = async`);
      const end = index + 1 < handlers.length
        ? component.indexOf(`const ${handlers[index + 1]} = async`, start)
        : component.indexOf("\n  return (", start);
      expect(start, `${handler} start`).toBeGreaterThanOrEqual(0);
      expect(end, `${handler} end`).toBeGreaterThan(start);
      const block = component.slice(start, end);
      blocks.set(handler, block);
      expect(block.match(/beginAsyncPublication\(publicationGate\.current\)/gu)).toHaveLength(1);
      expect(block.match(/asyncPublicationIsCurrent\(publicationGate\.current, publicationTicket\)/gu)).toHaveLength(2);
      expect(block.match(/finishAsyncPublication\(publicationGate\.current, publicationTicket\)/gu)).toHaveLength(1);
    });

    expect(component).toMatch(
      /const publicationGate = useRef\(createAsyncPublicationGate\(publicationContext\)\);[\s\S]*latestContext\.current = context;\s*syncAsyncPublicationContext\(publicationGate\.current, publicationContext\);/u,
    );
    expect(component).toContain("disposeAsyncPublicationGate(publicationGate.current)");
    expect(component).toMatch(
      /invalidatePreviewRequest\(previewGenerations\.current\);[\s\S]{0,350}setPendingAction\(undefined\);/u,
    );

    for (const [handler, awaitedWrite] of [
      ["submitBranch", "await actions.runBranchOrTag(branchReview.request, branchReview.preview);"],
      ["runMerge", "await actions.runMerge(request, mergePreview);"],
      ["confirmPropertyChange", "await actions.runPropertyChange(propertyReview.change, propertyReview.preview);"],
      ["applyPatch", "await actions.applyPatch(patchReview.request, patchReview.preview);"],
    ] as const) {
      const block = blocks.get(handler)!;
      expect(block.indexOf(awaitedWrite), `${handler} executes`).toBeGreaterThanOrEqual(0);
      expect(
        block.indexOf("if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;"),
        `${handler} gates only after execution`,
      ).toBeGreaterThan(block.indexOf(awaitedWrite));
    }
  });

  it("keeps icon-only repository tabs named at compact widths", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    expect(component).toContain("aria-label={t(tab.label)}");
    expect(component).toContain("title={t(tab.label)}");
  });

  it("stacks the merge target and source as equal full-width rows", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const mergePanel = component.match(/id="repository-tool-panel-merge"[\s\S]*?id="repository-tool-panel-blame"/u)?.[0] ?? "";

    expect(mergePanel).toMatch(/class="repository-tools__field repository-tools__field--wide"><span>\{t\("repositoryTools\.mergeTarget"\)\}/u);
    expect(mergePanel).toMatch(/class="repository-tools__field repository-tools__field--wide"><span>\{t\("repositoryTools\.sourceUrl"\)\}/u);
  });

  it("uses the compact branch form layout for fixed revisions", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");

    expect(component).toContain('class="repository-tools__form repository-tools__form--branch"');
  });

  it("warns only for unfinished write-input drafts when leaving the tool workspace", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const app = await source("ui/src/App.tsx");

    expect(component).toContain("onDraftDirtyChange?: (dirty: boolean, draftChanged?: boolean) => void");
    expect(component).toContain("const draftDirty =");
    expect(component).toContain("branchDraftSignature !== defaultBranchDraftSignature");
    expect(component).toContain("mergeDraftSignature !== defaultMergeDraftSignature");
    expect(component).toContain("propertyEditorMatchesSelection");
    expect(component).toContain("Boolean(propertyReview)");
    expect(component).toContain("Boolean(patchText || patchRawBase64)");
    expect(component).toContain("patchStrip !== acceptedPatchStrip.current");
    expect(component).toMatch(/completedChange\.type === "delete"[\s\S]*setSelectedProperty\(undefined\);[\s\S]*setPropertyName\(""\);[\s\S]*setPropertyValue\(""\);/u);
    expect(component).not.toMatch(/draftDirty[\s\S]{0,500}blamePath/u);
    expect(component).toContain('["branch", branchKind, branchSourceUrl, branchRevision, branchTarget, branchMessage]');
    expect(component).toContain('["merge", mergeTarget, mergeSource, mergeStart, mergeEnd]');
    expect(component).toContain('["property", selectedProperty ?? "", propertyName, propertyValue]');
    expect(component).toContain('["patch", patchContentRevision.current, patchStrip]');
    expect(component).toContain("previousProtectedDraftIdentity.current !== protectedDraftIdentity");
    expect(component).toContain("onDraftDirtyChange?.(draftDirty, draftChanged)");
    expect(component).toContain("onDraftDirtyChange?.(false)");
    expect(app).toContain("repositoryToolsDirty.current");
    expect(app).toContain('title: t("discard.leaveRepositoryToolsTitle")');
    expect(app).toContain('description: t("discard.leaveRepositoryToolsDescription")');
    expect(app).toContain('title: t("discard.switchWorkingCopiesTitle")');
    expect(app).toContain('description: t("discard.switchRepositoryToolsDescription")');
  });

  it("reports the actual selected tool tab to the working-copy continuation state", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    const app = await source("ui/src/App.tsx");

    expect(component).toContain("onTabChange?: (tab: RepositoryToolsTab) => void");
    expect(component).toMatch(/const setTab[\s\S]*setActiveTab\(tab\);[\s\S]*onTabChange\?\.\(tab\)/u);
    expect(app).toContain("onTabChange={handleRepositoryToolsTabChange}");
    expect(app).toContain("persistWorkingCopyUiState({ shell: { repositoryToolsTab: tab } })");
  });

  it("explains a disabled Branch / Tag review beside the button from the request checks", async () => {
    const component = await source("ui/src/components/RepositoryToolsView.tsx");
    expect(component).toMatch(/const branchRequest = [\s\S]*if \(branchTagMissingKey\(\{/u);
    expect(component).toContain('id="repository-tools-branch-hint"');
    expect(component).toContain('aria-describedby={branchHintKey ? "repository-tools-branch-hint" : undefined}');
  });
});
