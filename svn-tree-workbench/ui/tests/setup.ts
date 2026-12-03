import { cleanup } from "@testing-library/preact";
import { afterEach } from "vitest";
import { restoreWorkbenchTestEnvironment } from "./render-workbench";

class TestResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

// jsdom does not implement media-query evaluation; tests use the conservative
// non-matching branch and leave responsive visual behavior to browser E2E.
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }),
});

// jsdom has no ResizeObserver. Components only need delivery/lifecycle here;
// resize behavior and layout measurements remain covered by browser E2E.
Object.defineProperty(window, "ResizeObserver", {
  configurable: true,
  value: TestResizeObserver,
});

// jsdom reports empty rectangles for every element. The focus helper filters
// geometry to exclude hidden elements, so DOM tests use a minimal visible box.
Object.defineProperty(HTMLElement.prototype, "getClientRects", {
  configurable: true,
  value: () => [{ width: 1, height: 1 }],
});

afterEach(() => {
  cleanup();
  restoreWorkbenchTestEnvironment();
  window.sessionStorage.clear();
  window.localStorage.clear();
});
