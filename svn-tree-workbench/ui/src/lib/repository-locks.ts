import type { RepositoryCheckState, RepositoryStatusSnapshot, StatusItem, WorkingCopyInfo } from "../types.js";

export interface RepositoryLockState {
  snapshot?: RepositoryStatusSnapshot;
  previousComplete?: RepositoryStatusSnapshot;
  stale: boolean;
  checkState: RepositoryCheckState;
}

export interface RepositoryLockHint {
  lock?: StatusItem["lock"];
  stale: boolean;
}

const nativeKey = (value: string) => {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:\//iu.test(normalized) || normalized.startsWith("//")
    ? normalized.toLocaleLowerCase("en-US") : normalized;
};

function sameScope(info: WorkingCopyInfo, snapshot?: RepositoryStatusSnapshot): snapshot is RepositoryStatusSnapshot {
  return Boolean(snapshot && snapshot.info.repositoryUuid === info.repositoryUuid
    && snapshot.info.repositoryUrl === info.repositoryUrl
    && nativeKey(snapshot.info.scopePath) === nativeKey(info.scopePath)
    && nativeKey(snapshot.info.workingCopyRoot) === nativeKey(info.workingCopyRoot));
}

/** Display metadata only: it never changes local status, selection or write approval. */
export function repositoryLockHints(
  info: WorkingCopyInfo,
  repository: RepositoryLockState | undefined,
  previousComplete?: RepositoryStatusSnapshot,
): ReadonlyMap<string, RepositoryLockHint> {
  const hints = new Map<string, RepositoryLockHint>();
  const stale = !repository || repository.stale || repository.checkState.state !== "complete";
  const add = (snapshot: RepositoryStatusSnapshot) => {
    for (const group of snapshot.groups) for (const item of group.items) {
      // An explicit absent repository lock overrides a stale local lock token.
      hints.set(item.path, { lock: item.repositoryLock, stale });
    }
  };
  // An incomplete check cannot prove that a previously observed lock disappeared.
  if (stale && sameScope(info, previousComplete)) add(previousComplete);
  if (sameScope(info, repository?.snapshot)) add(repository.snapshot);
  return hints;
}
