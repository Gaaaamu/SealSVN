import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  COMMIT_COMPOSER_DEFAULT_HEIGHT,
  COMMIT_COMPOSER_MAX_HEIGHT,
  COMMIT_COMPOSER_MIN_HEIGHT,
  clampCommitComposerHeight,
  maximumCommitComposerHeight,
  normalizeStoredCommitComposerHeight,
  observeCommitComposerPanel,
} from "../../ui/src/lib/change-layout.js";
import type { ResizeObserverConstructor } from "../../ui/src/lib/virtual-viewport.js";

describe("commit composer layout", () => {
  it("uses one bounded contract for stored and live heights", () => {
    expect(maximumCommitComposerHeight(100)).toBe(COMMIT_COMPOSER_MIN_HEIGHT);
    expect(maximumCommitComposerHeight(400)).toBe(260);
    expect(maximumCommitComposerHeight(1_000)).toBe(COMMIT_COMPOSER_MAX_HEIGHT);
    expect(maximumCommitComposerHeight(Number.NaN)).toBe(COMMIT_COMPOSER_MAX_HEIGHT);

    expect(clampCommitComposerHeight(12, 260)).toBe(COMMIT_COMPOSER_MIN_HEIGHT);
    expect(clampCommitComposerHeight(180, 260)).toBe(180);
    expect(clampCommitComposerHeight(320, 260)).toBe(260);
    expect(clampCommitComposerHeight(Number.NaN)).toBe(COMMIT_COMPOSER_DEFAULT_HEIGHT);
    expect(normalizeStoredCommitComposerHeight("invalid")).toBe(COMMIT_COMPOSER_DEFAULT_HEIGHT);
    expect(normalizeStoredCommitComposerHeight(212.6)).toBe(213);
    expect(normalizeStoredCommitComposerHeight(500)).toBe(COMMIT_COMPOSER_MAX_HEIGHT);
    // Stored preferences below the line-based floor predate it and migrate to
    // the new default instead of clamping to barely usable.
    expect(normalizeStoredCommitComposerHeight(88)).toBe(COMMIT_COMPOSER_DEFAULT_HEIGHT);
    expect(normalizeStoredCommitComposerHeight(142.6)).toBe(COMMIT_COMPOSER_DEFAULT_HEIGHT);
  });

  it("measures immediately, updates after resize, and disconnects", () => {
    let height = 600;
    const element = {
      getBoundingClientRect: () => ({ height }),
    } as HTMLElement;
    const maximums: number[] = [];
    const observe = vi.fn();
    const disconnect = vi.fn();
    let notifyResize: ResizeObserverCallback | undefined;
    const Observer = class {
      constructor(callback: ResizeObserverCallback) {
        notifyResize = callback;
      }

      observe(target: Element) {
        observe(target);
      }

      disconnect() {
        disconnect();
      }
    } as ResizeObserverConstructor;

    const cleanup = observeCommitComposerPanel(
      element,
      (maximum) => maximums.push(maximum),
      Observer,
    );
    height = 240;
    notifyResize?.([], {} as ResizeObserver);

    expect(maximums).toEqual([COMMIT_COMPOSER_MAX_HEIGHT, COMMIT_COMPOSER_MIN_HEIGHT]);
    expect(observe).toHaveBeenCalledWith(element);
    cleanup();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("wires panel observation to a functional reclamp", async () => {
    const changes = await readFile(
      path.resolve("ui/src/components/ChangesView.tsx"),
      "utf8",
    );
    expect(changes).toContain("observeCommitComposerPanel(mainPanel");
    expect(changes).toContain("setComposerHeight((current) => clampCommitComposerHeight(current, maximum))");
  });
});
