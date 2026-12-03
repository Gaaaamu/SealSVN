import { describe, expect, it } from "vitest";
import {
  conflictResolutionLabel,
  CONFLICT_RESOLUTION_LABELS,
} from "../../ui/src/lib/conflict-resolution-labels.js";

describe("conflict resolution labels", () => {
  it("provides an accessible label for every conflict resolution choice", () => {
    expect(CONFLICT_RESOLUTION_LABELS).toEqual({
      working: "Keep current working content and mark resolved",
      "merge-directories": "Merge incoming and local directories",
      "mine-conflict": "Use my changes for conflicting sections",
      "theirs-conflict": "Use incoming changes for conflicting sections",
      "mine-full": "Replace with my full local version",
      "theirs-full": "Replace with the full incoming version",
    });
    expect(conflictResolutionLabel("theirs-full")).toBe("Replace with the full incoming version");
  });
});
