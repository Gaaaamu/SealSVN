import { describe, expect, it } from "vitest";
import type { OperationPlan } from "../../shared/operation-plan.js";
import { recoveryNote, recoveryRestoreLabelKey } from "../src/lib/recovery-presentation.js";

function plan(overrides: Partial<OperationPlan> = {}): OperationPlan {
  return {
    planId: "plan-1",
    kind: "revert",
    intentRevision: 1,
    requestedTargets: [],
    requiredTargets: [],
    effects: [],
    risks: [],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: "consequence",
    ...overrides,
  };
}

describe("pre-execution recovery note", () => {
  it("says nothing at all when the plan carries no assessment", () => {
    expect(recoveryNote(undefined)).toBeUndefined();
    expect(recoveryNote(plan())).toBeUndefined();
  });

  it("warns that nothing can be retrieved when the plan has no capturable target", () => {
    const note = recoveryNote(plan({
      recoveryAssessment: {
        capability: "none",
        capturedTargets: [],
        captureModes: {},
        notCaptured: [{ path: "gone.txt", reason: "absent-source" }],
        restorable: false,
      },
    }));

    expect(note).toEqual({ tone: "warning", key: "recovery.note.none", params: {} });
  });

  it("states the number of items protected when every target is captured", () => {
    const note = recoveryNote(plan({
      recovery: "content",
      recoveryAssessment: {
        capability: "content",
        capturedTargets: ["a.txt", "b.txt"],
        captureModes: { "a.txt": "content-only", "b.txt": "content-and-properties" },
        notCaptured: [],
        restorable: true,
      },
    }));

    expect(note).toEqual({ tone: "info", key: "recovery.note.content", params: { count: 2 } });
  });

  it("never implies full coverage when part of the selection cannot be copied", () => {
    const note = recoveryNote(plan({
      recovery: "content",
      recoveryAssessment: {
        capability: "content",
        capturedTargets: ["a.txt"],
        captureModes: { "a.txt": "content-only" },
        notCaptured: [{ path: "gone.txt", reason: "absent-source" }],
        restorable: true,
      },
    }));

    expect(note?.tone).toBe("warning");
    expect(note?.key).toBe("recovery.note.contentSome");
    expect(note?.params).toEqual({ count: 1, total: 2 });
  });

  it("maps every capability tier to a catalog key that cannot overclaim", () => {
    expect(recoveryRestoreLabelKey("none")).toBe("recovery.restore.none");
    expect(recoveryRestoreLabelKey("export-only")).toBe("recovery.restore.exportOnly");
    expect(recoveryRestoreLabelKey("content")).toBe("recovery.restore.content");
    expect(recoveryRestoreLabelKey("verified-reverse")).toBe("recovery.restore.verifiedReverse");
    // An unknown value from a newer server must fall back to the weakest claim.
    expect(recoveryRestoreLabelKey("something-new")).toBe("recovery.restore.none");
  });
});
