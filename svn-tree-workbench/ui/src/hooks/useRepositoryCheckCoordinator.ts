import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { ResolveNotice, ShowNotice } from "./useNoticeCoordinator";
import {
  repositoryCheckRequestIsCurrent,
  type RepositoryCheckRequest,
} from "../lib/repository-check-request";
import { documentTranslator } from "../i18n";
import type { RepositoryCheckState, RepositoryStatusSnapshot } from "../types";

export interface RepositoryCheckCoordinatorOptions {
  api: ApiClient;
  scopePath?: string;
  includeExternals: boolean;
  navigateToIncoming: () => Promise<boolean>;
  onSnapshot: (snapshot: RepositoryStatusSnapshot) => void;
  onStaleChange: (stale: boolean) => void;
  onCheckStateChange?: (state: RepositoryCheckState) => void;
  /** Passing the check's controller lets a newer Refresh stop its SVN process. */
  beginRepositorySnapshotGeneration: (owner?: AbortController) => number;
  getRepositorySnapshotGeneration: () => number;
  onAuthenticationRequired: (error: unknown, retry: () => Promise<void>) => boolean;
  onNotice: ShowNotice;
  onResolveNotice?: ResolveNotice;
}

export function useRepositoryCheckCoordinator({
  api,
  scopePath,
  includeExternals,
  navigateToIncoming,
  onSnapshot,
  onStaleChange,
  onCheckStateChange,
  beginRepositorySnapshotGeneration,
  getRepositorySnapshotGeneration,
  onAuthenticationRequired,
  onNotice,
  onResolveNotice,
}: RepositoryCheckCoordinatorOptions) {
  const [checkingRepository, setCheckingRepository] = useState(false);
  const controllerReference = useRef<AbortController>();
  const requestIdReference = useRef(0);

  const cancelRepositoryCheck = useCallback(() => {
    controllerReference.current?.abort();
  }, []);

  const checkRepository = useCallback(async (openIncoming = true): Promise<void> => {
    if (!scopePath) return;
    if (openIncoming && !await navigateToIncoming()) return;
    controllerReference.current?.abort();
    const controller = new AbortController();
    const requestId = requestIdReference.current + 1;
    requestIdReference.current = requestId;
    const snapshotGeneration = beginRepositorySnapshotGeneration(controller);
    controllerReference.current = controller;
    const request: RepositoryCheckRequest = { controller, requestId, snapshotGeneration };
    const requestIsCurrent = () => repositoryCheckRequestIsCurrent({
      requestId: requestIdReference.current,
      snapshotGeneration: getRepositorySnapshotGeneration(),
    }, request);
    setCheckingRepository(true);
    onCheckStateChange?.({ state: "checking" });
    try {
      const next = await api.repositoryStatus(includeExternals, controller.signal);
      if (!requestIsCurrent()) return;
      onSnapshot(next);
      onStaleChange(false);
      onCheckStateChange?.({ state: "complete" });
      onResolveNotice?.({ reason: `repository-check:${includeExternals}`, scope: scopePath });
    } catch (error) {
      if (!requestIsCurrent()) return;
      onStaleChange(true);
      onCheckStateChange?.({ state: "failed", issues: [{ ownerPath: scopePath, message: error instanceof Error ? error.message : String(error) }] });
      if (!onAuthenticationRequired(error, async () => {
        if (!requestIsCurrent()) return;
        await checkRepository(openIncoming);
      }) && !openIncoming) {
        onNotice(error instanceof Error ? error.message : documentTranslator()("refresh.repositoryFailed"), "error", { reason: `repository-check:${includeExternals}`, scope: scopePath });
      }
    } finally {
      if (controller.signal.aborted && snapshotGeneration === getRepositorySnapshotGeneration()) {
        onStaleChange(true);
        onCheckStateChange?.({ state: "cancelled" });
      }
      if (requestIdReference.current === requestId) {
        controllerReference.current = undefined;
        setCheckingRepository(false);
      }
    }
  }, [
    api,
    beginRepositorySnapshotGeneration,
    includeExternals,
    navigateToIncoming,
    onAuthenticationRequired,
    onNotice,
    onResolveNotice,
    onSnapshot,
    onStaleChange,
    onCheckStateChange,
    scopePath,
  ]);

  useEffect(() => () => {
    controllerReference.current?.abort();
    controllerReference.current = undefined;
    requestIdReference.current += 1;
    beginRepositorySnapshotGeneration();
  }, [beginRepositorySnapshotGeneration, scopePath]);

  return {
    checkingRepository,
    checkRepository,
    cancelRepositoryCheck,
  };
}
