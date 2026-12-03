import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ExclusiveOperationGate } from "../../ui/src/lib/exclusive-operation.js";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("client write-intent gate scope", () => {
  it("holds exactly one write intent and ignores the key it was given", () => {
    const gate = new ExclusiveOperationGate();
    const first = gate.acquire("operation:other")!;

    // The key is carried for diagnosis, not for concurrency: while any intent
    // is held, a second one is refused whatever its key says.
    expect(first.key).toBe("operation:other");
    expect(gate.acquire("operation:other")).toBeUndefined();
    expect(gate.acquire("operation:revert")).toBeUndefined();
    expect(gate.isBusy()).toBe(true);
    expect(gate.release(first)).toBe(true);
    expect(gate.acquire("operation:revert")?.key).toBe("operation:revert");
  });

  it("cannot be the limiting factor across working copies, because switching reloads", async () => {
    const [app, switcher] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/components/WorkingCopySwitcher.tsx"),
    ]);

    // Adopting another working copy writes the new session token and reloads the
    // window, which discards the gate, the lease, and every in-flight request.
    // One window therefore only ever holds one active copy, so the single-slot
    // gate is never what stops a write in a different copy — the switch does.
    expect(app).toContain("const adoptWorkingCopySession = useCallback((");
    expect(app).toMatch(/adoptWorkingCopySession[\s\S]{0,400}writeSessionToken\(nextToken\)[\s\S]{0,200}window\.location\.reload\(\)/u);
    expect(switcher).toContain("onAdoptSession(result.token, revalidatedPermit)");
    // The keys the gate is fed are intent kinds, not resources.
    const keys = [...app.matchAll(/acquireWriteIntent\((`[^`]*`|"[^"]*")/gu)].map((match) => match[1]);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.join(" ")).toContain("operation:${kind}");
    expect(keys.join(" ")).not.toContain("workingCopyRoot");
  });

  it("keeps the real mutex in the service, scoped to the working-copy root", async () => {
    const service = await source("server/src/svn-service.ts");

    // This is the layer that actually prevents two SVN writers on one copy, and
    // it is keyed by the resolved resource rather than by the session.
    expect(service).toContain("const resourceKey = await this.canonicalWriteResource(resourcePath);");
    expect(service).toContain("if ([...this.activeWrites].some((activePath) => pathsOverlap(activePath, resourceKey)))");
    expect(service).toContain('throw new Error("Another SVN write operation is already running for this working copy or an overlapping destination.");');
  });
});
