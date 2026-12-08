import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { ResolveNotice, ShowNotice } from "./useNoticeCoordinator";
import { mergeConflictInventory } from "../lib/conflict-inventory";
import { compareCaseInsensitiveText } from "../lib/text-sort";
import { awaitLatestRefresh, type SupersedableRefreshResult } from "../lib/latest-refresh";
import { reportStatusRefreshFailure } from "../lib/status-refresh-failure";
import {
  beginStatusRefreshRequest,
  createStatusRefreshRequestGate,
  finishStatusRefreshRequest,
  invalidateStatusRefreshRequests,
  statusRefreshRequestIsCurrent,
} from "../lib/status-refresh-request";
import { documentTranslator } from "../i18n";
import type { ConflictInventory, RepositoryCheckState, RepositoryStatusSnapshot, StatusSnapshot } from "../types";

export interface WorkingCopyRefreshResult {
  snapshot: StatusSnapshot;
  conflictInventory?: ConflictInventory;
}

type ConflictRefreshResult = SupersedableRefreshResult<ConflictInventory>;

/**
 * What a running refresh is waiting for, shown while it runs. The working-copy
 * scan can take minutes on a large copy with a cold file cache; SVN reports no
 * progress of its own, so the step and the time spent are what is known.
 */
export interface RefreshProgress {
  phase: "local" | "conflicts";
  startedAt: number;
}

/**
 * How a postflight refresh ended. `superseded` is deliberately neither success
 * nor failure: a newer request replaced this one, so nothing was verified and
 * the caller must not treat the absence of an error as proof of a safe state.
 */
export type PostflightRefreshOutcome = "verified" | "superseded" | "failed";

export interface PostflightRefreshResult {
  conflictInventory?: ConflictInventory;
  refreshFailed: boolean;
  outcome: PostflightRefreshOutcome;
}

export interface WorkingCopyRefreshCoordinatorOptions {
  api: ApiClient;
  scopePath?: string;
  includeExternals: boolean;
  reportRepositoryErrors?: boolean;
  onStatusSnapshot: (snapshot: StatusSnapshot) => void;
  onNotice: ShowNotice;
  onResolveNotice?: ResolveNotice;
}

