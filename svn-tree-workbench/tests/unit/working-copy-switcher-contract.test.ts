import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: these assertions pin the reviewed component wiring,
// markup, and responsive styling; they do not execute switching. Operation-gate,
// activity, storage, and UI-state behavior have focused unit coverage.
describe("STATIC COUPLING REGISTRY: working-copy switcher UI wiring", () => {
  it("keeps the top identity as the one accessible switcher trigger", async () => {
    const app = await source("ui/src/App.tsx");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(app).toContain("<WorkingCopySwitcher");
    expect(switcher).toContain('class="working-copy-switcher__trigger"');
    expect(switcher).toContain('aria-haspopup="dialog"');
    expect(switcher).toContain("aria-expanded={open}");
    expect(switcher).toContain('role="dialog"');
    expect(switcher).toContain('aria-label={t("workingCopy.dialog")}');
    expect(switcher).toContain("activeTitle(session, activeEntry)");
    expect(switcher).toContain("entry.scopePath");
    expect(switcher).toContain("entry.repositoryUrl");
  });

  it("hands tokens off only through session storage and a full reload", async () => {
    const app = await source("ui/src/App.tsx");
    const api = await source("ui/src/api.ts");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(app).toMatch(
      /workingCopyHandoffPermitIsCurrent\(permit, dirtyEpoch\.current\)[\s\S]*writeSessionToken\(nextToken\);\s*conflictDirty\.current = false;\s*repositoryToolsDirty\.current = false;\s*window\.location\.reload\(\);/u,
    );
    expect(api).toContain('const SESSION_TOKEN_STORAGE_KEY = "svn-tree-workbench:session-token"');
    expect(api).toContain("window.sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, token)");
    expect(switcher).toMatch(/if \(result\.cancelled\) \{\s*await loadEntries\(\);\s*restoreFocus\?\.\(\);\s*return;\s*\}/u);
    expect(switcher).toMatch(/if \(result\.token\) \{[\s\S]*canSwitch\(permit\)[\s\S]*onAdoptSession\(result\.token, revalidatedPermit\)/u);
    expect(switcher).toContain("rememberHandoffWarning(result.session.sessionId, result.workbenchWarning)");
    expect(switcher).toContain("rememberHandoffWarning(result.session.sessionId, undefined)");
    expect(app).toContain("handoffWarningStorageKey(nextSession.sessionId)");
    expect(switcher).not.toContain("localStorage");
    expect(switcher).not.toMatch(/#token=/u);
  });

  it("does not discard conflict-dirty state when a picker or activation is cancelled", async () => {
    const app = await source("ui/src/App.tsx");
    const conflictEditor = await source("ui/src/components/ConflictEditor.tsx");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const switchGuard = app.match(
      /const canSwitchWorkingCopy = useCallback\([\s\S]*?\n  const adoptWorkingCopySession/u,
    )?.[0] ?? "";

    expect(switchGuard).not.toBe("");
    expect(app).toContain("requestWorkingCopyHandoffPermit({");
    expect(app).toContain("readDirtyEpoch: () => dirtyEpoch.current");
    expect(app).toContain("hasProtectedDraft: () => conflictDirty.current || repositoryToolsDirty.current");
    expect(switchGuard).not.toContain("conflictDirty.current = false");
    expect(switchGuard).not.toContain("repositoryToolsDirty.current = false");
    expect(switcher).toContain("previousPermit?: WorkingCopyHandoffPermit");
    expect(switcher.match(/const permit = await canSwitch\(\)/gu)).toHaveLength(2);
    expect(switcher.match(/const revalidatedPermit = await canSwitch\(permit\)/gu)).toHaveLength(2);
    expect(switcher.match(/await withExclusiveOperationLease\(lease, finishBusy/gu)).toHaveLength(2);
    expect(conflictEditor.match(/onDirtyChange\(true, true\)/gu)).toHaveLength(3);
    expect(conflictEditor).toMatch(
      /const changeAcknowledgement[\s\S]*?draftVersion\.current \+= 1;\s*onDirtyChange\(true, true\);/u,
    );
    expect(app).not.toContain("window.confirm");
    expect(conflictEditor).not.toContain("window.confirm");
    expect(app).toMatch(/const adoptWorkingCopySession[\s\S]*window\.location\.reload\(\)/u);
  });

  it("restores the manager without retaining handoff state when final adoption is stale", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const pickerHandoff = switcher.match(
      /const adoptSelection = useCallback\([\s\S]*?\n  const activate = useCallback/u,
    )?.[0] ?? "";
    const activationHandoff = switcher.match(
      /const activate = useCallback\([\s\S]*?\n  const updateEntry = useCallback/u,
    )?.[0] ?? "";

    expect(pickerHandoff).toMatch(
      /if \(!onAdoptSession\(result\.token, revalidatedPermit\)\) \{\s*rememberHandoffWarning\(result\.session\.sessionId, undefined\);\s*await loadEntries\(\);\s*restoreFocus\?\.\(\);/u,
    );
    expect(activationHandoff).toMatch(
      /if \(!onAdoptSession\(result\.token, revalidatedPermit\)\) \{\s*rememberHandoffWarning\(result\.session\.sessionId, undefined\);\s*await loadEntries\(\);\s*focusEntry\(entry\.id\);/u,
    );
    expect(activationHandoff.match(/await loadEntries\(\);\s*focusEntry\(entry\.id\);/gu)).toHaveLength(4);
  });

  it("keeps an application modal above the manager without closing its focus origin", async () => {
    const [switcher, discard, dialogKeyboard, styles] = await Promise.all([
      source("ui/src/components/WorkingCopySwitcher.tsx"),
      source("ui/src/components/DiscardChangesDialog.tsx"),
      source("ui/src/lib/use-dialog-keyboard.ts"),
      source("ui/src/styles.css"),
    ]);

    expect(switcher).toMatch(/const close = \(event: PointerEvent\) => \{\s*if \(event\.defaultPrevented\) return;/u);
    expect(switcher).toContain("const dialogReference = useDialogKeyboard(closeSwitcher, open)");
    expect(switcher).not.toContain('document.addEventListener("keydown"');
    expect(discard).toContain("onPointerDown={(event) => event.stopPropagation()}");
    expect(dialogKeyboard).toMatch(/event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*onEscapeReference\.current\(\);/u);
    expect(styles).toMatch(/\.modal-backdrop \{[\s\S]*?z-index: 90;/u);
    expect(styles).toMatch(/\.working-copy-switcher__popover \{[\s\S]*?z-index: 70;/u);
  });

  it("traps focus only while open, starts on Close, and restores the trigger after Escape", async () => {
    const [switcher, dialogKeyboard] = await Promise.all([
      source("ui/src/components/WorkingCopySwitcher.tsx"),
      source("ui/src/lib/use-dialog-keyboard.ts"),
    ]);

    expect(switcher).toContain('import { useDialogKeyboard } from "../lib/use-dialog-keyboard"');
    expect(switcher).toContain("const dialogReference = useDialogKeyboard(closeSwitcher, open)");
    expect(switcher).toMatch(
      /<section\s+ref=\{dialogReference\}[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?tabIndex=\{-1\}/u,
    );
    expect(switcher).toMatch(
      /<IconButton\s+data-dialog-initial-focus\s+data-testid="working-copy-switcher-close"\s+icon="close"\s+label=\{t\("workingCopy\.close"\)\}\s+onClick=\{closeSwitcher\}/u,
    );
    expect(dialogKeyboard).toContain("export function useDialogKeyboard(onEscape: () => void, active = true)");
    expect(dialogKeyboard).toMatch(/useEffect\(\(\) => \{\s*if \(!active\) return;/u);
    expect(dialogKeyboard).toContain("const target = selectDialogTabTarget(dialog, candidates(), activeElement, event.shiftKey)");
    expect(dialogKeyboard).toMatch(
      /if \(event\.key === "Escape"\) \{[\s\S]*?onEscapeReference\.current\(\);/u,
    );
    expect(dialogKeyboard).toContain("if (shouldRestoreDialogFocus(dialog, activeDialog)) previousFocus?.focus()");
    expect(dialogKeyboard).toMatch(/\}, \[active\]\);/u);
  });

  it("cancels native pickers when the manager closes and serializes mutations", async () => {
    const api = await source("ui/src/api.ts");
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(api).toMatch(/selectWorkingCopy\(locale: Locale = documentLocale\(\), signal\?: AbortSignal\)[\s\S]*JSON\.stringify\(\{ locale \}\)[\s\S]*signal,/u);
    expect(api).toMatch(/relinkWorkingCopy\(id: string, signal\?: AbortSignal\)[\s\S]*signal,/u);
    expect(switcher).toContain("const pickerRequest = useRef<AbortController>()");
    expect(switcher).toContain("pickerRequest.current?.abort()");
    expect(switcher).toContain("const operationGate = useRef(new ExclusiveOperationGate())");
    expect(switcher).toContain("const lease = operationGate.current.acquire(key)");
    expect(switcher).toContain("operationGate.current.release(lease)");
    expect(switcher).toContain("if (controller?.signal.aborted) return");
    expect(switcher).toContain("api.selectWorkingCopy(locale, signal)");
  });

  it("keeps destructive manager actions explicit and unavailable for the active copy", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(switcher).toContain("const destructiveDisabled = active || isWorkingCopyActivityActive(entry) || locked");
    expect(switcher).toContain('class="working-copy-switcher__secondary-actions"');
    expect(switcher).toContain('icon="ellipsis"');
    expect(switcher).toContain('label={t("workingCopy.manage", { name: entry.label })}');
    expect(switcher).toContain("aria-expanded={expandedActionsId === entry.id}");
    expect(switcher).toContain('t("workingCopy.relink")');
    expect(switcher).toContain("setConfirmForgetId(entry.id)");
    expect(switcher).toContain('t("workingCopy.filesStay")');
    expect(switcher).toContain("disabled={destructiveDisabled}");
    expect(switcher).toContain("metadataUnavailable");
  });

  it("invalidates stale list requests around mutations and restores keyboard focus", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(switcher).toContain("listGeneration.current += 1");
    expect(switcher).toContain("invalidateListRequest()");
    expect(switcher).toContain("if (listGeneration.current !== generation) return");
    expect(switcher).toMatch(/await api\.updateWorkingCopy[\s\S]*await loadEntries\(\)/u);
    expect(switcher).toMatch(/await api\.forgetWorkingCopy[\s\S]*await loadEntries\(\)/u);
    expect(switcher).toContain('aria-disabled={active || locked || metadataUnavailable}');
    expect(switcher).toContain('class="sr-only"');
    expect(switcher).toContain("focusEntryActions(entry.id)");
    expect(switcher).toContain("focusForgetConfirmation(entry.id)");
    expect(switcher).toContain("triggerReference.current?.focus()");
    expect(switcher).toMatch(/catch \(actionError\)[\s\S]*await loadEntries\(\);[\s\S]*setError\(message\)/u);
  });

  it("namespaces background operation handoff state per working copy", async () => {
    const app = await source("ui/src/App.tsx");
    const storageKeys = await source("ui/src/lib/storage-keys.ts");

    expect(storageKeys).toContain("export function scopedSessionStorageKey");
    expect(storageKeys).toContain("if (!normalizedScope) throw new Error");
    expect(storageKeys).toContain("return `${baseKey}:${normalizedScope}`");
    expect(app).toContain("const nextStorageScope = nextSession.workingCopyId ?? nextSession.sessionId");
    expect(app).toContain("scopedSessionStorageKey(ACTIVE_JOB_STORAGE_KEY, nextStorageScope)");
    expect(app).toContain("scopedSessionStorageKey(INLINE_RESOLVE_STORAGE_KEY, nextStorageScope)");
    expect(app).toContain("sessionStorageScope.current = nextStorageScope");
  });

  it("refreshes activity silently without overlapping manager mutations", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");

    expect(switcher).toContain("shouldPollWorkingCopyActivity(open, entries)");
    expect(switcher).toContain("if (!pollActivity || busyKey) return");
    expect(switcher).toContain("await loadEntries({ silent: true })");
    expect(switcher).toContain("if (silent && listRequest.current) return");
    expect(switcher).toContain("window.setTimeout(poll, WORKING_COPY_ACTIVITY_POLL_INTERVAL_MS)");
    expect(switcher).toContain("window.clearTimeout(timer)");
    expect(switcher).toMatch(/if \(!silent\) \{\s*setLoading\(true\);\s*setError\(undefined\);/u);
    expect(switcher).toMatch(/catch \(loadError\)[\s\S]*if \(!silent\) \{\s*setError/u);
  });

  it("keeps activity on its working-copy row instead of the current scope trigger", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const styles = await source("ui/src/styles.css");

    expect(switcher).not.toContain("aggregateOtherWorkingCopyActivity");
    expect(switcher).not.toContain("acknowledgedActivityIds");
    expect(switcher).toContain('class="working-copy-switcher__activity-label"');
    expect(switcher).toContain('<Icon name="chevron-down" />');
    expect(styles).not.toContain(".working-copy-switcher__aggregate-activity");
  });

  it("uses a check without a bracket for the active copy and no folder glyph for inactive rows", async () => {
    const switcher = await source("ui/src/components/WorkingCopySwitcher.tsx");
    const styles = await source("ui/src/styles.css");

    expect(switcher).toContain('{active ? <Icon name="check" /> : null}');
    expect(switcher).not.toContain('name={active ? "check" : "working-copy"}');
    expect(styles).not.toMatch(/\.working-copy-switcher__entry--active\s*\{\s*box-shadow:/u);
    expect(styles).toMatch(/\.working-copy-switcher__entry-state\s*\{\s*width: 28px;/u);
  });

  it("keeps the compact manager inside the viewport without moving actions onto a second row", async () => {
    const styles = await source("ui/src/styles.css");

    expect(styles).toMatch(/@media \(max-width: 520px\)[\s\S]*\.working-copy-switcher__popover \{[\s\S]*position: fixed;[\s\S]*right: 12px;[\s\S]*left: 12px;/u);
    expect(styles).not.toMatch(/@media \(max-width: 520px\)[\s\S]*\.working-copy-switcher__entry \{ grid-template-columns: minmax\(0, 1fr\); \}/u);
    expect(styles).toContain("@media (prefers-reduced-motion: reduce)");
  });
});
