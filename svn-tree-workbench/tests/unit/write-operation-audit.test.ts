import { describe, expect, it } from "vitest";
import { WRITE_OPERATION_AUDIT, requireWriteOperationAudit, type AuditedWriteKind } from "../../server/src/write-operation-audit.js";

const expectedKinds = [
  "checkout", "update", "switch", "relocate",
  "add", "delete", "move", "rename", "commit",
  "lock", "unlock", "cleanup", "resolve", "revert", "recovery-restore", "ignore",
  "branch", "tag", "merge", "property-set", "property-delete", "patch-apply",
  "conflict-edit", "automation-profile-mutation", "automation-run",
] as const satisfies readonly AuditedWriteKind[];

describe("write operation audit registry", () => {
  it("covers every SVN write, conflict editor, and automation entry without an unreviewed gap", () => {
    expect(Object.keys(WRITE_OPERATION_AUDIT).sort()).toEqual([...expectedKinds].sort());
    for (const kind of expectedKinds) {
      const record = requireWriteOperationAudit(kind);
      expect(record.executeRoute).toMatch(/^\/api\//u);
      expect(record.isolatedEvidence.length).toBeGreaterThan(0);
      expect(record.requiredChecks).toEqual([
        "input-policy",
        "identity-scope",
        "freshness-or-revalidation",
        "single-owner-or-store-lock",
        "failure-cancellation-release",
        "postflight-or-terminal-semantics",
      ]);
    }
  });
});
