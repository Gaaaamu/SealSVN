import { describe, expect, it } from "vitest";
import {
  beginStatusRefreshRequest,
  createStatusRefreshRequestGate,
  finishStatusRefreshRequest,
  invalidateStatusRefreshRequests,
  statusRefreshRequestIsCurrent,
} from "../../ui/src/lib/status-refresh-request.js";

describe("status refresh request ownership", () => {
  it("aborts the previous owner and prevents it from clearing the replacement", () => {
    const gate = createStatusRefreshRequestGate();
    const first = beginStatusRefreshRequest(gate);
    const second = beginStatusRefreshRequest(gate);

    expect(first.controller.signal.aborted).toBe(true);
    expect(statusRefreshRequestIsCurrent(gate, first)).toBe(false);
    expect(statusRefreshRequestIsCurrent(gate, second)).toBe(true);
    expect(finishStatusRefreshRequest(gate, first)).toBe(false);
    expect(statusRefreshRequestIsCurrent(gate, second)).toBe(true);
    expect(finishStatusRefreshRequest(gate, second)).toBe(true);
    expect(gate.active).toBeUndefined();
  });

  it("aborts and invalidates the current owner during cleanup", () => {
    const gate = createStatusRefreshRequestGate();
    const request = beginStatusRefreshRequest(gate);

    invalidateStatusRefreshRequests(gate);

    expect(request.controller.signal.aborted).toBe(true);
    expect(statusRefreshRequestIsCurrent(gate, request)).toBe(false);
    expect(gate.active).toBeUndefined();
  });
});
