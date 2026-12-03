import { describe, expect, it } from "vitest";
import {
  DIALOG_FOCUSABLE_SELECTOR,
  DIALOG_INITIAL_FOCUS_SELECTOR,
  selectDialogFocusTarget,
  selectDialogReconciliationTarget,
  selectDialogTabTarget,
  shouldRestoreDialogFocus,
} from "../../ui/src/lib/use-dialog-keyboard.js";

interface FakeFocusCandidate {
  id: string;
  focusable: boolean;
  initial?: boolean;
  matches: (selector: string) => boolean;
}

function candidate(id: string, focusable: boolean, initial = false): FakeFocusCandidate {
  return {
    id,
    focusable,
    initial,
    matches(selector) {
      if (selector === DIALOG_FOCUSABLE_SELECTOR) return this.focusable;
      if (selector === DIALOG_INITIAL_FOCUS_SELECTOR) return Boolean(this.initial);
      return false;
    },
  };
}

describe("dialog keyboard focus selector", () => {
  it("includes native details summaries in the modal focus loop", () => {
    const selectors = DIALOG_FOCUSABLE_SELECTOR.split(",").map((selector) => selector.trim());

    expect(selectors).toContain("summary");
    expect(selectors).toContain("button:not(:disabled)");
    expect(selectors).toContain('[tabindex]:not([tabindex="-1"])');
  });

  it("lets a dialog prioritize its primary safe action over low-frequency details", () => {
    expect(DIALOG_INITIAL_FOCUS_SELECTOR).toBe("[data-dialog-initial-focus]");
  });

  it("ignores a disabled initial target and falls back through enabled controls to the root", () => {
    const root = candidate("root", false);
    const disabledInitial = candidate("disabled-initial", false, true);
    const firstEnabled = candidate("first-enabled", true);

    expect(selectDialogFocusTarget(root, [disabledInitial, firstEnabled])).toBe(firstEnabled);
    expect(selectDialogFocusTarget(root, [disabledInitial])).toBe(root);
  });

  it("moves Tab from the root to the requested edge and keeps an empty dialog on its root", () => {
    const root = candidate("root", false);
    const first = candidate("first", true);
    const last = candidate("last", true);

    expect(selectDialogTabTarget(root, [first, last], root, false)).toBe(first);
    expect(selectDialogTabTarget(root, [first, last], root, true)).toBe(last);
    expect(selectDialogTabTarget(root, [], root, false)).toBe(root);
  });

  it("wraps only at the focus-loop edges", () => {
    const root = candidate("root", false);
    const first = candidate("first", true);
    const middle = candidate("middle", true);
    const last = candidate("last", true);
    const controls = [first, middle, last];

    expect(selectDialogTabTarget(root, controls, first, true)).toBe(last);
    expect(selectDialogTabTarget(root, controls, last, false)).toBe(first);
    expect(selectDialogTabTarget(root, controls, middle, false)).toBeUndefined();
  });

  it("moves a disabled active control to the root and returns from the root after unlock", () => {
    const root = candidate("root", false);
    const initial = candidate("initial", true, true);
    const disabledActive = candidate("disabled-active", false);

    expect(selectDialogReconciliationTarget({
      root,
      candidates: [initial, disabledActive],
      activeElement: disabledActive,
      activeWithinDialog: true,
      lastFocusWithinDialog: disabledActive,
      rootFallbackActive: false,
      topmost: true,
    })).toBe(root);
    expect(selectDialogReconciliationTarget({
      root,
      candidates: [initial],
      activeElement: root,
      activeWithinDialog: true,
      lastFocusWithinDialog: root,
      rootFallbackActive: true,
      topmost: true,
    })).toBe(initial);
  });

  it("does not reconcile an underlying dialog while a stacked dialog is topmost", () => {
    const root = candidate("underlying-root", false);
    const disabledActive = candidate("disabled-active", false);

    expect(selectDialogReconciliationTarget({
      root,
      candidates: [],
      activeElement: disabledActive,
      activeWithinDialog: true,
      lastFocusWithinDialog: disabledActive,
      rootFallbackActive: false,
      topmost: false,
    })).toBeUndefined();
  });

  it("does not restore underlying focus while a stacked child dialog still owns focus", () => {
    const parentDialog = candidate("parent", false);
    const childDialog = candidate("child", false);

    expect(shouldRestoreDialogFocus(parentDialog, childDialog)).toBe(false);
    expect(shouldRestoreDialogFocus(childDialog, childDialog)).toBe(true);
    expect(shouldRestoreDialogFocus(parentDialog, null)).toBe(true);
  });
});
