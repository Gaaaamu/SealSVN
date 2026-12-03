import { describe, expect, it } from "vitest";
import { repositoryLockHints } from "../../ui/src/lib/repository-locks.js";
import type { RepositoryStatusSnapshot, WorkingCopyInfo } from "../../ui/src/types.js";

const info: WorkingCopyInfo = { scopePath: "D:\\fixture", workingCopyRoot: "D:\\fixture", repositoryRoot: "https://example.test/repo", repositoryUrl: "https://example.test/repo/trunk", repositoryUuid: "repo", revision: 1 };
function snapshot(locked = true): RepositoryStatusSnapshot {
  return { info, generatedAt: "2026-10-14T00:00:00Z", includeExternals: false, hasRemoteChanges: false, groups: [{
    kind: "working-copy", path: ".", scopePath: info.scopePath, target: info,
    items: [{ path: "asset.uasset", absolutePath: "D:\\fixture\\asset.uasset", name: "asset.uasset", itemStatus: "modified", propertyStatus: "none", isVersioned: true, isDirectory: false, treeConflicted: false, repositoryItemStatus: "none", repositoryPropertyStatus: "none", outOfDate: false,
      ...(locked ? { repositoryLock: { owner: "qa_lock_owner", comment: "Editing", created: "2026-10-14T00:00:00Z" } } : {}),
    }],
  }] };
}

describe("repository lock display metadata", () => {
  it("shows a remote lock on a locally modified file without a local lock", () => {
    expect(repositoryLockHints(info, { snapshot: snapshot(), stale: false, checkState: { state: "complete" } }).get("asset.uasset"))
      .toMatchObject({ lock: { owner: "qa_lock_owner", comment: "Editing" }, stale: false });
  });

  it("keeps known locks marked unverified when a failed or partial check cannot cover their paths", () => {
    const previous = snapshot();
    const incomplete = { ...snapshot(), groups: [] };
    for (const state of ["failed", "partial", "checking", "cancelled"] as const) {
      expect(repositoryLockHints(info, { snapshot: incomplete, stale: true, checkState: { state } }, previous).get("asset.uasset"))
        .toMatchObject({ lock: { owner: "qa_lock_owner" }, stale: true });
    }
  });

  it("clears a known lock after a complete check and overrides a stale local token", () => {
    expect(repositoryLockHints(info, { snapshot: snapshot(false), stale: false, checkState: { state: "complete" } }, snapshot()).get("asset.uasset"))
      .toEqual({ lock: undefined, stale: false });
    expect(repositoryLockHints(info, { snapshot: { ...snapshot(), groups: [] }, stale: false, checkState: { state: "complete" } }, snapshot()).size).toBe(0);
  });

  it("does not carry locks across working copies or repository switches", () => {
    for (const changed of [{ ...info, scopePath: "D:\\other" }, { ...info, repositoryUuid: "other" }, { ...info, repositoryUrl: "https://example.test/repo/branch" }]) {
      expect(repositoryLockHints(changed, { snapshot: snapshot(), stale: true, checkState: { state: "failed" } }, snapshot()).size).toBe(0);
    }
    const posix = { ...info, scopePath: "/work/Case", workingCopyRoot: "/work/Case" };
    expect(repositoryLockHints({ ...posix, scopePath: "/work/case" }, {
      snapshot: { ...snapshot(), info: posix }, stale: false, checkState: { state: "complete" },
    }).size).toBe(0);
  });
});
