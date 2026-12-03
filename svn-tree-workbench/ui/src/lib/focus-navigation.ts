const tabbableSelector = [
  'a[href]:not([tabindex="-1"])',
  'area[href]:not([tabindex="-1"])',
  'button:not(:disabled):not([tabindex="-1"])',
  'input:not([type="hidden"]):not(:disabled):not([tabindex="-1"])',
  'select:not(:disabled):not([tabindex="-1"])',
  'textarea:not(:disabled):not([tabindex="-1"])',
  'iframe:not([tabindex="-1"])',
  'object:not([tabindex="-1"])',
  'embed:not([tabindex="-1"])',
  'summary:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not(:disabled)',
].join(", ");

type VisibilityReader = (element: HTMLElement) => string;

export type FocusEdge = "first" | "last";

export function findFocusTargetAtEdge<T>(
  candidates: readonly T[],
  edge: FocusEdge,
): T | undefined {
  return edge === "last"
    ? candidates[candidates.length - 1]
    : candidates[0];
}

export function findAdjacentTabbableElement(
  anchor: HTMLElement,
  excludedContainer: HTMLElement,
  backwards: boolean,
  candidates: readonly HTMLElement[] = Array.from(
    document.querySelectorAll<HTMLElement>(tabbableSelector),
  ),
  readVisibility: VisibilityReader = (element) => window.getComputedStyle(element).visibility,
): HTMLElement | undefined {
  const tabbableElements = [...candidates].filter((element) => {
    const visibility = readVisibility(element);
    return element.getClientRects().length > 0
      && visibility !== "hidden"
      && visibility !== "collapse"
      && element.tabIndex >= 0
      && !element.matches(':disabled, [tabindex="-1"]')
      && !element.closest("[inert]")
      && (!excludedContainer.contains(element) || element === anchor);
  });
  const anchorIndex = tabbableElements.indexOf(anchor);
  if (anchorIndex < 0) return undefined;
  return tabbableElements[anchorIndex + (backwards ? -1 : 1)];
}

export function findAdjacentDialogTabbableElement(
  anchor: HTMLElement,
  dialog: HTMLElement,
  excludedContainer: HTMLElement,
  backwards: boolean,
  candidates: readonly HTMLElement[] = Array.from(
    dialog.querySelectorAll<HTMLElement>(tabbableSelector),
  ),
  readVisibility: VisibilityReader = (element) => window.getComputedStyle(element).visibility,
): HTMLElement | undefined {
  return findAdjacentTabbableElement(
    anchor,
    excludedContainer,
    backwards,
    candidates.filter((element) => dialog.contains(element)),
    readVisibility,
  );
}
