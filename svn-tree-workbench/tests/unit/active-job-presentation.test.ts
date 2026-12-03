import { describe, expect, it } from "vitest";
import {
  canOpenOperationProgress,
  closeActiveJobPresentation,
  parseActiveJobPresentation,
  serializeActiveJobPresentation,
  shouldBlockAnotherWrite,
  shouldShowOperationStatus,
  type ActiveJobPresentation,
} from "../../ui/src/lib/active-job-presentation.js";

const JOB_ID = "10000000-0000-4000-8000-000000000001";

describe("active job presentation persistence", () => {
  it("round-trips the versioned presentation without storing a job snapshot", () => {
    const presentation: ActiveJobPresentation = {
      id: JOB_ID,
      visible: false,
      acknowledged: false,
      postflightPending: true,
    };

    expect(parseActiveJobPresentation(serializeActiveJobPresentation(presentation))).toEqual(presentation);
    expect(serializeActiveJobPresentation(presentation)).toBe(
      `{"version":2,"id":"${JOB_ID}","visible":false,"acknowledged":false,"postflightPending":true}`,
    );
  });

  it("migrates legacy storage with a pending postflight recheck", () => {
    expect(parseActiveJobPresentation(JOB_ID)).toEqual({
      id: JOB_ID,
      visible: true,
      acknowledged: false,
      postflightPending: true,
    });
    expect(parseActiveJobPresentation(
      `{"version":1,"id":"${JOB_ID}","visible":false,"acknowledged":true}`,
    )).toEqual({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    });
  });

  it("rejects malformed, incomplete, and non-UUID records", () => {
    expect(parseActiveJobPresentation(null)).toBeUndefined();
    expect(parseActiveJobPresentation("{broken")).toBeUndefined();
    expect(parseActiveJobPresentation('{"version":1,"id":"not-a-job","visible":false,"acknowledged":false}')).toBeUndefined();
    expect(parseActiveJobPresentation(`{"version":1,"id":"${JOB_ID}","visible":false}`)).toBeUndefined();
    expect(parseActiveJobPresentation(
      `{"version":2,"id":"${JOB_ID}","visible":false,"acknowledged":true}`,
    )).toBeUndefined();
  });

  it("persists an acknowledged terminal dialog while postflight is still pending", () => {
    const pending = {
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    };

    expect(parseActiveJobPresentation(serializeActiveJobPresentation(pending))).toEqual(pending);
    expect(shouldShowOperationStatus(pending, JOB_ID)).toBe(true);
  });

  it("hides running work without acknowledging it and acknowledges terminal work", () => {
    const visible = {
      id: JOB_ID,
      visible: true,
      acknowledged: false,
      postflightPending: true,
    };

    expect(closeActiveJobPresentation(visible, "running")).toEqual({
      id: JOB_ID,
      visible: false,
      acknowledged: false,
      postflightPending: true,
    });
    expect(closeActiveJobPresentation(visible, "succeeded")).toEqual({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    });
  });

  it("surfaces only the matching hidden unacknowledged job", () => {
    expect(shouldShowOperationStatus({
      id: JOB_ID,
      visible: false,
      acknowledged: false,
      postflightPending: true,
    }, JOB_ID)).toBe(true);
    expect(shouldShowOperationStatus({
      id: JOB_ID,
      visible: true,
      acknowledged: false,
      postflightPending: true,
    }, JOB_ID)).toBe(false);
    expect(shouldShowOperationStatus({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: false,
    }, JOB_ID)).toBe(false);
    expect(shouldShowOperationStatus({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    }, JOB_ID)).toBe(true);
    expect(shouldShowOperationStatus({
      id: JOB_ID,
      visible: false,
      acknowledged: false,
      postflightPending: true,
    }, "20000000-0000-4000-8000-000000000002")).toBe(false);
  });

  it("lets a pending postflight status button reopen but keeps completed acknowledgement closed", () => {
    expect(canOpenOperationProgress({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    }, JOB_ID)).toBe(true);
    expect(canOpenOperationProgress({
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: false,
    }, JOB_ID)).toBe(false);
  });

  it("blocks overlapping writes through postflight but preserves authentication retry", () => {
    const pending = {
      id: JOB_ID,
      visible: false,
      acknowledged: true,
      postflightPending: true,
    };

    expect(shouldBlockAnotherWrite(pending, JOB_ID, "running")).toBe(true);
    expect(shouldBlockAnotherWrite(pending, JOB_ID, "succeeded")).toBe(true);
    expect(shouldBlockAnotherWrite({ ...pending, postflightPending: false }, JOB_ID, "succeeded")).toBe(false);
    expect(shouldBlockAnotherWrite(pending, JOB_ID, "failed", "SVN_AUTH_REQUIRED")).toBe(false);
  });
});
