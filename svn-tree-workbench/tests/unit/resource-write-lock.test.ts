import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SvnService } from "../../server/src/svn-service.js";

interface ResourceWriteProbe {
  withResourceWrite<T>(sessionId: string, resourcePath: string, action: () => Promise<T>): Promise<T>;
}

describe("overlapping SVN write resources", () => {
  it("serializes parent and child resources across sessions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-write-lock-"));
    const child = path.join(root, "nested-working-copy");
    await mkdir(child);
    const probe = new SvnService() as unknown as ResourceWriteProbe;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let markStarted!: () => void;
    const actionStarted = new Promise<void>((resolve) => { markStarted = resolve; });

    try {
      const first = probe.withResourceWrite("session-a", root, async () => {
        markStarted();
        return held;
      });
      await actionStarted;

      await expect(probe.withResourceWrite("session-b", child, async () => "unexpected"))
        .rejects.toThrow(/overlapping destination/i);

      release();
      await first;
      await expect(probe.withResourceWrite("session-b", child, async () => "ok")).resolves.toBe("ok");
    } finally {
      release();
      await rm(root, { recursive: true, force: true });
    }
  });
});
