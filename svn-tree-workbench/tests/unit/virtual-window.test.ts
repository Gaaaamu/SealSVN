import { describe, expect, it } from "vitest";
import { planOffsetWindow, planVirtualWindow, scrollTopForVirtualIndex } from "../../ui/src/lib/virtual-window.js";

describe("virtual window planning", () => {
  it("clamps an oversized scroll offset and only returns viewport plus overscan", () => {
    expect(planVirtualWindow({
      scrollTop: 999_999,
      viewportHeight: 100,
      rowCount: 10_000,
      rowHeight: 20,
      overscan: 5,
    })).toEqual({ scrollTop: 199_900, start: 9_990, end: 10_000 });
  });

  it("places keyboard focus targets inside the scrollable virtual range", () => {
    expect(scrollTopForVirtualIndex(500, 1_000, 24, 240)).toBe(12_000);
    expect(scrollTopForVirtualIndex(9_999, 1_000, 24, 240)).toBe(23_760);
  });
});

describe("offset window planning for variable-height rows", () => {
  // 58px group header, then 46px entries.
  const offsets = [0, 58, 104, 150, 196, 242];

  it("windows by real offsets, not a uniform row height", () => {
    expect(planOffsetWindow({ offsets, scrollTop: 0, viewportHeight: 100, overscan: 0 }))
      .toEqual({ scrollTop: 0, start: 0, end: 2, offsetTop: 0, totalHeight: 242 });
    // Scrolling just past the group header lands on the first entry, never
    // inside a phantom 46px model of it.
    expect(planOffsetWindow({ offsets, scrollTop: 58, viewportHeight: 92, overscan: 0 }))
      .toEqual({ scrollTop: 58, start: 1, end: 3, offsetTop: 58, totalHeight: 242 });
  });

  it("applies overscan in rows and clamps the tail", () => {
    const window = planOffsetWindow({ offsets, scrollTop: 999_999, viewportHeight: 100, overscan: 2 });
    expect(window.scrollTop).toBe(142);
    expect(window.end).toBe(5);
    expect(window.start).toBe(0);
    expect(window.offsetTop).toBe(0);
    expect(window.totalHeight).toBe(242);
  });

  it("keeps at least one row mounted for an empty or tiny list", () => {
    expect(planOffsetWindow({ offsets: [0], scrollTop: 0, viewportHeight: 100, overscan: 4 }))
      .toEqual({ scrollTop: 0, start: 0, end: 0, offsetTop: 0, totalHeight: 0 });
    expect(planOffsetWindow({ offsets: [0, 46], scrollTop: 10, viewportHeight: 100, overscan: 4 }))
      .toEqual({ scrollTop: 0, start: 0, end: 1, offsetTop: 0, totalHeight: 46 });
  });
});
