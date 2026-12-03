import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

// STATIC COUPLING REGISTRY: these checks pin reviewed roles, names, and component
// hookups. They are not keyboard-runtime coverage; dialog-keyboard units and the
// documented browser acceptance exercise the corresponding behavior.
describe("STATIC COUPLING REGISTRY: UI accessibility wiring", () => {
  it("keeps Commit and Add confirmation inside the shared dialog keyboard behavior", async () => {
    const confirmation = await source("ui/src/components/ConfirmDialog.tsx");

    expect(confirmation).toContain('import { useDialogKeyboard } from "../lib/use-dialog-keyboard"');
    expect(confirmation).toMatch(/useDialogKeyboard\(\(\) => \{\s*if \(!busy\) onCancel\(\);/u);
    expect(confirmation).toContain("<section ref={dialogReference}");
    expect(confirmation).toContain("<Button data-dialog-initial-focus disabled={busy}");
  });

  it("keeps Escape disabled with Cancel while operation dialogs are busy", async () => {
    const operations = await source("ui/src/components/OperationDialogs.tsx");
    const guardedEscapeHandlers = operations.match(
      /useDialogKeyboard\(\(\) => \{\s*if \(!busy\) onCancel\(\);\s*\}(?:, active)?\)/gu,
    );

    expect(guardedEscapeHandlers).toHaveLength(2);
    expect(operations).toMatch(/<Button disabled=\{busy\} onClick=\{onCancel\}>\{t\("common\.cancel"\)\}<\/Button>/gu);
  });

  it("keeps discard confirmation accessible and initially focused on the safe action", async () => {
    const discard = await source("ui/src/components/DiscardChangesDialog.tsx");

    expect(discard).toContain('import { useDialogKeyboard } from "../lib/use-dialog-keyboard"');
    expect(discard).toContain("useDialogKeyboard(onKeepEditing)");
    expect(discard).toContain('role="alertdialog"');
    expect(discard).toContain('aria-modal="true"');
    expect(discard).toContain('aria-labelledby="discard-changes-title"');
    expect(discard).toContain('aria-describedby="discard-changes-description"');
    expect(discard).toMatch(/<Button type="button" data-dialog-initial-focus onClick=\{onKeepEditing\}>/u);
    expect(discard).toMatch(/<Button type="button" tone="danger" icon="discard" onClick=\{onDiscard\}>/u);
  });

  it("keeps every modal root programmatically focusable for all-disabled fallback", async () => {
    const [confirmation, credentials, conflicts, discard, operations, progress] = await Promise.all([
      source("ui/src/components/ConfirmDialog.tsx"),
      source("ui/src/components/CredentialDialog.tsx"),
      source("ui/src/components/ConflictEditor.tsx"),
      source("ui/src/components/DiscardChangesDialog.tsx"),
      source("ui/src/components/OperationDialogs.tsx"),
      source("ui/src/components/OperationProgressDialog.tsx"),
    ]);

    expect(confirmation).toMatch(/role="dialog"[^>]*tabIndex=\{-1\}/u);
    expect(credentials).toMatch(/role="dialog"[^>]*tabIndex=\{-1\}/u);
    expect(conflicts).toMatch(/role="dialog"[^>]*tabIndex=\{-1\}/u);
    expect(discard).toMatch(/role="alertdialog"[\s\S]*?tabIndex=\{-1\}/u);
    expect(operations.match(/role="dialog"[^>]*tabIndex=\{-1\}/gu)).toHaveLength(3);
    expect(progress).toMatch(/role="dialog"[\s\S]*?tabIndex=\{-1\}/u);
  });

  it("observes modal focusability changes without stealing focus from a stacked dialog", async () => {
    const keyboard = await source("ui/src/lib/use-dialog-keyboard.ts");

    expect(keyboard).toContain("const observer = new MutationObserver(reconcileFocus)");
    expect(keyboard).toContain('attributeFilter: ["aria-hidden", "disabled", "hidden", "tabindex"]');
    expect(keyboard).toContain("topmost: isTopmostModalDialog(dialog)");
    expect(keyboard).toContain("shouldRestoreDialogFocus(dialog, activeDialog)");
  });

  it("uses native disclosure controls without claiming an unimplemented ARIA tree keyboard model", async () => {
    const [tree, incoming] = await Promise.all([
      source("ui/src/components/VirtualTree.tsx"),
      source("ui/src/components/IncomingChangesView.tsx"),
    ]);

    expect(tree).not.toContain('role="tree"');
    expect(tree).not.toContain('role="treeitem"');
    expect(tree).toContain("aria-expanded={directory ? expanded.has(node.id) : undefined}");
    expect(incoming).not.toContain('role="tree"');
    expect(incoming).not.toContain('role="treeitem"');
    expect(incoming).toContain("aria-expanded={!isCollapsed}");
  });

  it("does not expose an inert name button when a tree is neither selectable nor activatable", async () => {
    const tree = await source("ui/src/components/VirtualTree.tsx");

    expect(tree).toMatch(
      /const nameInteractive = Boolean\(\s*node\.status && \(selectable \|\| \(!directory && onActivateFile\)\),\s*\);/u,
    );
    expect(tree).toContain("{nameInteractive ? (");
    expect(tree).toContain('<button\n                  class="tree-row__name"');
    expect(tree).toContain('<span class="tree-row__name" title={label}>');
  });

  it("uses native pressed buttons for revision selection without claiming a listbox keyboard model", async () => {
    const log = await source("ui/src/components/LogView.tsx");

    expect(log).toContain('<div class="log-list" role="group" aria-label={t("log.revisions")}>');
    expect(log).toMatch(
      /<button\s+type="button"\s+class=\{`log-row[\s\S]*?aria-pressed=\{selectedRevision === entry\.revision\}/u,
    );
    expect(log).not.toContain('role="listbox"');
    expect(log).not.toContain('role="option"');
    expect(log).not.toContain("aria-selected={selectedRevision === entry.revision}");
  });

  it("moves ActionMenu Tab focus relative to the trigger before closing", async () => {
    const primitives = await source("ui/src/components/primitives.tsx");
    const tabBranch = primitives.match(
      /if \(event\.key === "Tab"\) \{[\s\S]*?\n    \}/u,
    )?.[0] ?? "";

    expect(tabBranch).toContain("event.preventDefault()");
    expect(tabBranch).toContain(
      "findAdjacentTabbableElement(trigger, menu, event.shiftKey)",
    );
    expect(tabBranch).toMatch(
      /setOpen\(false\);\s*\(adjacentElement \?\? trigger\)\?\.focus\(\);/u,
    );
  });

  it("opens ActionMenu from the keyboard-requested edge", async () => {
    const primitives = await source("ui/src/components/primitives.tsx");

    expect(primitives).toContain('const openingFocusEdge = useRef<FocusEdge>("first")');
    expect(primitives).toContain(
      'openingFocusEdge.current = event.key === "ArrowUp" ? "last" : "first"',
    );
    expect(primitives).toContain(
      "findFocusTargetAtEdge(enabledItems, openingFocusEdge.current)?.focus()",
    );
    expect(primitives).toMatch(
      /onClick=\{\(\) => setOpen\(\(value\) => \{\s*if \(!value\) openingFocusEdge\.current = "first";/u,
    );
  });

  it("names each ActionMenu popup from its visible trigger label", async () => {
    const primitives = await source("ui/src/components/primitives.tsx");

    expect(primitives).toMatch(/class=\{`action-menu__popover[\s\S]*?role="menu"\s+aria-label=\{label\}/u);
  });

  it("uses the documented heading scale and property icon semantics", async () => {
    const [styles, operations] = await Promise.all([
      source("ui/src/styles.css"),
      source("ui/src/components/OperationDialogs.tsx"),
    ]);

    expect(styles).toMatch(/\.launch-state h1\s*\{[^}]*font-size: var\(--font-size-heading\)/u);
    expect(styles).toMatch(/\.checkout-launcher h1\s*\{[^}]*font-size: var\(--font-size-heading\)/u);
    expect(styles).toMatch(/\.modal__header h2\s*\{[^}]*font-size: var\(--font-size-heading\)/u);
    expect(operations).toContain('"property-set": { title: "operationForm.meta.propertySet.title", icon: "properties"');
    expect(operations).not.toContain('"property-set": { title: "operationForm.meta.propertySet.title", icon: "settings"');
  });
});
