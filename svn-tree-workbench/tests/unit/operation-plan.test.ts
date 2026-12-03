import { describe, expect, it } from "vitest";
import { deriveConfirmationTier } from "../../shared/operation-plan.js";
import type { OperationRiskFactor } from "../../shared/operation-plan.js";

describe("deriveConfirmationTier", () => {
  it("keeps an empty or repository-only risk set in-task", () => {
    expect(deriveConfirmationTier([])).toBe("in-task");
    expect(deriveConfirmationTier(["writes-repository"])).toBe("in-task");
    expect(deriveConfirmationTier(["writes-repository", "no-verified-recovery"])).toBe("in-task");
  });

  it("escalates to consequence for content-discarding, owner-crossing, or subtree risks", () => {
    const escalating: OperationRiskFactor[] = [
      "discards-uncommitted-content",
      "crosses-owner",
      "affects-subtree",
    ];
    for (const risk of escalating) {
      expect(deriveConfirmationTier([risk])).toBe("consequence");
      expect(deriveConfirmationTier(["writes-repository", risk])).toBe("consequence");
    }
  });

  it("keeps consequence whenever any escalating risk is present", () => {
    expect(deriveConfirmationTier(["affects-subtree", "writes-repository", "no-verified-recovery"]))
      .toBe("consequence");
    expect(deriveConfirmationTier(["discards-uncommitted-content", "crosses-owner", "affects-subtree"]))
      .toBe("consequence");
  });
});
