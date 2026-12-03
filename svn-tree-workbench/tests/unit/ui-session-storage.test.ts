import { describe, expect, it } from "vitest";
import {
  handoffWarningStorageKey,
  scopedSessionStorageKey,
} from "../../ui/src/lib/storage-keys.js";

describe("working-copy UI storage keys", () => {
  it("isolates handoff warnings by target session", () => {
    expect(handoffWarningStorageKey(" session-a ")).toBe(
      "svn-tree-workbench:handoff-warning:session-a",
    );
    expect(handoffWarningStorageKey("session-b")).not.toBe(
      handoffWarningStorageKey("session-a"),
    );
  });

  it("isolates transient state by working-copy or session scope", () => {
    expect(scopedSessionStorageKey("active-job", " copy-a ")).toBe(
      "active-job:copy-a",
    );
    expect(scopedSessionStorageKey("active-job", "copy-b")).not.toBe(
      scopedSessionStorageKey("active-job", "copy-a"),
    );
  });

  it("rejects empty scopes", () => {
    expect(() => handoffWarningStorageKey("  ")).toThrow(/session is required/u);
    expect(() => scopedSessionStorageKey("active-job", "")).toThrow(/scope is required/u);
  });
});