export function useWorkingCopyRefreshCoordinator({
  api,
  scopePath,
  includeExternals,
  reportRepositoryErrors = true,
  onStatusSnapshot,
  onNotice,
  onResolveNotice,
}: WorkingCopyRefreshCoordinatorOptions) {
  const [conflictInventory, setConflictInventory] = useState<ConflictInventory>();
  const [scanningConflicts, setScanningConflicts] = useState(false);
  const [conflictScanFailed, setConflictScanFailed] = useState(false);
  const [repositorySnapshot, setRepositorySnapshot] = useState<RepositoryStatusSnapshot>();
  const completeRepositorySnapshot = useRef<RepositoryStatusSnapshot>();
  const [repositoryStale, setRepositoryStale] = useState(false);
  const [repositoryCheckState, setRepositoryCheckState] = useState<RepositoryCheckState>({ state: "unchecked" });
  const [refreshProgress, setRefreshProgress] = useState<RefreshProgress>();
  const refreshing = refreshProgress !== undefined;
  // A request that replaces one still scanning shares that scan on the
  // server, so the wait shown keeps counting from when it began.
  const startLocalScan = useCallback(() => setRefreshProgress((current) => ({
    phase: "local",
    startedAt: current?.phase === "local" ? current.startedAt : Date.now(),
  })), []);
  const localScanDone = useCallback(() => setRefreshProgress((current) => current && { ...current, phase: "conflicts" }), []);
  useEffect(() => {
    if (repositorySnapshot && !repositoryStale && repositoryCheckState.state === "complete") completeRepositorySnapshot.current = repositorySnapshot;
  }, [repositorySnapshot, repositoryStale, repositoryCheckState.state]);
  const statusRequests = useRef(createStatusRefreshRequestGate());
  const conflictGeneration = useRef(0);
  const conflictController = useRef<AbortController>();
  const conflictPromise = useRef<Promise<ConflictRefreshResult>>();
  const conflictInventoryReference = useRef<ConflictInventory>();
  const repositoryGeneration = useRef(0);
  const repositoryGenerationOwner = useRef<AbortController>();

  /**
   * Starts a new Incoming result generation; results of older ones are
   * ignored. A Repository Check passes its controller, so a newer Refresh or
   * check also stops its SVN process instead of letting it run unseen.
   */
  const beginRepositorySnapshotGeneration = useCallback((owner?: AbortController) => {
    if (repositoryGenerationOwner.current !== owner) repositoryGenerationOwner.current?.abort();
    repositoryGenerationOwner.current = owner;
    repositoryGeneration.current += 1;
    return repositoryGeneration.current;
  }, []);

  const isRepositorySnapshotGenerationCurrent = useCallback((generation: number) => (
    repositoryGeneration.current === generation
  ), []);

  const getRepositorySnapshotGeneration = useCallback(() => repositoryGeneration.current, []);

  const commitConflictInventory = useCallback((next: ConflictInventory): ConflictInventory => {
    const merged = mergeConflictInventory(conflictInventoryReference.current, next);
    conflictInventoryReference.current = merged;
    setConflictInventory(merged);
    return merged;
  }, []);

  const getConflictInventory = useCallback(() => conflictInventoryReference.current, []);
  const markConflictScanFailed = useCallback(() => setConflictScanFailed(true), []);

  const refreshConflictInventory = useCallback((
    reportError = true,
    showActivity = true,
    allowOpeningSession = false,
  ): Promise<ConflictRefreshResult> => {
    if (!scopePath && !allowOpeningSession) return Promise.resolve({ state: "failed" });
    const generation = conflictGeneration.current + 1;
    conflictGeneration.current = generation;
    conflictController.current?.abort();
    const controller = new AbortController();
    conflictController.current = controller;
    setScanningConflicts(showActivity);
    const pending = (async (): Promise<ConflictRefreshResult> => {
      try {
        const next = await api.conflicts(controller.signal);
        if (generation !== conflictGeneration.current) return { state: "superseded" };
        const inventory = commitConflictInventory(next);
        setConflictScanFailed(next.state !== "complete");
        if (next.state === "complete" && scopePath) onResolveNotice?.({ reason: "conflict-scan", scope: scopePath });
        return { state: "complete", value: inventory };
      } catch (error) {
        if (generation !== conflictGeneration.current) return { state: "superseded" };
        setConflictScanFailed(true);
        if (reportError) {
          onNotice(error instanceof Error ? error.message : documentTranslator()("refresh.conflictsFailed"), "error", { reason: "conflict-scan", scope: scopePath ?? "opening" });
        }
        return { state: "failed" };
      } finally {
        if (generation === conflictGeneration.current) setScanningConflicts(false);
      }
    })();
    conflictPromise.current = pending;
    return pending;
  }, [api, commitConflictInventory, onNotice, onResolveNotice, scopePath]);

  const refreshInitialConflictInventory = useCallback(() => (
    refreshConflictInventory(false, true, true)
  ), [refreshConflictInventory]);

  const refreshStatus = useCallback(async (reportError = true): Promise<WorkingCopyRefreshResult | undefined> => {
    if (!scopePath) return undefined;
    // Startup and postflight conflict scans use their own endpoint. A normal
    // Refresh supersedes either one so its atomic overview remains the only
    // result allowed to update conflict state.
    conflictGeneration.current += 1;
    conflictController.current?.abort();
    conflictController.current = undefined;
    setScanningConflicts(false);
    const request = beginStatusRefreshRequest(statusRequests.current);
    const remoteGeneration = beginRepositorySnapshotGeneration();
    setRepositoryCheckState({ state: "checking" });
    startLocalScan();
    // A newer Refresh starts its own check; anything else that replaces this
    // request (a job's postflight, a scope change) leaves Incoming unchecked,
    // so it is shown as cancelled and can be checked again.
    const settleSuperseded = () => {
      if (!isRepositorySnapshotGenerationCurrent(remoteGeneration)) return undefined;
      setRepositoryStale(Boolean(repositorySnapshot));
      setRepositoryCheckState({ state: "cancelled" });
      return undefined;
    };
    try {
      // Local results arrive before the remote check finishes; show each at
      // once so a slow repository holds back neither the Changes view nor the
      // conflict list. Refresh is available again from then on: a new one
      // simply replaces the remote check still running.
      let deliveredLocal: StatusSnapshot | undefined;
      let deliveredConflicts: ConflictInventory | undefined;
      const showLocal = (snapshot: StatusSnapshot) => {
        if (!statusRefreshRequestIsCurrent(statusRequests.current, request)) return;
        deliveredLocal = snapshot;
        localScanDone();
        onStatusSnapshot(snapshot);
        onResolveNotice?.({ reason: "status-refresh", scope: scopePath });
      };
      const showConflicts = (inventory: ConflictInventory) => {
        if (!statusRefreshRequestIsCurrent(statusRequests.current, request)) return;
        deliveredConflicts = inventory;
        commitConflictInventory(inventory);
        setConflictScanFailed(inventory.state !== "complete");
        if (inventory.state === "complete") onResolveNotice?.({ reason: "conflict-scan", scope: scopePath });
        setRefreshProgress(undefined);
      };
      const overview = await api.refreshOverview(includeExternals, request.controller.signal, showLocal, showConflicts);
      if (!statusRefreshRequestIsCurrent(statusRequests.current, request)) return settleSuperseded();
      const next = overview.local.snapshot;
      if (deliveredLocal !== next) showLocal(next);
      const inventory = deliveredConflicts ?? overview.conflicts;
      if (!deliveredConflicts) showConflicts(inventory);
      if (isRepositorySnapshotGenerationCurrent(remoteGeneration)) {
        setRepositoryCheckState({ state: overview.repository.state, issues: overview.repository.issues });
        if (overview.repository.state === "complete") onResolveNotice?.({ reason: `repository-check:${includeExternals}`, scope: scopePath });
      }
      if (overview.repository.snapshot) {
        if (isRepositorySnapshotGenerationCurrent(remoteGeneration)) {
          setRepositorySnapshot(overview.repository.snapshot);
          setRepositoryStale(overview.repository.state !== "complete");
        }
        if (isRepositorySnapshotGenerationCurrent(remoteGeneration) && overview.repository.state === "partial" && reportError && reportRepositoryErrors) {
          const detail = overview.repository.issues[0]?.message;
          onNotice(
            detail
              ? documentTranslator()("refresh.remoteWarningsDetail", { detail })
              : documentTranslator()("refresh.remoteWarnings"),
            "error",
            { reason: `repository-check:${includeExternals}`, scope: scopePath },
          );
        }
      } else if (isRepositorySnapshotGenerationCurrent(remoteGeneration)) {
        setRepositoryStale(Boolean(repositorySnapshot));
        if (reportError && reportRepositoryErrors) {
          const detail = overview.repository.issues[0]?.message;
          onNotice(
            detail
              ? documentTranslator()("refresh.remoteFailedDetail", { detail })
              : documentTranslator()("refresh.remoteFailed"),
            "error",
            { reason: `repository-check:${includeExternals}`, scope: scopePath },
          );
        }
      }
      return {
        snapshot: next,
        conflictInventory: inventory,
      };
    } catch (error) {
      if (!statusRefreshRequestIsCurrent(statusRequests.current, request)) return settleSuperseded();
      if (isRepositorySnapshotGenerationCurrent(remoteGeneration)) {
        setRepositoryStale(true);
        setRepositoryCheckState({ state: "failed", issues: [{ ownerPath: scopePath, message: error instanceof Error ? error.message : String(error) }] });
      }
      return reportStatusRefreshFailure(error, reportError, (message, tone) => onNotice(message, tone, { reason: "status-refresh", scope: scopePath }));
    } finally {
      if (finishStatusRefreshRequest(statusRequests.current, request)) setRefreshProgress(undefined);
    }
  }, [
    api,
    beginRepositorySnapshotGeneration,
    commitConflictInventory,
    includeExternals,
    isRepositorySnapshotGenerationCurrent,
    localScanDone,
    onNotice,
    onResolveNotice,
    onStatusSnapshot,
    repositorySnapshot,
    reportRepositoryErrors,
    scopePath,
    startLocalScan,
  ]);

  const refreshAfterJob = useCallback(async (): Promise<PostflightRefreshResult> => {
    const request = beginStatusRefreshRequest(statusRequests.current);
    const statusRequest = api.status(request.controller.signal);
    const conflictRequest = refreshConflictInventory(false);
    let refreshFailed = false;
    startLocalScan();
    try {
      try {
        const next = await statusRequest;
        if (statusRefreshRequestIsCurrent(statusRequests.current, request)) {
          localScanDone();
          onStatusSnapshot(next);
          setRepositoryStale(Boolean(repositorySnapshot));
        }
      } catch {
        if (statusRefreshRequestIsCurrent(statusRequests.current, request)) refreshFailed = true;
      }
      const conflictRefresh = await awaitLatestRefresh(conflictRequest, () => conflictPromise.current);
      if (conflictRefresh.state !== "complete") return { refreshFailed: true, outcome: "failed" };
      // A refresh this job's request no longer owns verified nothing, so it is
      // reported as superseded rather than as a clean result.
      if (!statusRefreshRequestIsCurrent(statusRequests.current, request)) {
        return { conflictInventory: conflictRefresh.value, refreshFailed: false, outcome: "superseded" };
      }
      return {
        conflictInventory: conflictRefresh.value,
        refreshFailed,
        outcome: refreshFailed ? "failed" : "verified",
      };
    } finally {
      if (finishStatusRefreshRequest(statusRequests.current, request)) setRefreshProgress(undefined);
    }
  }, [api, localScanDone, onStatusSnapshot, refreshConflictInventory, repositorySnapshot, startLocalScan]);

  const conflictedPaths = useMemo(
    () => [...new Set(conflictInventory?.conflicts.map((item) => item.path) ?? [])]
      .sort(compareCaseInsensitiveText),
    [conflictInventory?.conflicts],
  );
  const staleConflictedPaths = useMemo(
    () => new Set(conflictInventory?.conflicts.filter((item) => item.stale).map((item) => item.path) ?? []),
    [conflictInventory?.conflicts],
  );

  useEffect(() => () => {
    invalidateStatusRefreshRequests(statusRequests.current);
    // The refresh this ends can no longer finish for this scope.
    setRefreshProgress(undefined);
    conflictGeneration.current += 1;
    conflictController.current?.abort();
    // Incoming results of the previous scope must not land in the next one.
    beginRepositorySnapshotGeneration();
  }, [beginRepositorySnapshotGeneration, scopePath]);

  return {
    conflictInventory,
    scanningConflicts,
    conflictScanFailed,
    repositorySnapshot,
    lastCompleteRepositorySnapshot: completeRepositorySnapshot.current,
    repositoryStale,
    repositoryCheckState,
    setRepositoryCheckState,
    refreshing,
    refreshProgress,
    conflictedPaths,
    staleConflictedPaths,
    setRepositorySnapshot,
    setRepositoryStale,
    beginRepositorySnapshotGeneration,
    isRepositorySnapshotGenerationCurrent,
    getRepositorySnapshotGeneration,
    refreshConflictInventory,
    refreshInitialConflictInventory,
    refreshStatus,
    refreshAfterJob,
    getConflictInventory,
    markConflictScanFailed,
  };
}
