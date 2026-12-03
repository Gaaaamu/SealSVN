import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AutomationProfileMutationGate,
  type AutomationProfileMutationTicket,
} from "../../ui/src/lib/automation-profile-mutation.js";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("automation profile mutation gate", () => {
  it("rejects concurrent mutations in the same working-copy context", () => {
    const gate = new AutomationProfileMutationGate();
    const first = gate.acquire("working-copy:a", "add");

    expect(first).toEqual({ contextId: "working-copy:a", operation: "add" });
    expect(gate.acquire("working-copy:a", "remove:profile")).toBeUndefined();
    expect(gate.isBusy("working-copy:a")).toBe(true);
  });

  it("invalidates old completions when the session context changes", () => {
    const gate = new AutomationProfileMutationGate();
    const stale = gate.acquire("working-copy:a", "add")!;

    expect(gate.synchronizeContext("working-copy:b")).toBe(true);
    expect(gate.owns(stale, "working-copy:b")).toBe(false);
    expect(gate.release(stale, "working-copy:b")).toBe(false);

    const current = gate.acquire("working-copy:b", "set-default:profile")!;
    expect(gate.release(stale, "working-copy:a")).toBe(false);
    expect(gate.owns(current, "working-copy:b")).toBe(true);
  });

  it("lets only the exact ticket release the current owner", () => {
    const gate = new AutomationProfileMutationGate();
    const current = gate.acquire("session:a", "remove:profile")!;
    const lookalike = {
      contextId: current.contextId,
      operation: current.operation,
    } as AutomationProfileMutationTicket;

    expect(gate.release(lookalike, "session:a")).toBe(false);
    expect(gate.isBusy("session:a")).toBe(true);
    expect(gate.release(current, "session:a")).toBe(true);
    expect(gate.isBusy("session:a")).toBe(false);
  });

  it("wires every profile-list mutation through one current-context publisher", async () => {
    const app = await source("ui/src/App.tsx");

    expect(app).toContain(
      "const automationProfileMutationContext = session?.workingCopyId ?? session?.sessionId ?? \"opening\"",
    );
    expect(app).toContain(
      "const automationProfileMutationGate = useRef(new AutomationProfileMutationGate())",
    );
    expect(app).toContain("const mutateAutomationProfiles = useCallback(async <Result,>(");
    expect(app).toContain(
      "if (contextId !== automationProfileMutationContextRef.current) return undefined",
    );
    expect(app).toMatch(
      /const result = await request\(\);[\s\S]*?automationProfileMutationGate\.current\.owns\([\s\S]*?setAutomationProfiles\(profilesFromResult\(result\)\)/u,
    );
    expect(app).toMatch(
      /catch \(error\) \{[\s\S]*?automationProfileMutationGate\.current\.owns\([\s\S]*?showNotice\(/u,
    );
    expect(app).toMatch(
      /finally \{[\s\S]*?automationProfileMutationGate\.current\.release\([\s\S]*?setAutomationProfileMutationBusy\(false\)/u,
    );

    for (const operation of [
      '"add"',
      '"select-for-run"',
      "`set-default:${profileId}`",
      "`remove:${profileId}`",
    ]) {
      expect(app).toContain(operation);
    }
    expect(app).toContain(
      "busy={automationBusy || automationProfileMutationBusy || Boolean(automationJobRunning)}",
    );
  });
});
