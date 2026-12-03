import { describe, expect, it } from "vitest";
import {
  decideDefaultUpdate,
  defaultUpdateExecutionIncludesExternals,
} from "../src/lib/default-update";

describe("default Update contract", () => {
  it("runs the current scope at HEAD and working-copy depth", () => {
    expect(decideDefaultUpdate({
      hasWorkingCopy: true,
      readOnly: false,
      foregroundDialogOpen: false,
      executionIncludesExternals: true,
    })).toEqual({
      kind: "run",
      request: { kind: "update", revision: "HEAD", depth: "working", includeExternals: true },
    });
  });

  it("never carries paths, so it cannot widen to another view's selection", () => {
    const decision = decideDefaultUpdate({
      hasWorkingCopy: true,
      readOnly: false,
      foregroundDialogOpen: false,
      executionIncludesExternals: false,
    });
    expect(decision.kind).toBe("run");
    if (decision.kind !== "run") return;
    // The advanced entry point owns path selection; the fixed one has none.
    expect("paths" in decision.request).toBe(false);
    expect(decision.request.includeExternals).toBe(false);
  });

  it("blocks with a reason instead of running in the wrong session state", () => {
    const base = { hasWorkingCopy: true, readOnly: false, foregroundDialogOpen: false, executionIncludesExternals: true };
    expect(decideDefaultUpdate({ ...base, hasWorkingCopy: false }))
      .toEqual({ kind: "blocked", reason: "no-working-copy" });
    expect(decideDefaultUpdate({ ...base, readOnly: true }))
      .toEqual({ kind: "blocked", reason: "read-only" });
    expect(decideDefaultUpdate({ ...base, foregroundDialogOpen: true }))
      .toEqual({ kind: "blocked", reason: "dialog-open" });
  });

  it("treats a missing execution preference as the documented default", () => {
    // The default keeps configured externals included, which is what the
    // toolbar action has always done.
    expect(defaultUpdateExecutionIncludesExternals(undefined)).toBe(true);
    expect(defaultUpdateExecutionIncludesExternals(false)).toBe(false);
    expect(defaultUpdateExecutionIncludesExternals(true)).toBe(true);
  });
});
