import { describe, expect, it } from "vitest";
import {
  asyncPublicationIsCurrent,
  beginAsyncPublication,
  createAsyncPublicationGate,
  disposeAsyncPublicationGate,
  finishAsyncPublication,
  syncAsyncPublicationContext,
} from "../../ui/src/lib/async-publication.js";

describe("async publication gate", () => {
  it("lets a successor request supersede every publication from its predecessor", () => {
    const gate = createAsyncPublicationGate("working-copy-a");
    const first = beginAsyncPublication(gate)!;
    const second = beginAsyncPublication(gate)!;

    expect(asyncPublicationIsCurrent(gate, first)).toBe(false);
    expect(asyncPublicationIsCurrent(gate, second)).toBe(true);
  });

  it("invalidates requests synchronously across an A to B to A context transition", () => {
    const gate = createAsyncPublicationGate("working-copy-a");
    const firstA = beginAsyncPublication(gate)!;

    syncAsyncPublicationContext(gate, "working-copy-b");
    syncAsyncPublicationContext(gate, "working-copy-a");

    expect(asyncPublicationIsCurrent(gate, firstA)).toBe(false);
  });

  it("does not let a stale finally release the successor busy owner", () => {
    const gate = createAsyncPublicationGate("working-copy-a");
    const first = beginAsyncPublication(gate)!;
    const second = beginAsyncPublication(gate)!;

    expect(finishAsyncPublication(gate, first)).toBe(false);
    expect(gate.active).toBe(second);
    expect(finishAsyncPublication(gate, second)).toBe(true);
    expect(gate.active).toBeUndefined();
  });

  it("invalidates current work and rejects new publications after disposal", () => {
    const gate = createAsyncPublicationGate("working-copy-a");
    const ticket = beginAsyncPublication(gate)!;

    disposeAsyncPublicationGate(gate);

    expect(asyncPublicationIsCurrent(gate, ticket)).toBe(false);
    expect(beginAsyncPublication(gate)).toBeUndefined();
    expect(gate.active).toBeUndefined();
  });
});
