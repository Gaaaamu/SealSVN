import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

function pixelToken(styles: string, name: string): number {
  const match = styles.match(new RegExp(`--${name}:\\s*([0-9.]+)px`, "u"));
  if (!match) throw new Error(`Missing pixel token --${name}`);
  return Number(match[1]);
}

// STATIC COUPLING REGISTRY: exact source, asset, selector, and token checks are
// intentional visual refactor tripwires. They do not prove runtime interaction or
// rendered appearance; those claims require focused behavior tests or browser QA.
describe("STATIC COUPLING REGISTRY: shared UI visual contracts", () => {
  it("keeps cancel actions and cancelled states free of circled-x icons", async () => {
    const componentDirectory = path.resolve("ui/src");
    const files = (await readdir(componentDirectory, { recursive: true }))
      .filter((entry) => /\.(?:ts|tsx)$/u.test(entry));
    const productionSource = (await Promise.all(files.map((entry) => source(path.join("ui/src", entry)))))
      .join("\n");
    const feedback = await source("ui/src/lib/operation-feedback.ts");
    const primitives = await source("ui/src/components/primitives.tsx");

    expect(productionSource).not.toMatch(/circle-slash|circle-x|x-circle|stop-circle/u);
    expect(productionSource).not.toMatch(/icon(?:=|:)\s*["']stop["']/u);
    expect(feedback).toContain('export const CANCEL_ACTION_ICON = "cancel"');
    expect(feedback).toContain("export const CANCELLED_STATUS_ICON = CANCEL_ACTION_ICON");
    expect(primitives).toContain('cancel: "close"');
  });

  it("keeps production UI entrypoints in TypeScript with semantic style names", async () => {
    const sourceFiles = await readdir(path.resolve("ui/src"));
    const main = await source("ui/src/main.tsx");
    const repositoryTools = await source("ui/src/components/RepositoryToolsView.tsx");

    expect(sourceFiles).not.toContain("App.jsx");
    expect(sourceFiles).not.toContain("main.jsx");
    expect(sourceFiles).not.toContain("item5-tools.css");
    expect(sourceFiles).toContain("repository-tools.css");
    expect(main).toContain('import { App } from "./App.tsx"');
    expect(repositoryTools).toContain('import "../repository-tools.css"');
  });

  it("keeps overlay elevation values in semantic shadow tokens", async () => {
    const styles = await source("ui/src/styles.css");

    expect(styles).toContain("--shadow-working-copy-popover: 0 14px 40px rgb(0 0 0 / 52%)");
    expect(styles).toContain("--shadow-action-menu: 0 10px 34px rgb(0 0 0 / 48%)");
    expect(styles).toContain("--shadow-modal: 0 18px 54px rgb(0 0 0 / 45%)");
    expect(styles).toContain("--shadow-context-menu: 0 12px 36px rgb(0 0 0 / 52%)");
    expect(styles).toContain("--shadow-feedback: 0 8px 28px rgb(0 0 0 / 32%)");
    expect(styles).not.toMatch(/box-shadow:\s*[^;]*rgb\(0 0 0/u);
    expect(styles).toContain("box-shadow: var(--shadow-working-copy-popover)");
    expect(styles).toContain("box-shadow: var(--shadow-action-menu)");
    expect(styles).toContain("box-shadow: var(--shadow-modal)");
    expect(styles).toContain("box-shadow: var(--shadow-context-menu)");
    expect(styles).toContain("box-shadow: var(--shadow-feedback)");
    expect(styles).not.toMatch(/\.toast\b/u);
    // Bottom-right, never over the title bar, menus, toolbar or window controls.
    expect(styles).toMatch(/\.global-feedback\s*\{[^}]*position: fixed;[^}]*right: var\(--space-4\);\s*bottom: var\(--space-4\);/u);
    expect(styles).not.toMatch(/\.global-feedback\s*\{[^}]*\btop:/u);
  });

  it("uses semantic aliases and library icons for SVN actions", async () => {
    const primitives = await source("ui/src/components/primitives.tsx");
    const packageJson = await source("ui/package.json");
    const styles = await source("ui/src/styles.css");
    const repositoryToolsStyles = await source("ui/src/repository-tools.css");

    expect(primitives).toContain('import { BrushCleaning, FolderDown, GitBranch, GitMerge } from "lucide-preact"');
    expect(primitives).toContain('"working-copy": "folder-opened"');
    expect(primitives).toContain('"repository-check": "search"');
    expect(primitives).toContain('"repository-tools": "gear"');
    expect(primitives).toContain('properties: "table"');
    expect(primitives).toContain("checkout: FolderDown");
    expect(primitives).toContain("cleanup: BrushCleaning");
    expect(primitives).toContain('"branch-tag": GitBranch');
    expect(primitives).toContain('"merge-revisions": GitMerge');
    expect(primitives).not.toMatch(/<svg|<path/u);
    expect(JSON.parse(packageJson).dependencies["lucide-preact"]).toBe("1.25.0");
    expect(styles).toContain("--ui-icon-stroke-width: 2");
    expect(styles).toContain("--icon-size-md: 16px");
    expect(styles).toContain("--codicon-optical-stroke-width: 0.15px");
    expect(styles).not.toContain("source-icon");
    expect(repositoryToolsStyles).not.toContain("source-icon");
    expect(styles).not.toContain("--toolbar-icon-size");
    expect(styles).not.toContain("--tool-tab-icon-size");
    expect(repositoryToolsStyles).toContain("font-size: var(--icon-size-md)");
    expect(repositoryToolsStyles).toContain("width: var(--icon-size-md)");
  });

  it("keeps remote checking contextual instead of duplicating it in the primary toolbar", async () => {
    const app = await source("ui/src/App.tsx");
    const incoming = await source("ui/src/components/IncomingChangesView.tsx");
    const sidebar = await source("ui/src/components/WorkspaceSidebar.tsx");
    const styles = await source("ui/src/styles.css");
    const toolbar = app.match(/<div class="app-toolbar__group">([\s\S]*?)<\/div>/u)?.[1] ?? "";

    expect(toolbar).toContain('label={t("shell.toolbar.checkout")}');
    expect(toolbar).toContain('label={t("shell.toolbar.refresh")}');
    expect(toolbar).toContain('label={t("shell.toolbar.update")}');
    expect(toolbar).toContain('label={t("shell.toolbar.cleanup")}');
    expect(toolbar).not.toContain('label="Check"');
    expect(toolbar).not.toContain("repository-check");
    expect(toolbar).not.toContain('icon="sync"');
    expect(app).toMatch(/label: checkingRepository \? t\("shell\.menu\.cancelRepositoryCheck"\) : t\("shell\.menu\.checkRepository"\), icon: checkingRepository \? CANCEL_ACTION_ICON : "repository-check"/u);
    expect(incoming).toContain('icon="repository-check"');
    expect(incoming).not.toContain('t("incoming.uncheckedDescription")');
    expect(incoming).not.toContain("Local Refresh stays offline.");
    expect(incoming).toContain('className="incoming-check-control incoming-check-control--running"');
    expect(incoming).toContain("icon={CANCEL_ACTION_ICON}");
    expect(incoming).not.toContain('icon="stop-circle"');
    expect(incoming).toContain('label={t("incoming.cancelCheck")}');
    expect(incoming).not.toContain("<Spinner");
    expect(sidebar).toContain('repositoryChecking ? "loading" : "cloud-download"');
    expect(sidebar).toContain('aria-busy={repositoryChecking}');
    expect(sidebar).not.toContain('<span class="nav-item__state">Checking</span>');
    expect(styles).not.toMatch(/\.incoming-check-control--running \.codicon\s*\{[\s\S]*animation:/u);
    expect(styles).toMatch(/\.nav-item--checking \.nav-item__icon\s*\{[\s\S]*color: var\(--color-accent\)/u);
    expect(styles).toMatch(/\.nav-item--checking \.nav-item__icon \.codicon\s*\{[\s\S]*animation: spin var\(--spinner-animation-duration\)/u);
    expect(styles).toContain(".nav-item span:not(.nav-item__count):not(.nav-item__icon)");
  });

  it("centers the branded bootstrap feedback in the full application viewport", async () => {
    const app = await source("ui/src/App.tsx");
    const launchState = await source("ui/src/components/LaunchState.tsx");
    const styles = await source("ui/src/styles.css");

    expect(app).toContain('import { LaunchState } from "./components/LaunchState";');
    expect(app).toContain('<LaunchState label={t("app.opening", { productName: PRODUCT_DISPLAY_NAME })} />');
    expect(launchState).toContain('import launchSealUrl from "../../../brand/sealsvn/ui/seal-512.png";');
    expect(launchState).toContain('<div class="launch-state__loading">');
    expect(launchState).toContain('<img class="launch-state__brand-mark" src={launchSealUrl} alt="" />');
    expect(launchState).toContain("<Spinner label={label} />");
    expect(styles).toMatch(/#root\s*\{[\s\S]*width: 100vw;[\s\S]*height: 100vh;/u);
    expect(styles).toContain("--launch-brand-mark-size: 92px");
    expect(styles).toMatch(/\.launch-state__loading\s*\{[\s\S]*flex-direction: column;[\s\S]*align-items: center;[\s\S]*justify-content: center;/u);
    expect(styles).toMatch(/\.launch-state__brand-mark\s*\{[\s\S]*width: var\(--launch-brand-mark-size\);[\s\S]*height: var\(--launch-brand-mark-size\);/u);
    expect(styles).toMatch(/\.launch-state > \.spinner\s*,[\s\S]*margin: auto;/u);
    expect(styles).toMatch(/\.launch-state \.spinner\s*\{[\s\S]*font-size: var\(--font-size-heading\);[\s\S]*font-weight: var\(--font-weight-medium\);/u);
    expect(styles).toMatch(/\.launch-state \.spinner \.codicon\s*\{[\s\S]*color: var\(--color-accent\);[\s\S]*font-size: var\(--icon-size-2xl\);/u);
  });

  it("uses a responsive branded SVN environment surface for the functional About page", async () => {
    const aboutPage = await source("ui/src/components/AboutPage.tsx");
    const environmentPanel = await source("ui/src/components/SvnEnvironmentPanel.tsx");
    const styles = await source("ui/src/styles.css");

    expect(aboutPage).toContain('class="modal about-page"');
    expect(aboutPage).toContain('class="about-page__brand-mark"');
    expect(aboutPage).toContain("<SvnEnvironmentPanel");
    expect(environmentPanel).toContain("environment.status === \"ready\"");
    expect(environmentPanel).toContain('command: "scoop install sliksvn"');
    expect(styles).toContain("--about-brand-mark-size: 96px");
    expect(styles).toContain("--about-page-width: 720px");
    expect(styles).toMatch(/\.svn-environment__status\s*\{[\s\S]*grid-template-columns: 38px minmax\(0, 1fr\) auto;/u);
    expect(styles).toMatch(/@media \(max-width: 700px\)[\s\S]*--about-brand-mark-size: 88px/u);
  });

  it("makes the current working-copy revision distinct in the log without adding a separate visual token", async () => {
    const app = await source("ui/src/App.tsx");
    const log = await source("ui/src/components/LogView.tsx");
    const styles = await source("ui/src/styles.css");

    expect(app).toContain("currentRevision={info?.revision}");
    expect(log).toContain("currentWorkingCopyRevision");
    expect(log).toContain('log-row--working-copy-revision');
    expect(styles).toContain(".log-row--working-copy-revision { color: var(--color-text); font-weight: var(--font-weight-medium); }");
  });

  it("keeps user automation separate from SVN controls in the toolbar's right-side action area", async () => {
    const app = await source("ui/src/App.tsx");
    const launcher = await source("ui/src/components/AutomationLauncher.tsx");
    const primitives = await source("ui/src/components/primitives.tsx");
    const styles = await source("ui/src/styles.css");

    const toolbar = app.match(/<div class="app-toolbar__group">([\s\S]*?)<\/div>/u)?.[1] ?? "";
    expect(toolbar).not.toContain("AutomationLauncher");
    expect(app).toContain('<div class="app-toolbar__right">');
    expect(app).toContain("<AutomationLauncher");
    expect(app).toContain('const automationFeedbackJob = backgroundJob?.kind === "automation-script" ? backgroundJob : undefined');
    expect(app).toContain("const workingCopyBackgroundJob = automationFeedbackJob ? undefined : backgroundJob");
    expect(app).toContain("backgroundJob={workingCopyBackgroundJob}");
    expect(app).toContain("feedbackJob={automationFeedbackJob}");
    expect(app).toContain("onOpenOutput={openJobProgress}");
    expect(app).toContain('presentedJob && presentedJob.kind !== "automation-script"');
    expect(launcher).toContain("operationJobStatusPresentation(feedbackJob.kind, feedbackJob.state)");
    expect(launcher).toContain('aria-label={outputPresentation ? t("automation.showOutput") : undefined}');
    expect(launcher).toContain("onClick={outputPresentation ? onOpenOutput : onRun}");
    expect(launcher).toContain('const displayedLabel = outputPresentation ? t("automation.output") : t("automation.run")');
    expect(launcher).toContain('label={t("automation.options")} icon="ellipsis"');
    expect(launcher).toContain('label: t("automation.addScript")');
    expect(launcher).toContain('label: t("automation.editScript", { name: defaultProfile.displayLabel })');
    expect(primitives).toContain("iconOnly = false");
    expect(primitives).toContain('class={iconOnly ? "sr-only" : ""}');
    expect(styles).toContain(".app-toolbar__automation");
    expect(styles).toContain(".app-toolbar__right");
    expect(styles).toContain(".app-toolbar__automation-run--running { color: var(--color-accent); }");
    expect(styles).toContain(".app-toolbar__automation-run--succeeded { color: var(--color-success); }");
    expect(styles).toContain(".app-toolbar__automation-run--failed { color: var(--color-danger); }");
    expect(styles).toContain(".action-menu__trigger--icon-only");
  });

  it("starts the default Update from the primary toolbar and keeps custom update choices in Incoming Changes", async () => {
    const app = await source("ui/src/App.tsx");
    const incoming = await source("ui/src/components/IncomingChangesView.tsx");

    expect(app).toContain("const runDefaultUpdate");
    // A refactor moved the fixed-parameter request into one contract module so the
    // toolbar click and the advanced form cannot drift; the shell still owns the
    // entry points, and the request shape lives where it can be unit-tested.
    const defaultUpdate = await source("ui/src/lib/default-update.ts");
    expect(app).toContain("decideDefaultUpdate({");
    expect(defaultUpdate).toMatch(/kind: "update",[\s\S]{0,180}revision: "HEAD",[\s\S]{0,80}depth: "working"/u);
    expect(defaultUpdate).toContain("includeExternals: defaultUpdateExecutionIncludesExternals(");
    expect(app).toContain('label: t("shell.menu.updateWorkingCopy")');
    expect(app).toContain('label: t("shell.menu.updateWithOptions")');
    expect(app).toMatch(/ToolbarAction icon="cloud-download" label=\{t\("shell.toolbar.update"\)\}[\s\S]{0,240}runDefaultUpdate/u);
    expect(incoming).toContain('t("incoming.updateSelected")');
    expect(incoming).toContain('t("incoming.updateScope")');
  });

  it("uses one replacing spinner icon for dialog actions and keeps concise conflict actions", async () => {
    const dialogs = await source("ui/src/components/OperationDialogs.tsx");
    const primitives = await source("ui/src/components/primitives.tsx");
    const progress = await source("ui/src/components/OperationProgressDialog.tsx");
    const styles = await source("ui/src/styles.css");

    expect(primitives).toContain("loading?: boolean");
    expect(primitives).toContain('const displayedIcon = loading ? "loading" : icon');
    expect(dialogs).toContain('icon="eye" loading={busy}');
    expect(dialogs).toContain('icon="check" loading={busy}');
    expect(dialogs).not.toContain("<Spinner");
    expect(styles).toMatch(/\.button--loading > \.codicon\s*\{[\s\S]*animation: spin/u);
    expect(progress).toContain('choice: "mine-conflict", icon: "arrow-left"');
    expect(progress).toContain('choice: "theirs-conflict", icon: "arrow-right"');
    expect(progress).toContain('choice: "theirs-full", icon: "arrow-right"');
    expect(progress).toContain('type QuickResolveMode = "sections" \| "entire-file"');
    expect(progress).toContain('mode: "entire-file"');
    expect(progress).toContain("ENTIRE_FILE_RESOLUTION_CHOICES");
  });

  it("shows automation scripts as raw terminal output without inferring SVN path results", async () => {
    const progress = await source("ui/src/components/OperationProgressDialog.tsx");

    expect(progress).toContain('const isAutomationJob = job.kind === "automation-script"');
    expect(progress).toContain('t("operationProgress.liveTerminal")');
    expect(progress).toContain('class="operation-progress__terminal"');
    expect(progress).toContain("{row.raw}");
    expect(progress).toContain('isAutomationJob ? sourceRows : foldConflictSummaryRows(groupOperationDiagnostics(');
  });

  it("applies separate accessible text tones to missing and deleted rows", async () => {
    const tree = await source("ui/src/components/VirtualTree.tsx");
    const styles = await source("ui/src/styles.css");

    expect(tree).toContain('deleted: "tree-row--status-deleted"');
    expect(tree).toContain('missing: "tree-row--status-missing"');
    expect(tree).toContain("ROW_STATUS_CLASS[status]");
    expect(styles).toContain("--svn-deleted: #c9827a");
    expect(styles).toContain("--svn-deleted-selected: #e9a2a2");
    expect(styles).toContain("--svn-missing: #c08f62");
    expect(styles).toContain("--svn-missing-selected: #e3ae7a");
    expect(styles).toMatch(/\.tree-row--status-deleted \.tree-row__name[\s\S]*color: var\(--svn-deleted\)/u);
    expect(styles).toMatch(/\.tree-row--status-missing \.tree-row__name[\s\S]*color: var\(--svn-missing\)/u);
  });

  it("keeps empty virtual trees on the same flexible panel contract", async () => {
    const tree = await source("ui/src/components/VirtualTree.tsx");
    const styles = await source("ui/src/styles.css");

    expect(tree).toContain('class={`virtual-tree virtual-tree--${viewMode} virtual-tree--empty empty-state`}');
    expect(tree.match(/ref=\{treeReference\}/gu)).toHaveLength(2);
    expect(tree).toContain("observeVirtualViewport(element, applyViewportSnapshot)");
    expect(styles).toMatch(/\.virtual-tree\s*\{[\s\S]*min-height: 0[\s\S]*flex: 1/u);
  });

  it("replaces system icon hook snapshots from the API-scoped cache", async () => {
    const iconHook = await source("ui/src/lib/system-file-icons.ts");

    expect(iconHook).toContain("new WeakMap<SystemFileIconApi, SystemFileIconCache>()");
    expect(iconHook).toContain("state.cache === cache ? state.icons : cache.snapshot()");
    expect(iconHook).toContain("setState({ cache, icons: { ...icons } })");
    expect(iconHook).not.toContain("sharedIcons");
    expect(iconHook).not.toContain("...current, ...loaded");
  });

  it("keeps multi-element empty states grouped in one centered stack", async () => {
    const incoming = await source("ui/src/components/IncomingChangesView.tsx");
    const styles = await source("ui/src/styles.css");

    expect(styles).toMatch(/\.empty-state,[\s\S]*display: flex;[\s\S]*flex-direction: column;[\s\S]*justify-content: center;[\s\S]*gap: var\(--space-2\);/u);
    expect(styles).toMatch(/\.incoming-empty > \.codicon\s*\{[\s\S]*font-size: var\(--icon-size-xl\);/u);
    expect(styles).toMatch(/\.incoming-empty--success > \.codicon\s*\{[\s\S]*color: var\(--color-success\);/u);
    expect(incoming).toContain("feedback.confirmed ?");
  });

  it("keeps long operations in one restrained virtualized Action and Path result window", async () => {
    const progress = await source("ui/src/components/OperationProgressDialog.tsx");
    const feedback = await source("ui/src/lib/operation-feedback.ts");
    const styles = await source("ui/src/styles.css");

    expect(feedback).not.toContain("MAX_VISIBLE_OPERATION_ACTIVITIES");
    expect(feedback).not.toContain("operationActivityPresentation");
    expect(progress).toContain('role="grid"');
    expect(progress).toContain("aria-activedescendant={activeDescendantId}");
    expect(progress).toContain('t("operationProgress.action")');
    expect(progress).toContain('t("operationProgress.pathOrInfo")');
    const rowLayout = await source("ui/src/hooks/useResultRowLayout.ts");
    expect(rowLayout).toContain("const RESULT_ROW_HEIGHT = 28");
    expect(rowLayout).toContain("new ResizeObserver");
    expect(progress).toContain("const RESULT_OVERSCAN = 12");
    expect(progress).toContain("const visibleRows = rows.slice(visibleRange.start, visibleRange.end)");
    expect(progress).toContain("style={{ height: `${rows.length * RESULT_ROW_HEIGHT}px` }}");
    expect(progress).toContain("useLayoutEffect(() => {");
    expect(progress).toContain("transcript.scrollTop = transcript.scrollHeight");
    expect(progress).not.toContain("followLatestReference");
    expect(progress).toContain('t("operationProgress.jumpNext")');
    expect(progress).toContain('event.key === "ContextMenu"');
    expect(progress).toContain('event.key === "F10" && event.shiftKey');
    expect(progress).toContain('choice: "mine-conflict", icon: "arrow-left"');
    expect(progress).toContain('choice: "theirs-conflict", icon: "arrow-right"');
    expect(progress).toContain('choice: "theirs-full", icon: "arrow-right"');
    expect(progress).toContain('t("operationProgress.reviewInEditor")');
    expect(progress).toContain("inlinePostflightPending");
    expect(progress).toContain("onPreviewResolve");
    expect(progress).toContain("onExecuteResolve");
    expect(progress).toContain('t("operationProgress.earlierUnavailable"');
    expect(progress).toContain('t("operationProgress.close")');
    expect(progress).toContain('<details class="operation-progress__technical" onToggle=');
    expect(progress).not.toContain('<details open class="operation-progress__technical">');
    expect(progress).not.toContain("recentOperationActivities");
    expect(progress).not.toContain("operation-progress__track");
    expect(progress).not.toContain("operation-progress__activity");
    expect(styles).toContain(".operation-progress__transcript");
    expect(styles).toMatch(/\.operation-progress__table-header,[\s\S]*\.operation-progress__row\s*\{[\s\S]*grid-template-columns: 132px minmax\(0, 1fr\) 34px/u);
    expect(styles).toMatch(/\.operation-progress__row\s*\{[\s\S]*position: absolute[\s\S]*height: 28px/u);
    expect(styles).toMatch(/\.operation-progress__technical\s*\{[\s\S]*border: 1px solid var\(--color-border-soft\)/u);
    expect(styles).toMatch(/\.operation-progress__technical\[open\] \.operation-progress__disclosure\s*\{[\s\S]*transform: rotate\(90deg\)/u);
    expect(styles).toMatch(/\.operation-progress__header-icon--succeeded\s*\{[\s\S]*color: var\(--color-success\)/u);
    expect(styles).toMatch(/\.operation-progress__header-icon--failed\s*\{[\s\S]*color: var\(--color-danger\)/u);
    expect(styles).toMatch(/\.operation-progress__header-icon--cancelled\s*\{[\s\S]*color: var\(--color-text-muted\)/u);
    expect(styles).toMatch(/\.operation-progress__header-icon--cancelled\s*\{[\s\S]*border-radius: 0;[\s\S]*background: transparent/u);
    expect(styles).toMatch(/\.operation-progress__header-icon--queued,[\s\S]*\.operation-progress__header-icon--cancelling\s*\{[\s\S]*background: transparent[\s\S]*color: var\(--color-accent\)/u);
    expect(progress).toContain("operationJobHeaderIcon(job.kind, job.state)");
    expect(progress).toContain("icon={CANCEL_ACTION_ICON}");
    expect(progress).toContain("feedback.icon ?? jobHeaderIcon");
    expect(progress).not.toContain('icon="stop-circle"');
    expect(styles).toMatch(/\.operation-progress__context-menu\s*\{[\s\S]*position: fixed/u);
    expect(styles).not.toMatch(/\.operation-progress__row[^{]*\{[^}]*animation:/u);
  });

  it("resizes the commit composer as one flexible region", async () => {
    const changes = await source("ui/src/components/ChangesView.tsx");
    const composer = await source("ui/src/components/CommitComposer.tsx");
    const layoutState = await source("ui/src/lib/working-copy-ui-state.ts");
    const changeLayout = await source("ui/src/lib/change-layout.ts");
    const styles = await source("ui/src/styles.css");

    expect(changeLayout).toContain("COMMIT_COMPOSER_DEFAULT_HEIGHT = 196");
    expect(layoutState).toContain("commitComposerHeight: COMMIT_COMPOSER_DEFAULT_HEIGHT");
    expect(changes).toContain("initialLayout.commitComposerHeight");
    expect(changes).toContain('aria-label={t("changes.resizeCommit")}');
    expect(changes).toContain("onPointerDown={beginComposerResize}");
    expect(changes).toContain("height={composerHeight}");
    expect(composer).toContain("style={{ height: `${height}px` }}");
    expect(styles).toContain("--split-handle-size: 4px");
    expect(styles).toMatch(/\.split-handle--commit-composer\s*\{[\s\S]*flex: 0 0 var\(--split-handle-size\)/u);
    expect(styles).toMatch(/\.split-handle\s*\{[\s\S]*background: transparent/u);
    expect(styles).toMatch(/\.split-handle--horizontal::before\s*\{[\s\S]*width: 28px;[\s\S]*height: 2px;[\s\S]*opacity: 0;[\s\S]*pointer-events: none/u);
    expect(styles).toMatch(/\.split-handle--horizontal::after\s*\{[\s\S]*inset: -4px 0/u);
    expect(styles).toMatch(/\.split-handle--horizontal:hover::before,[\s\S]*\.split-handle--horizontal:focus-visible::before,[\s\S]*\.split-handle--horizontal:active::before\s*\{[\s\S]*opacity: 1/u);
    expect(styles).toMatch(/\.split-handle--horizontal:focus-visible::before,[\s\S]*\.split-handle--horizontal:active::before\s*\{[\s\S]*background: var\(--color-accent\)/u);
    expect(styles).not.toMatch(/\.split-handle--horizontal:hover\s*\{\s*background:/u);
    expect(styles).toMatch(/\.commit-composer label\s*\{[\s\S]*grid-template-rows: auto minmax\(0, 1fr\)/u);
    expect(styles).toMatch(/\.commit-composer textarea\s*\{[\s\S]*resize: none/u);
    expect(styles).not.toMatch(/\.commit-composer textarea\s*\{[^}]*resize: vertical/u);
    // The message body keeps a line-based floor and the confirmation actions
    // stay pinned outside the scrolling body, so neither can collapse away.
    expect(styles).toMatch(/\.commit-composer textarea\s*\{[\s\S]*min-height: 104px/u);
    expect(styles).toMatch(/\.commit-composer__row\s*\{[\s\S]*min-height: 121px/u);
    expect(styles).toMatch(/\.commit-review__details\s*\{[\s\S]*overflow-y: auto/u);
    expect(styles).toMatch(/\.commit-review__actions\s*\{[\s\S]*flex: 0 0 auto/u);
    expect(styles).not.toContain(".changes-task-panel--review");
  });

  it("keeps semantic size tiers either identical or at least ten percent apart", async () => {
    const styles = await source("ui/src/styles.css");
    const repositoryToolsStyles = await source("ui/src/repository-tools.css");
    const fontTiers = [
      pixelToken(styles, "font-size-caption"),
      pixelToken(styles, "font-size-body"),
      pixelToken(styles, "font-size-heading"),
    ];

    for (let index = 1; index < fontTiers.length; index += 1) {
      const current = fontTiers[index]!;
      const previous = fontTiers[index - 1]!;
      expect(current / previous).toBeGreaterThanOrEqual(1.1);
    }
    expect(styles).toContain("--font-size-supporting: var(--font-size-body)");
    expect(styles).toContain("--font-size-code: var(--font-size-caption)");
    expect(styles).toContain("--control-height-compact: var(--control-height)");
    expect(styles).toContain("--panel-commandbar-height: var(--panel-header-height)");
    expect(styles).toContain("--icon-size-lg: 18px");
    expect(18 / pixelToken(styles, "icon-size-md")).toBeGreaterThanOrEqual(1.1);
    expect(styles).toContain("--icon-size-xl: 20px");
    expect(20 / pixelToken(styles, "icon-size-lg")).toBeGreaterThanOrEqual(1.1);
    expect(styles).toContain("--icon-size-2xl: 24px");
    expect(24 / pixelToken(styles, "icon-size-xl")).toBeGreaterThanOrEqual(1.1);
    expect(styles).toContain("--app-toolbar-height: 52px");
    expect(styles).toContain("grid-template-rows: 24px 18px");
    expect(styles).toContain("font-size: var(--font-size-body)");
    expect(styles).toContain("font-weight: var(--font-weight-regular)");
    expect(styles).toMatch(/\.app-toolbar__action \.codicon\s*\{[\s\S]*font-size: var\(--icon-size-xl\)/u);
    expect(styles).toMatch(/\.app-toolbar__action \.ui-icon\s*\{[\s\S]*width: var\(--icon-size-xl\)/u);
    expect(repositoryToolsStyles).toMatch(/\.repository-tools__tabs > button\s*\{[\s\S]*font-size: var\(--font-size-body\)[\s\S]*font-weight: var\(--font-weight-regular\)/u);
    expect(repositoryToolsStyles).toContain("min-height: var(--panel-commandbar-height)");
  });

  it("anchors the working-copy icon opposite a balanced status and disclosure rail", async () => {
    const styles = await source("ui/src/styles.css");

    expect(styles).toContain("--app-toolbar-scope-rail: calc(var(--control-height) + var(--icon-size-lg))");
    expect(styles).toMatch(/\.working-copy-switcher__trigger\s*\{[\s\S]*display: grid[\s\S]*grid-template-columns:[\s\S]*var\(--app-toolbar-scope-rail\)[\s\S]*minmax\(0, 1fr\)[\s\S]*var\(--control-height\)[\s\S]*var\(--app-toolbar-scope-rail\)/u);
    expect(styles).toMatch(/\.working-copy-switcher__trigger > \.codicon:first-child\s*\{[\s\S]*font-size: var\(--icon-size-xl\)/u);
    expect(styles).toMatch(/\.working-copy-switcher__trigger > \.ui-icon:first-child\s*\{[\s\S]*width: var\(--icon-size-xl\)[\s\S]*height: var\(--icon-size-xl\)/u);
    expect(styles).toMatch(/\.working-copy-switcher__copy\s*\{[\s\S]*grid-column: 2[\s\S]*text-align: center/u);
    expect(styles).toMatch(/\.working-copy-switcher__trigger > \.codicon-chevron-down\s*\{[\s\S]*grid-column: 4/u);
  });

  it("keeps the narrow toolbar scope centered without letting it absorb the spare width", async () => {
    const styles = await source("ui/src/styles.css");

    expect(styles).toMatch(/\.app-toolbar\s*\{\s*min-width: 0;\s*display: grid;\s*grid-template-columns:\s*minmax\(270px, 1fr\)\s+minmax\(220px, 520px\)\s+minmax\(270px, 1fr\);/u);
    expect(styles).toMatch(/@media \(max-width: 960px\)\s*\{[\s\S]*?\.app-toolbar\s*\{\s*grid-template-columns:\s*minmax\(270px, 1fr\)\s+minmax\(160px, 520px\)\s+minmax\(270px, 1fr\);/u);
    expect(styles).not.toMatch(/@media \(max-width: 960px\)\s*\{[\s\S]*?\.app-toolbar\s*\{\s*grid-template-columns:\s*minmax\(250px, auto\)\s+minmax\(160px, 1fr\)\s+minmax\(74px, auto\);/u);
  });

  it("uses the scope rail for compact background operation status", async () => {
    const app = await source("ui/src/App.tsx");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const component = await source("ui/src/components/OperationStatusButton.tsx");
    const styles = await source("ui/src/styles.css");
    const toolbar = app.match(/<div class="app-toolbar__group">([\s\S]*?)<\/div>/u)?.[1] ?? "";

    expect(app).toContain("backgroundJob={workingCopyBackgroundJob}");
    expect(switcher).toContain("<OperationStatusButton job={backgroundJob} onOpen={onOpenOperation} />");
    expect(toolbar).not.toContain("OperationStatusButton");
    expect(component).toContain("operationJobStatusPresentation(job.kind, job.state)");
    expect(component).toContain("aria-label={label}");
    expect(component).not.toContain("<span>");
    expect(styles).toMatch(/\.app-toolbar__operation-status\s*\{[\s\S]*position: absolute[\s\S]*right: calc\([\s\S]*width: var\(--control-height\)[\s\S]*height: var\(--control-height\)/u);
    expect(styles).toContain(".app-toolbar__operation-status--running { color: var(--color-accent); }");
    expect(styles).toContain(".app-toolbar__operation-status--succeeded { color: var(--color-success); }");
    expect(styles).toContain(".app-toolbar__operation-status--failed { color: var(--color-danger); }");
    expect(styles).toContain(".app-toolbar__operation-status--cancelled { color: var(--color-text-muted); }");
    expect(styles).toContain(".app-toolbar__operation-status--running .codicon-loading { animation: spin var(--spinner-animation-duration) linear infinite; }");
  });

  it("keeps empty sidebar summary filters on the regular font metrics", async () => {
    const styles = await source("ui/src/styles.css");

    expect(styles).toMatch(/\.status-summary__label,\s*\.kind-filter__label\s*\{[\s\S]*font-weight: var\(--font-weight-regular\)/u);
    expect(styles).toMatch(/\.status-summary__item\.status-summary__item--empty \.status-summary__label,[\s\S]*\.kind-filter__item\.kind-filter__item--empty \.kind-filter__label\s*\{[\s\S]*font-weight: var\(--font-weight-regular\)/u);
    expect(styles).toMatch(/\.status-summary__item\.status-summary__item--empty > strong,[\s\S]*\.kind-filter__item\.kind-filter__item--empty > strong\s*\{[\s\S]*font-weight: var\(--font-weight-regular\)/u);
    expect(styles).not.toMatch(/\[aria-pressed="true"\] \.(?:status-summary__label|kind-filter__label)[\s\S]*font-weight: var\(--font-weight-medium\)/u);
  });

  it("uses the change-summary header as an all-or-none toggle", async () => {
    const app = await source("ui/src/App.tsx");
    const sidebar = await source("ui/src/components/WorkspaceSidebar.tsx");
    const summary = await source("ui/src/lib/change-summary.ts");

    expect(app).toContain("const toggleAllChangeFilters");
    expect(app).toContain("allChangeSummaryFiltersSelected(current)");
    expect(sidebar).toContain('{allChangeFiltersSelected ? t("sidebar.none") : t("sidebar.all")}');
    expect(sidebar).toContain("onToggleAllChangeFilters");
    expect(summary).toContain('if (filters.size === 0) return false;');
  });

  it("aligns workspace and change-summary icons to one shared center line", async () => {
    const sidebar = await source("ui/src/components/WorkspaceSidebar.tsx");
    const styles = await source("ui/src/styles.css");

    expect(sidebar.match(/<NavigationIcon name=/gu)).toHaveLength(7);
    expect(styles).toMatch(/\.nav-item\s*\{[\s\S]*grid-template-columns: var\(--tree-inline-box-size\) minmax\(0, 1fr\) auto/u);
    expect(styles).toMatch(/\.nav-item__icon\s*\{[\s\S]*width: var\(--tree-inline-box-size\)[\s\S]*height: var\(--tree-inline-box-size\)[\s\S]*justify-content: center/u);
    expect(styles).toMatch(/\.status-summary__item\s*\{[\s\S]*grid-template-columns: var\(--tree-inline-box-size\) minmax\(0, 1fr\) auto/u);
    expect(styles).toMatch(/\.status-summary__icon\s*\{[\s\S]*width: var\(--tree-inline-box-size\)[\s\S]*height: var\(--tree-inline-box-size\)[\s\S]*justify-content: center/u);
  });

  it("keeps application menus text-first and reserves danger color for actual risk feedback", async () => {
    const primitives = await source("ui/src/components/primitives.tsx");
    const styles = await source("ui/src/styles.css");
    const app = await source("ui/src/App.tsx");

    expect(primitives).toContain("showIcon?: boolean");
    expect(primitives).toContain("action-menu--with-item-icons");
    expect(primitives).toContain("action-menu__item-icon");
    expect(primitives).toContain('class="action-menu__item-label"');
    expect(styles).toMatch(/\.action-menu__item\s*\{[\s\S]*display: block;[\s\S]*padding: 4px var\(--space-2\)/u);
    expect(styles).toContain("--action-menu-icon-rail-width: calc(var(--space-2) + var(--tree-inline-box-size) + var(--space-1))");
    expect(styles).toMatch(/\.action-menu--with-item-icons \.action-menu__item\s*\{[\s\S]*padding-left: var\(--action-menu-icon-rail-width\)/u);
    expect(styles).toMatch(/\.action-menu__item-icon\s*\{[\s\S]*width: var\(--tree-inline-box-size\)[\s\S]*position: absolute;[\s\S]*left: calc\(\(var\(--action-menu-icon-rail-width\) - var\(--tree-inline-box-size\)\) \/ 2\)[\s\S]*justify-content: center/u);
    expect(styles).toMatch(/\.action-menu__item-icon > \.codicon\s*\{[\s\S]*width: var\(--icon-size-md\)[\s\S]*line-height: 1/u);
    expect(styles).not.toMatch(/\.action-menu__item--danger\s*\{\s*color:/u);
    const iconItemIds = [
      "checkout-working-copy", "refresh-status", "update-working-copy", "delete-paths", "revert-paths", "open-conflict-editor", "show-operation-progress",
      "check-repository", "show-incoming-changes", "browse-repository", "branch-or-tag", "lock-files", "relocate-repository-root", "show-revision-log", "session-credentials", "about",
    ];
    const textOnlyItemIds = ["update-with-options", "cleanup-working-copy", "move-path", "rename-path", "switch-location", "resolve-conflicts", "merge-revisions", "blame", "properties", "patch", "unlock-files", "clear-session-credentials", "language-zh-CN", "language-en-US"];
    for (const id of iconItemIds) expect(app).toMatch(new RegExp(`id: "${id}"[^\\r\\n]*showIcon: true`, "u"));
    for (const id of textOnlyItemIds) expect(app).not.toMatch(new RegExp(`id: "${id}"[^\\r\\n]*showIcon: true`, "u"));
  });

  it("keeps major workspace dividers crisp while minor dividers stay quiet", async () => {
    const styles = await source("ui/src/styles.css");
    const repositoryToolsStyles = await source("ui/src/repository-tools.css");

    expect(styles).toContain("--color-divider-major: #464646");
    expect(styles).toContain("--color-divider-minor: var(--color-border-soft)");
    expect(0x46 / 0x30).toBeGreaterThanOrEqual(1.1);
    expect(styles).not.toContain("--workspace-top-region-height");
    expect(styles).not.toContain(".sidebar__heading");
    expect(styles).toMatch(/\.sidebar\s*\{[\s\S]*border-right: 1px solid var\(--color-divider-major\)/u);
    expect(styles).toMatch(/\.sidebar__section\s*\{[\s\S]*border-bottom: 1px solid var\(--color-divider-minor\)/u);
    expect(styles).toMatch(/\.panel-header\s*\{[\s\S]*flex: 0 0 var\(--panel-header-height\)[\s\S]*border-bottom: 1px solid var\(--color-divider-minor\)/u);
    expect(styles).toMatch(/\.panel-commandbar\s*\{[\s\S]*flex: 0 0 var\(--panel-commandbar-height\)[\s\S]*border-bottom: 1px solid var\(--color-divider-major\)/u);
    expect(repositoryToolsStyles).toMatch(/\.repository-tools__tabs\s*\{[\s\S]*flex: 0 0 var\(--panel-commandbar-height\)[\s\S]*border-bottom: 1px solid var\(--color-divider-major\)/u);
  });

  it("shows working-copy identity and read-only mode only in the global toolbar", async () => {
    const app = await source("ui/src/App.tsx");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const changes = await source("ui/src/components/ChangesView.tsx");
    const sidebar = await source("ui/src/components/WorkspaceSidebar.tsx");
    const styles = await source("ui/src/styles.css");

    expect(app).toContain("<WorkingCopySwitcher");
    expect(switcher).toContain('class="app-toolbar__scope working-copy-switcher"');
    expect(app).toContain('class="app-toolbar__mode"');
    expect(app).not.toContain("app-toolbar__revision");
    expect(app).not.toContain("app-menubar__mode");
    expect(changes).not.toContain("readonly-hint");
    expect(sidebar).not.toContain("sidebar__heading");
    expect(sidebar).not.toContain("repository-details");
    expect(styles).not.toContain(".readonly-hint");
  });

  it("keeps repository forms and their mode controls in one bounded content column", async () => {
    const repositoryToolsStyles = await source("ui/src/repository-tools.css");

    expect(repositoryToolsStyles).toContain("--repository-tools-form-max-width: 1120px");
    expect(repositoryToolsStyles).toContain("--repository-tools-revision-column-width: 160px");
    expect(repositoryToolsStyles).toMatch(/\.repository-tools__panel:not\(\.repository-tools__panel--flush\) > \.repository-tools__panel-heading\s*\{[\s\S]*width: min\(var\(--repository-tools-form-max-width\), 100%\)/u);
    expect(repositoryToolsStyles).toMatch(/\.repository-tools__form\s*\{[\s\S]*width: min\(var\(--repository-tools-form-max-width\), 100%\)[\s\S]*grid-template-columns: minmax\(220px, 0\.55fr\) minmax\(0, 1fr\)/u);
    expect(repositoryToolsStyles).toMatch(/\.repository-tools__form--branch\s*\{[\s\S]*grid-template-columns: minmax\(0, var\(--repository-tools-revision-column-width\)\) minmax\(0, 1fr\)/u);
  });
});
