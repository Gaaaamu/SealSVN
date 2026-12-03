import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WriteApprovalRequest } from "../../server/src/types.js";
import {
  ReviewedWriteApprovalGate,
} from "../../server/src/write-approval.js";

const request: WriteApprovalRequest = {
  sessionId: "session",
  previewId: "preview",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  operationDigest: "digest",
  category: "operation",
  kind: "cleanup",
  title: "Approve Cleanup",
  description: "Clean this working copy.",
  paths: ["C:\\working-copy"],
  details: [],
  warnings: [],
};

describe("reviewed write approval gate", () => {
  it("accepts the UI's already-reviewed final action without opening another window", async () => {
    await expect(new ReviewedWriteApprovalGate().approve(request)).resolves.toBeUndefined();
  });

  // STATIC COUPLING REGISTRY: this negative source check records the intentional
  // dependency boundary; the approval call above is the runtime behavior evidence.
  describe("STATIC COUPLING REGISTRY: approval dependency boundary", () => {
    it("does not retain a Windows approval helper dependency", async () => {
      const source = await readFile(path.resolve("server/src/write-approval.ts"), "utf8");
      expect(source).toContain("ReviewedWriteApprovalGate");
      expect(source).not.toContain("powershell.exe");
      expect(source).not.toContain("windows-write-approval");
    });
  });
});
