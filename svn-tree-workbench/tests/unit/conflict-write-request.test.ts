import { describe, expect, it } from "vitest";
import {
  beginConflictWriteRequest,
  conflictWriteIntentIsCurrent,
  conflictWriteRequestIsCurrent,
  createConflictWriteIntent,
  createConflictWriteRequestGate,
  disposeConflictWriteRequestGate,
  finishConflictWriteRequest,
  invalidateConflictWriteRequests,
} from "../../ui/src/lib/conflict-write-request.js";

describe("conflict write request intent", () => {
  it("captures an immutable request body for authentication retries", () => {
    const request = {
      path: "src/conflicted.txt",
      token: "state-token",
      result: "reviewed result",
      mode: "save-and-resolve" as const,
      acknowledgeAdditionalAspects: true,
      acknowledgeMarkers: false,
    };
    const intent = createConflictWriteIntent(request, 7);

    request.result = "later draft";
    request.acknowledgeMarkers = true;

    expect(intent).toEqual({
      request: {
        path: "src/conflicted.txt",
        token: "state-token",
        result: "reviewed result",
        mode: "save-and-resolve",
        acknowledgeAdditionalAspects: true,
        acknowledgeMarkers: false,
      },
      draftVersion: 7,
    });
    expect(Object.isFrozen(intent)).toBe(true);
    expect(Object.isFrozen(intent.request)).toBe(true);
  });

  it("rejects path, document token, draft, and write-policy drift", () => {
    const intent = createConflictWriteIntent({
      path: "src/conflicted.txt",
      token: "state-token",
      result: "reviewed result",
      mode: "save",
      acknowledgeAdditionalAspects: false,
      acknowledgeMarkers: false,
    }, 4);
    const current = {
      selectedPath: "src/conflicted.txt",
      documentPath: "src/conflicted.txt",
      documentToken: "state-token",
      draftVersion: 4,
      canWrite: true,
    };

    expect(conflictWriteIntentIsCurrent(intent, current)).toBe(true);
    expect(conflictWriteIntentIsCurrent(intent, { ...current, selectedPath: "src/other.txt" })).toBe(false);
    expect(conflictWriteIntentIsCurrent(intent, { ...current, documentPath: "src/other.txt" })).toBe(false);
    expect(conflictWriteIntentIsCurrent(intent, { ...current, documentToken: "new-token" })).toBe(false);
    expect(conflictWriteIntentIsCurrent(intent, { ...current, draftVersion: 5 })).toBe(false);
    expect(conflictWriteIntentIsCurrent(intent, { ...current, canWrite: false })).toBe(false);
  });

  it("does not revive an old intent after an A to B to A draft transition", () => {
    const firstA = createConflictWriteIntent({
      path: "src/conflicted.txt",
      token: "state-token",
      result: "A",
      mode: "save",
      acknowledgeAdditionalAspects: false,
      acknowledgeMarkers: false,
    }, 1);

    expect(conflictWriteIntentIsCurrent(firstA, {
      selectedPath: "src/conflicted.txt",
      documentPath: "src/conflicted.txt",
      documentToken: "state-token",
      draftVersion: 3,
      canWrite: true,
    })).toBe(false);
  });
});

describe("conflict write request gate", () => {
  it("lets a newer request supersede every publication from the older request", () => {
    const gate = createConflictWriteRequestGate();
    const first = beginConflictWriteRequest(gate, "preview")!;
    const second = beginConflictWriteRequest(gate, "preview")!;

    expect(conflictWriteRequestIsCurrent(gate, first)).toBe(false);
    expect(conflictWriteRequestIsCurrent(gate, second)).toBe(true);
  });

  it("does not let a stale finally release the newer request busy owner", () => {
    const gate = createConflictWriteRequestGate();
    const first = beginConflictWriteRequest(gate, "preview")!;
    const second = beginConflictWriteRequest(gate, "execute")!;

    expect(finishConflictWriteRequest(gate, first)).toBe(false);
    expect(gate.active).toBe(second);
    expect(finishConflictWriteRequest(gate, second)).toBe(true);
    expect(gate.active).toBeUndefined();
  });

  it("keeps a finished authentication retry current only until it is invalidated", () => {
    const gate = createConflictWriteRequestGate();
    const ticket = beginConflictWriteRequest(gate, "preview")!;

    expect(finishConflictWriteRequest(gate, ticket)).toBe(true);
    expect(conflictWriteRequestIsCurrent(gate, ticket)).toBe(true);

    invalidateConflictWriteRequests(gate);
    expect(conflictWriteRequestIsCurrent(gate, ticket)).toBe(false);
  });

  it("invalidates queued retries and refuses new requests after disposal", () => {
    const gate = createConflictWriteRequestGate();
    const ticket = beginConflictWriteRequest(gate, "execute")!;

    disposeConflictWriteRequestGate(gate);

    expect(conflictWriteRequestIsCurrent(gate, ticket)).toBe(false);
    expect(beginConflictWriteRequest(gate, "preview")).toBeUndefined();
    expect(gate.active).toBeUndefined();
  });
});
