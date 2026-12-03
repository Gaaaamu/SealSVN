import { useEffect, useRef } from "preact/hooks";
import { registerFeedbackHost } from "./dialog-feedback-host.js";

export const DIALOG_FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "input:not(:disabled)",
  "textarea:not(:disabled)",
  "select:not(:disabled)",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");
export const DIALOG_INITIAL_FOCUS_SELECTOR = "[data-dialog-initial-focus]";
const MODAL_DIALOG_SELECTOR = [
  '[role="dialog"][aria-modal="true"]',
  '[role="alertdialog"][aria-modal="true"]',
].join(", ");

type FocusCandidate = {
  matches: (selectors: string) => boolean;
};

export type DialogFocusEdge = "preferred" | "first" | "last";

export function selectDialogFocusTarget<T extends FocusCandidate>(
  root: T,
  candidates: readonly T[],
  edge: DialogFocusEdge = "preferred",
): T {
  const focusable = candidates.filter((candidate) => candidate.matches(DIALOG_FOCUSABLE_SELECTOR));
  if (edge === "last") return focusable.at(-1) ?? root;
  if (edge === "first") return focusable[0] ?? root;
  return focusable.find((candidate) => candidate.matches(DIALOG_INITIAL_FOCUS_SELECTOR))
    ?? focusable[0]
    ?? root;
}

export function selectDialogTabTarget<T extends FocusCandidate>(
  root: T,
  candidates: readonly T[],
  activeElement: T | null,
  shiftKey: boolean,
): T | undefined {
  const focusable = candidates.filter((candidate) => candidate.matches(DIALOG_FOCUSABLE_SELECTOR));
  if (!focusable.length) return root;
  const first = focusable[0]!;
  const last = focusable.at(-1)!;
  if (activeElement === root) return shiftKey ? last : first;
  if (shiftKey && activeElement === first) return last;
  if (!shiftKey && activeElement === last) return first;
  return undefined;
}

export function selectDialogReconciliationTarget<T extends FocusCandidate>({
  root,
  candidates,
  activeElement,
  activeWithinDialog,
  lastFocusWithinDialog,
  rootFallbackActive,
  topmost,
}: {
  root: T;
  candidates: readonly T[];
  activeElement: T | null;
  activeWithinDialog: boolean;
  lastFocusWithinDialog: T | undefined;
  rootFallbackActive: boolean;
  topmost: boolean;
}): T | undefined {
  if (!topmost) return undefined;
  if (activeElement === root) {
    if (!rootFallbackActive) return undefined;
    const target = selectDialogFocusTarget(root, candidates);
    return target === root ? undefined : target;
  }
  if (
    activeWithinDialog
    && activeElement
    && !activeElement.matches(DIALOG_FOCUSABLE_SELECTOR)
  ) {
    return root;
  }
  if (
    !activeWithinDialog
    && lastFocusWithinDialog
    && lastFocusWithinDialog !== root
    && !lastFocusWithinDialog.matches(DIALOG_FOCUSABLE_SELECTOR)
  ) {
    return root;
  }
  return undefined;
}

export function shouldRestoreDialogFocus<T>(dialog: T, activeDialog: T | null): boolean {
  return !activeDialog || activeDialog === dialog;
}

function belongsToDialog(element: HTMLElement, dialog: HTMLElement): boolean {
  return element.closest(MODAL_DIALOG_SELECTOR) === dialog;
}

function focusCandidates(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(
    `${DIALOG_INITIAL_FOCUS_SELECTOR}, ${DIALOG_FOCUSABLE_SELECTOR}`,
  )).filter((element) => belongsToDialog(element, dialog));
}

function isTopmostModalDialog(dialog: HTMLElement): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>(MODAL_DIALOG_SELECTOR);
  return dialogs.item(dialogs.length - 1) === dialog;
}

export function useDialogKeyboard(onEscape: () => void, active = true) {
  const dialogReference = useRef<HTMLElement>(null);
  const onEscapeReference = useRef(onEscape);
  onEscapeReference.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const dialog = dialogReference.current;
    if (!dialog) return;
    const unregisterFeedbackHost = registerFeedbackHost(dialog);
    let rootFallbackActive = false;
    let lastFocusWithinDialog: HTMLElement | undefined;

    const candidates = () => focusCandidates(dialog);
    const focusRoot = () => {
      rootFallbackActive = true;
      lastFocusWithinDialog = dialog;
      dialog.focus();
    };
    const focusTarget = (edge: DialogFocusEdge) => {
      const target = selectDialogFocusTarget(dialog, candidates(), edge);
      if (target === dialog) {
        focusRoot();
        return;
      }
      rootFallbackActive = false;
      lastFocusWithinDialog = target;
      target.focus();
    };
    const handleFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !belongsToDialog(event.target, dialog)) return;
      lastFocusWithinDialog = event.target;
      if (event.target !== dialog) rootFallbackActive = false;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || !isTopmostModalDialog(dialog)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onEscapeReference.current();
        return;
      }
      if (event.key !== "Tab") return;
      const activeElement = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      const target = selectDialogTabTarget(dialog, candidates(), activeElement, event.shiftKey);
      if (target) {
        event.preventDefault();
        if (target === dialog) {
          focusRoot();
        } else {
          rootFallbackActive = false;
          lastFocusWithinDialog = target;
          target.focus();
        }
      }
    };
    const reconcileFocus = () => {
      const activeElement = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
      const activeWithinDialog = Boolean(activeElement && belongsToDialog(activeElement, dialog));
      if (activeWithinDialog && activeElement) lastFocusWithinDialog = activeElement;
      const target = selectDialogReconciliationTarget({
        root: dialog,
        candidates: candidates(),
        activeElement,
        activeWithinDialog,
        lastFocusWithinDialog,
        rootFallbackActive,
        topmost: isTopmostModalDialog(dialog),
      });
      if (target === dialog) {
        focusRoot();
      } else if (target) {
        rootFallbackActive = false;
        lastFocusWithinDialog = target;
        target.focus();
      }
    };
    const observer = new MutationObserver(reconcileFocus);

    dialog.addEventListener("focusin", handleFocusIn);
    dialog.addEventListener("keydown", handleKeyDown);
    observer.observe(dialog, {
      attributes: true,
      attributeFilter: ["aria-hidden", "disabled", "hidden", "tabindex"],
      childList: true,
      subtree: true,
    });
    if (isTopmostModalDialog(dialog)) focusTarget("preferred");
    return () => {
      unregisterFeedbackHost();
      observer.disconnect();
      dialog.removeEventListener("focusin", handleFocusIn);
      dialog.removeEventListener("keydown", handleKeyDown);
      const activeDialog = document.activeElement instanceof HTMLElement
        ? document.activeElement.closest(MODAL_DIALOG_SELECTOR)
        : null;
      if (shouldRestoreDialogFocus(dialog, activeDialog)) previousFocus?.focus();
    };
  }, [active]);
  return dialogReference;
}
