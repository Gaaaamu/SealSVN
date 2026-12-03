import { describe, expect, it, vi } from "vitest";
import {
  observeVirtualViewport,
  readVirtualViewport,
  type ResizeObserverConstructor,
  type VirtualViewportSnapshot,
} from "../../ui/src/lib/virtual-viewport.js";

describe("virtual viewport observation", () => {
  it("normalizes invalid negative viewport values", () => {
    expect(readVirtualViewport({ clientHeight: -1, scrollTop: -12 })).toEqual({
      scrollTop: 0,
      viewportHeight: 0,
    });
  });

  it("reports the current viewport when ResizeObserver is unavailable", () => {
    const snapshots: VirtualViewportSnapshot[] = [];
    const cleanup = observeVirtualViewport(
      { clientHeight: 320, scrollTop: 52 } as HTMLElement,
      (snapshot) => snapshots.push(snapshot),
      undefined,
    );

    expect(snapshots).toEqual([{ scrollTop: 52, viewportHeight: 320 }]);
    expect(cleanup).not.toThrow();
  });

  it("updates after layout resize and disconnects the observer", () => {
    const element = { clientHeight: 360, scrollTop: 26 } as HTMLElement;
    const snapshots: VirtualViewportSnapshot[] = [];
    const disconnect = vi.fn();
    const observe = vi.fn();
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

    const cleanup = observeVirtualViewport(
      element,
      (snapshot) => snapshots.push(snapshot),
      Observer,
    );
    Object.assign(element, { clientHeight: 180, scrollTop: 78 });
    notifyResize?.([], {} as ResizeObserver);

    expect(snapshots).toEqual([
      { scrollTop: 26, viewportHeight: 360 },
      { scrollTop: 78, viewportHeight: 180 },
    ]);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(element);
    cleanup();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
