import { useEffect, useMemo, useRef } from "preact/hooks";
import { repositoryLockHints, type RepositoryLockState } from "../lib/repository-locks";
import type { RepositoryStatusSnapshot, WorkingCopyInfo } from "../types";

export function useRepositoryLocks(info: WorkingCopyInfo | undefined, repository: RepositoryLockState | undefined) {
  const completeSnapshot = useRef<RepositoryStatusSnapshot>();
  const locks = useMemo(() => info ? repositoryLockHints(info, repository, repository?.previousComplete ?? completeSnapshot.current) : undefined,
    [info, repository?.snapshot, repository?.previousComplete, repository?.stale, repository?.checkState.state]);
  useEffect(() => {
    if (repository?.snapshot && !repository.stale && repository.checkState.state === "complete") completeSnapshot.current = repository.snapshot;
  }, [repository?.snapshot, repository?.stale, repository?.checkState.state]);
  return locks;
}
