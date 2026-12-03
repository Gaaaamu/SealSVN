import type { ResizeObserverConstructor } from "./virtual-viewport.js";

// The floor fits the message label, five 13px/1.35 text lines and the
// action row below. Compact layouts reserve more room when actions wrap.
export const COMMIT_COMPOSER_MIN_HEIGHT = 176;
export const COMMIT_COMPOSER_DEFAULT_HEIGHT = 196;
export const COMMIT_COMPOSER_MAX_HEIGHT = 360;
export const COMMIT_COMPOSER_MAX_PANEL_SHARE = 0.65;

export function maximumCommitComposerHeight(panelHeight: number): number {
  if (!Number.isFinite(panelHeight)) return COMMIT_COMPOSER_MAX_HEIGHT;
  return Math.min(
    COMMIT_COMPOSER_MAX_HEIGHT,
    Math.max(
      COMMIT_COMPOSER_MIN_HEIGHT,
      Math.floor(Math.max(panelHeight, 0) * COMMIT_COMPOSER_MAX_PANEL_SHARE),
    ),
  );
}

export function clampCommitComposerHeight(
  value: number,
  maximum = COMMIT_COMPOSER_MAX_HEIGHT,
): number {
  const candidate = Number.isFinite(value) ? value : COMMIT_COMPOSER_DEFAULT_HEIGHT;
  const boundedMaximum = Number.isFinite(maximum)
    ? Math.min(
      COMMIT_COMPOSER_MAX_HEIGHT,
      Math.max(COMMIT_COMPOSER_MIN_HEIGHT, maximum),
    )
    : COMMIT_COMPOSER_MAX_HEIGHT;
  return Math.min(boundedMaximum, Math.max(COMMIT_COMPOSER_MIN_HEIGHT, candidate));
}

export function normalizeStoredCommitComposerHeight(value: unknown): number {
  // A stored preference below the usable floor predates the line-based floor;
  // migrate it to the new default instead of clamping it back to barely usable.
  if (typeof value === "number" && Number.isFinite(value) && value < COMMIT_COMPOSER_MIN_HEIGHT) {
    return COMMIT_COMPOSER_DEFAULT_HEIGHT;
  }
  return Math.round(clampCommitComposerHeight(
    typeof value === "number" ? value : COMMIT_COMPOSER_DEFAULT_HEIGHT,
  ));
}

export function observeCommitComposerPanel(
  element: HTMLElement,
  onMaximumChange: (maximum: number) => void,
  Observer: ResizeObserverConstructor | undefined = typeof ResizeObserver === "undefined"
    ? undefined
    : ResizeObserver,
): () => void {
  const update = () => {
    onMaximumChange(maximumCommitComposerHeight(element.getBoundingClientRect().height));
  };
  update();

  if (!Observer) return () => undefined;

  const observer = new Observer(update);
  observer.observe(element);
  return () => observer.disconnect();
}

// Split between the upper "remaining changes" area and the lower "ready to
// commit" area, as the share given to the upper area.
export const CHANGES_SPLIT_MIN_RATIO = 0.15;
export const CHANGES_SPLIT_DEFAULT_RATIO = 0.5;
export const CHANGES_SPLIT_MAX_RATIO = 0.85;

export function clampChangesSplitRatio(value: number): number {
  if (!Number.isFinite(value)) return CHANGES_SPLIT_DEFAULT_RATIO;
  return Math.min(CHANGES_SPLIT_MAX_RATIO, Math.max(CHANGES_SPLIT_MIN_RATIO, value));
}
