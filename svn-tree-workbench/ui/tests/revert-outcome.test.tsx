import { describe, expect, it } from "vitest";
import type { OperationOutcome } from "../../shared/operation-plan.js";
import {
  revertOutcome,
  revertOutcomeNoticeKey,
  revertOutcomeTone,
} from "../src/lib/revert-outcome";
import type { OperationJobSnapshot } from "../src/types";

function job(overrides: {
  state?: OperationJobSnapshot["state"];
  result?: OperationJobSnapshot["result"];
  error?: string;
} = {}): OperationJobSnapshot {
  return {
    id: "job-1",
    kind: "revert",
    state: overrides.state ?? "succeeded",
    createdAt: "2026-01-01T00:00:00.000Z",
    cancellable: false,
    progress: { phase: "succeeded", message: "done", processedItems: 0 },
    recentEvents: [],
    resultMayBePartial: true,
    remoteOutcomeNeedsVerification: false,
    ...(overrides.result ? { result: overrides.result } : {}),
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

function outcome(overrides: Partial<OperationOutcome> = {}): OperationOutcome {
  return {
    planId: "plan-1",
    commandState: "succeeded",
    verificationState: "complete",
    completedTargets: [],
    unresolvedTargets: [],
    ...overrides,
  };
}

describe("revert result presentation", () => {
  it("reads a fully verified revert as complete and counts the restored targets", () => {
    const state = revertOutcome(job({
      result: {
        kind: "revert",
        paths: ["a.txt", "b.txt"],
        outcome: outcome({ completedTargets: ["a.txt", "b.txt"] }),
      },
    }));

    expect(state).toEqual({
      state: "complete",
      completedTargets: ["a.txt", "b.txt"],
      unsettledTargets: [],
      recovery: "none",
    });
    expect(revertOutcomeNoticeKey(state!)).toBe("job.revert.completed");
    expect(revertOutcomeTone(state!)).toBe("success");
  });

  it("separates a partially verified revert from a complete one", () => {
    const state = revertOutcome(job({
      result: {
        kind: "revert",
        paths: ["a.txt", "b.txt", "c.txt"],
        outcome: outcome({
          verificationState: "partial",
          completedTargets: [],
          unresolvedTargets: ["a.txt", "b.txt", "c.txt"],
        }),
      },
    }));

    expect(state?.state).toBe("partial");
    expect(state?.completedTargets).toEqual([]);
    expect(state?.unsettledTargets).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(revertOutcomeNoticeKey(state!)).toBe("job.revert.partial");
    expect(revertOutcomeTone(state!)).toBe("error");
  });

  it("counts an unresolved target as unsettled even when the command succeeded", () => {
    const state = revertOutcome(job({
      result: {
        kind: "revert",
        paths: ["clean.txt", "dirty.txt"],
        outcome: outcome({ completedTargets: ["clean.txt"], unresolvedTargets: ["dirty.txt"] }),
      },
    }));

    expect(state).toEqual({
      state: "complete",
      completedTargets: ["clean.txt"],
      unsettledTargets: ["dirty.txt"],
      recovery: "none",
    });
  });

  it("never reports a cancellation as a rollback", () => {
    const state = revertOutcome(job({
      state: "cancelled",
      result: {
        kind: "revert",
        paths: ["a.txt", "b.txt"],
        outcome: outcome({ commandState: "cancelled", completedTargets: ["a.txt"], unresolvedTargets: ["b.txt"] }),
      },
    }));

    expect(state?.state).toBe("cancelled");
    expect(state?.completedTargets).toEqual(["a.txt"]);
    expect(state?.unsettledTargets).toEqual(["b.txt"]);
    expect(revertOutcomeNoticeKey(state!)).toBe("job.revert.cancelled");
    expect(revertOutcomeTone(state!)).toBe("error");
  });

  it("treats a failed command as failed but keeps what already landed", () => {
    const state = revertOutcome(job({
      state: "failed",
      error: "E155009",
      result: {
        kind: "revert",
        paths: ["a.txt", "b.txt", "c.txt"],
        outcome: outcome({ commandState: "failed", completedTargets: ["a.txt", "b.txt"], unresolvedTargets: ["c.txt"] }),
      },
    }));

    expect(state?.state).toBe("failed");
    expect(state?.completedTargets).toEqual(["a.txt", "b.txt"]);
    expect(state?.unsettledTargets).toEqual(["c.txt"]);
    expect(revertOutcomeNoticeKey(state!)).toBe("job.revert.failed");
  });

  it("calls a revert with no recorded outcome unverified rather than successful", () => {
    const state = revertOutcome(job({ result: { kind: "revert", paths: ["a.txt"] } }));

    expect(state).toEqual({
      state: "partial",
      completedTargets: [],
      unsettledTargets: ["a.txt"],
      recovery: "none",
    });
  });

  it("ignores results that are not a revert", () => {
    expect(revertOutcome(job({ result: { kind: "commit", paths: ["a.txt"] } }))).toBeUndefined();
    expect(revertOutcome(job())).toBeUndefined();
  });

  it("carries the executed plan's recovery capability into the presentation", () => {
    const state = revertOutcome(job({
      result: {
        kind: "revert",
        paths: ["a.txt"],
        outcome: outcome({ completedTargets: ["a.txt"] }),
        recovery: "reverse-operation",
      },
    }));

    expect(state?.recovery).toBe("reverse-operation");
  });
});
