import { describe, expect, it } from "vitest";
import { compactNavigationCount } from "../src/components/WorkspaceSidebar";

describe("compactNavigationCount", () => {
  it("keeps counts under 1000 and shortens larger ones for the narrow rail", () => {
    expect([0, 7, 999].map(compactNavigationCount)).toEqual(["0", "7", "999"]);
    expect([1000, 1079, 1200, 34116, 123456].map(compactNavigationCount)).toEqual(["1K", "1.1K", "1.2K", "34K", "120K"]);
  });
});
