import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import {
  canOpenOperationProgress,
  closeActiveJobPresentation,
  serializeActiveJobPresentation,
  type ActiveJobPresentation,
} from "../lib/active-job-presentation";
import {
  classifyConflictPostflight,
  type ConflictPostflightOutcome,
} from "../lib/conflict-postflight";
import {
  nextConflictTargetId,
  type ConflictInventoryPostflight,
} from "../lib/conflict-navigation";
import { JobUiLifecycleRegistry } from "../lib/job-ui-lifecycle";
import { operationLabelKey } from "../lib/operation-feedback";
import { revertOutcome, revertOutcomeNoticeKey, revertOutcomeTone } from "../lib/revert-outcome";
import { documentTranslator } from "../i18n";
import {
  mergeOperationEventPages,
} from "../lib/operation-output";
import type { CredentialRetry } from "../lib/credential-retry-queue";
import type {
  ConflictInventory,
  OperationJobEvent,
  OperationJobSnapshot,
} from "../types";
import type { PostflightRefreshResult } from "./useWorkingCopyRefreshCoordinator";

const TERMINAL_JOB_STATES = new Set(["succeeded", "failed", "cancelled"]);

export interface InlineResolveContext {
  jobId: string;
  parentJobId: string;
  path: string;
  previousPaths: string[];
}

export interface StartOperationJobOptions {
  authenticationRetry?: CredentialRetry;
  commitDraftRevision?: number;
}

export interface OperationJobCoordinatorOptions {
  api: ApiClient;
  hasWorkingCopy: boolean;
  hasRepositorySnapshot: boolean;
  conflictInventory?: ConflictInventory;
  foregroundDialogOpen: boolean;
  isConflictEditorActive: () => boolean;
  presentationStorageKey: () => string;
  inlineResolveStorageKey: () => string;
  refreshAfterJob: () => Promise<PostflightRefreshResult>;
  checkRepository: () => Promise<void>;
  onConflictScanFailed: () => void;
  onRepositoryStale: (stale: boolean) => void;
  onSessionInvalidated: () => Promise<void>;
  onRelocateCompleted: () => void;
  onCommitSettled: (job: OperationJobSnapshot) => void;
  onCommitStarted: (job: OperationJobSnapshot, draftRevision: number) => void;
  onNotice: (message: string, tone?: "success" | "error") => void;
}

function isTerminalJob(job: OperationJobSnapshot): boolean {
  return TERMINAL_JOB_STATES.has(job.state);
}

function operationLabel(kind: string): string {
  return documentTranslator()(operationLabelKey(kind));
}

/**
 * Owns the operation-job lifecycle as a single state machine. App receives
 * view data and semantic commands, but never keeps a parallel controller,
 * polling timer, transcript cursor, or presentation ref for the same job.
 */
export function useOperationJobCoordinator({
  api,
  hasWorkingCopy,
  hasRepositorySnapshot,
  conflictInventory,
  foregroundDialogOpen,
  isConflictEditorActive,
  presentationStorageKey,
  inlineResolveStorageKey,
  refreshAfterJob,
  checkRepository,
  onConflictScanFailed,
  onRepositoryStale,
  onSessionInvalidated,
  onRelocateCompleted,
  onCommitSettled,
  onCommitStarted,
  onNotice,
}: OperationJobCoordinatorOptions) {
  const [activeJob, setActiveJob] = useState<OperationJobSnapshot>();
  const [presentedOperationJob, setPresentedOperationJob] = useState<OperationJobSnapshot>();
  const [presentedPostflightReady, setPresentedPostflightReady] = useState(false);
  const [activeInlineJob, setActiveInlineJob] = useState<OperationJobSnapshot>();
  const [inlinePostflightPending, setInlinePostflightPending] = useState(false);
  const [operationEvents, setOperationEvents] = useState<OperationJobEvent[]>([]);
  const [resolvedConflictPaths, setResolvedConflictPaths] = useState<string[]>([]);
  const [transcriptTruncated, setTranscriptTruncated] = useState(false);
  const [transcriptLoadFailed, setTranscriptLoadFailed] = useState(false);
  const [transcriptRetryAttempt, setTranscriptRetryAttempt] = useState(0);
  const [droppedTranscriptEventCount, setDroppedTranscriptEventCount] = useState(0);
  const [focusedConflictPath, setFocusedConflictPath] = useState<string>();
  const [jobPresentation, setJobPresentation] = useState<ActiveJobPresentation>();
  const [conflictAttention, setConflictAttention] = useState<{
    jobId: string;
    outcome: ConflictPostflightOutcome;
  }>();
  const [conflictPostflight, setConflictPostflight] = useState<ConflictInventoryPostflight>();

  const lifecycle = useRef(new JobUiLifecycleRegistry<CredentialRetry>());
  const activeJobReference = useRef<OperationJobSnapshot>();
  const presentedJobReference = useRef<OperationJobSnapshot>();
  const presentationReference = useRef<ActiveJobPresentation>();
  const transcriptGeneration = useRef(0);
  const transcriptCursor = useRef<{ jobId: string; sequence: number }>();
  const inlineResolveContexts = useRef(new Map<string, InlineResolveContext>());
  const conflictEditorContinuations = useRef(new Set<string>());

  const setPresentedJob = useCallback((job: OperationJobSnapshot | undefined) => {
    presentedJobReference.current = job;
    setPresentedOperationJob(job);
  }, []);

  const rememberJobPresentation = useCallback((next: ActiveJobPresentation) => {
    presentationReference.current = next;
    setJobPresentation(next);
    window.sessionStorage.setItem(presentationStorageKey(), serializeActiveJobPresentation(next));
  }, [presentationStorageKey]);

  const forgetJobPresentation = useCallback((jobId?: string) => {
    if (jobId && presentationReference.current?.id !== jobId) return;
    presentationReference.current = undefined;
    setJobPresentation(undefined);
    window.sessionStorage.removeItem(presentationStorageKey());
  }, [presentationStorageKey]);

  const updateTrackedJob = useCallback((job: OperationJobSnapshot) => {
    if (activeJobReference.current?.id === job.id) {
      activeJobReference.current = job;
      setActiveJob(job);
    }
    setActiveInlineJob((current) => current?.id === job.id ? job : current);
    if (presentedJobReference.current?.id === job.id) setPresentedJob(job);
  }, [setPresentedJob]);

  const startJob = useCallback((job: OperationJobSnapshot, options: StartOperationJobOptions = {}) => {
    lifecycle.current.startJob(job.id, options.authenticationRetry);
    activeJobReference.current = job;
    setActiveJob(job);
    window.sessionStorage.removeItem(inlineResolveStorageKey());
    setPresentedJob(job);
    setPresentedPostflightReady(false);
    setActiveInlineJob(undefined);
    setInlinePostflightPending(false);
    setOperationEvents(job.recentEvents);
    setResolvedConflictPaths([]);
    setTranscriptTruncated(false);
    setTranscriptLoadFailed(false);
    setTranscriptRetryAttempt(0);
    setDroppedTranscriptEventCount(0);
    setFocusedConflictPath(undefined);
    setConflictAttention(undefined);
    setConflictPostflight(undefined);
    rememberJobPresentation({
      id: job.id,
      visible: true,
      acknowledged: false,
      postflightPending: true,
    });
    if (job.kind === "commit" && options.commitDraftRevision !== undefined) {
      onCommitStarted(job, options.commitDraftRevision);
    }
  }, [inlineResolveStorageKey, onCommitStarted, rememberJobPresentation, setPresentedJob]);

  const startConflictEditorJob = useCallback((job: OperationJobSnapshot) => {
    conflictEditorContinuations.current.add(job.id);
    startJob(job);
  }, [startJob]);

  const startInlineResolveJob = useCallback((job: OperationJobSnapshot, context: InlineResolveContext) => {
    inlineResolveContexts.current.set(job.id, context);
    window.sessionStorage.setItem(inlineResolveStorageKey(), JSON.stringify(context));
    lifecycle.current.startJob(job.id);
    activeJobReference.current = job;
    setActiveJob(job);
    setActiveInlineJob(job);
    setFocusedConflictPath(context.path);
    setConflictPostflight(undefined);
    setInlinePostflightPending(true);
  }, [inlineResolveStorageKey]);

  const restoreJob = useCallback((
    job: OperationJobSnapshot | undefined,
    presentation: ActiveJobPresentation | undefined,
    inlineContext: InlineResolveContext | undefined,
  ) => {
    if (!job || !presentation) {
      setPresentedJob(undefined);
      setPresentedPostflightReady(false);
      forgetJobPresentation();
      return;
    }
    lifecycle.current.startJob(job.id);
    setPresentedJob(job);
    setPresentedPostflightReady(false);
    setOperationEvents(job.recentEvents);
    setResolvedConflictPaths([]);
    setTranscriptLoadFailed(false);
    setTranscriptRetryAttempt(0);
    activeJobReference.current = job;
    setActiveJob(job);
    if (inlineContext) {
      inlineResolveContexts.current.set(job.id, inlineContext);
      setActiveInlineJob(job);
      setInlinePostflightPending(true);
      setFocusedConflictPath(inlineContext.path);
    }
    rememberJobPresentation(presentation);
  }, [forgetJobPresentation, rememberJobPresentation, setPresentedJob]);

  useEffect(() => {
    const job = presentedOperationJob;
    const generation = transcriptGeneration.current + 1;
    transcriptGeneration.current = generation;
    if (!job) {
      transcriptCursor.current = undefined;
      setOperationEvents([]);
      setTranscriptTruncated(false);
      setTranscriptLoadFailed(false);
      setTranscriptRetryAttempt(0);
      setDroppedTranscriptEventCount(0);
      return;
    }

    const cursor = transcriptCursor.current;
    let afterSequence = cursor?.jobId === job.id ? cursor.sequence : 0;
    if (cursor?.jobId !== job.id) {
      transcriptCursor.current = { jobId: job.id, sequence: 0 };
      setOperationEvents(job.recentEvents);
      setTranscriptTruncated(false);
      setTranscriptLoadFailed(false);
      setTranscriptRetryAttempt(0);
      setDroppedTranscriptEventCount(0);
    } else {
      setOperationEvents((current) => mergeOperationEventPages(current, job.recentEvents));
    }
    const controller = new AbortController();
    let retryTimer: number | undefined;

    void (async () => {
      try {
        for (;;) {
          const page = await api.jobEvents(job.id, afterSequence, 1000, controller.signal);
          if (controller.signal.aborted || generation !== transcriptGeneration.current) return;
          setTranscriptLoadFailed(false);
          setOperationEvents((current) => mergeOperationEventPages(current, page.events));
          if (page.truncated) {
            setTranscriptTruncated(true);
            setDroppedTranscriptEventCount((current) => Math.max(current, page.droppedEventCount));
          }
          const nextSequence = page.nextAfterSequence;
          if (page.hasMore && nextSequence <= afterSequence) return;
          afterSequence = nextSequence;
          transcriptCursor.current = { jobId: job.id, sequence: afterSequence };
          if (!page.hasMore) return;
        }
      } catch {
        if (!controller.signal.aborted && generation === transcriptGeneration.current) {
          setTranscriptLoadFailed(true);
          if (isTerminalJob(job) && transcriptRetryAttempt < 2) {
            retryTimer = window.setTimeout(
              () => setTranscriptRetryAttempt((current) => current + 1),
              400 * (transcriptRetryAttempt + 1),
            );
          }
        }
      }
    })();

    return () => {
      controller.abort();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [
    api,
    presentedOperationJob?.id,
    presentedOperationJob?.progress.processedItems,
    presentedOperationJob?.recentEvents.at(-1)?.sequence,
    presentedOperationJob?.state,
    transcriptRetryAttempt,
  ]);

  const finalizeJob = useCallback(async (job: OperationJobSnapshot) => {
    if (!lifecycle.current.beginFinalization(job.id)) return;
    try {
      updateTrackedJob(job);
      if (job.errorCode !== "SVN_AUTH_REQUIRED") lifecycle.current.clearAuthenticationRetry(job.id);
      if (job.kind === "automation-script") {
        if (presentedJobReference.current?.id === job.id) setPresentedPostflightReady(true);
        const presentation = presentationReference.current;
        if (presentation?.id === job.id && !presentation.visible && !presentation.acknowledged) {
          if (job.state === "succeeded") onNotice(documentTranslator()("job.completed", { operation: operationLabel(job.kind) }));
          else if (job.state === "cancelled") onNotice(documentTranslator()("job.cancelled", { operation: operationLabel(job.kind) }), "error");
          else onNotice(job.error ?? documentTranslator()("job.failed", { operation: operationLabel(job.kind) }), "error");
        }
        if (presentation?.id === job.id) {
          rememberJobPresentation({ ...presentation, postflightPending: false });
        }
        return;
      }
      onRepositoryStale(hasRepositorySnapshot);
      if (job.state === "succeeded" && job.result?.kind === "checkout" && !job.result.attachmentUncertain) {
        forgetJobPresentation(job.id);
        window.location.reload();
        return;
      }
      if (job.result?.sessionInvalidated) await onSessionInvalidated();
      if (job.kind === "relocate") onRelocateCompleted();
      if (job.result?.sessionInvalidated || job.result?.attachmentUncertain) {
        setConflictPostflight({ jobId: job.id, inventoryState: "failed" });
        if (presentedJobReference.current?.id === job.id) setPresentedPostflightReady(true);
        const presentation = presentationReference.current;
        if (presentation?.id === job.id) rememberJobPresentation({ ...presentation, postflightPending: false });
        return;
      }

      let refreshResult: PostflightRefreshResult | undefined;
      let refreshFailed = false;
      // Separate from failure: a superseded refresh means this job's safety
      // state was never checked, so nothing may treat it as verified.
      let refreshUnverified = false;
      if (hasWorkingCopy) {
        try {
          refreshResult = await refreshAfterJob();
          refreshFailed = refreshResult.refreshFailed;
          refreshUnverified = refreshResult.outcome !== "verified";
        } catch {
          refreshFailed = true;
          refreshUnverified = true;
          onConflictScanFailed();
        }
      }
      if (job.kind === "update" && job.state === "succeeded" && !refreshUnverified) {
        // Only the Incoming Changes view depends on this network read, so it
        // refreshes in the background instead of holding the update result.
        void checkRepository();
      }
      if (job.kind === "commit") onCommitSettled(job);
      // a revert can genuinely finish part of its target list, so its
      // result states what was verified instead of a generic completion notice.
      const revert = job.kind === "revert" ? revertOutcome(job) : undefined;

      const inventoryPostflightState = refreshResult?.conflictInventory?.state ?? "failed";
      setConflictPostflight({ jobId: job.id, inventoryState: inventoryPostflightState });
      const inlineResolve = inlineResolveContexts.current.get(job.id);
      if (!inlineResolve && presentedJobReference.current?.id === job.id) {
        // Only a verified refresh may claim the postflight is ready; a
        // superseded one keeps the conflict write gate closed.
        setPresentedPostflightReady(!refreshUnverified && Boolean(refreshResult?.conflictInventory));
      }
      if (inlineResolve) {
        const parent = presentedJobReference.current;
        const ownsPresentedResult = parent?.id === inlineResolve.parentJobId;
        const nextInventory = refreshResult?.conflictInventory;
        const verified = job.state === "succeeded" && !refreshFailed && nextInventory?.state === "complete";
        if (ownsPresentedResult) {
          if (verified) {
            const nextPaths = nextInventory.conflicts.map((item) => item.path);
            if (nextPaths.includes(inlineResolve.path)) {
              setResolvedConflictPaths((current) => current.filter((path) => path !== inlineResolve.path));
              setFocusedConflictPath(inlineResolve.path);
              onNotice(documentTranslator()("job.conflictRemains"), "error");
            } else {
              setResolvedConflictPaths((current) => current.includes(inlineResolve.path)
                ? current
                : [...current, inlineResolve.path]);
              setFocusedConflictPath(nextConflictTargetId(
                inlineResolve.previousPaths,
                inlineResolve.path,
                nextPaths,
              ));
            }
            if (nextPaths.length) {
              setConflictAttention({
                jobId: inlineResolve.parentJobId,
                outcome: { state: "conflicts", conflictCount: nextPaths.length, shouldReopenActivePrompt: true },
              });
            } else {
              setConflictAttention((current) => current?.jobId === inlineResolve.parentJobId ? undefined : current);
            }
            const parentPresentation = presentationReference.current;
            if (parentPresentation?.id === inlineResolve.parentJobId) {
              rememberJobPresentation({
                ...parentPresentation,
                visible: true,
                acknowledged: false,
                postflightPending: nextPaths.length > 0,
              });
            }
            setActiveInlineJob(undefined);
          } else {
            setFocusedConflictPath(inlineResolve.path);
            const parentPresentation = presentationReference.current;
            if (parentPresentation?.id === inlineResolve.parentJobId) {
              rememberJobPresentation({
                ...parentPresentation,
                visible: true,
                acknowledged: false,
                postflightPending: true,
              });
            }
            if (job.state !== "succeeded") onNotice(job.error ?? documentTranslator()("job.resolutionIncomplete"), "error");
            else if (inventoryPostflightState !== "complete") onNotice(documentTranslator()("job.scanIncompleteSelected"), "error");
          }
        }
        inlineResolveContexts.current.delete(job.id);
        window.sessionStorage.removeItem(inlineResolveStorageKey());
        setInlinePostflightPending(false);
        return;
      }

      const continuesInConflictEditor = conflictEditorContinuations.current.delete(job.id)
        && job.state === "succeeded"
        && job.result?.kind === "conflict-edit"
        && inventoryPostflightState === "complete"
        && isConflictEditorActive();
      const presentation = presentationReference.current;
      const hiddenAndUnacknowledged = presentation?.id === job.id && !presentation.visible && !presentation.acknowledged;
      const postflight = job.errorCode === "SVN_AUTH_REQUIRED"
        ? undefined
        : classifyConflictPostflight(
            job.kind,
            !refreshResult?.conflictInventory ? "scan-failed" : refreshResult.conflictInventory,
          );
      const ownsPresentation = !presentation || presentation.id === job.id;
      if (continuesInConflictEditor && ownsPresentation) {
        setConflictAttention((current) => current?.jobId === job.id ? undefined : current);
        if (refreshFailed) onNotice(documentTranslator()("job.refreshFailed", { operation: operationLabel(job.kind) }), "error");
        if (presentation?.id === job.id) {
          rememberJobPresentation({ ...presentation, visible: false, acknowledged: true, postflightPending: false });
        }
      } else if (postflight?.shouldReopenActivePrompt && ownsPresentation) {
        setConflictAttention({ jobId: job.id, outcome: postflight });
        rememberJobPresentation({
          id: job.id,
          visible: !foregroundDialogOpen,
          acknowledged: false,
          postflightPending: true,
        });
      } else {
        setConflictAttention((current) => current?.jobId === job.id ? undefined : current);
        if (postflight?.shouldReopenActivePrompt) {
          onNotice(
            postflight.state === "conflicts"
              ? documentTranslator()("job.conflictsNeedAttention", { count: postflight.conflictCount })
              : documentTranslator()("job.conflictNeedsAttention"),
            "error",
          );
        } else if (refreshFailed && !presentation?.visible) {
          onNotice(documentTranslator()("job.refreshFailed", { operation: operationLabel(job.kind) }), "error");
        } else if (revert && !presentation?.visible && !(revert.state === "failed" && job.error)) {
          // A revert states how many targets it verified and names the rest, so
          // "the job ended" never reads as "everything is restored". The status
          // refresh above already re-listed whatever is still changed, which is
          // where the user picks the remaining paths to revert again.
          onNotice(
            documentTranslator()(revertOutcomeNoticeKey(revert), {
              count: revert.completedTargets.length,
              unresolved: revert.unsettledTargets.length,
            }),
            revertOutcomeTone(revert),
          );
        } else if (hiddenAndUnacknowledged) {
          if (job.state === "succeeded") onNotice(documentTranslator()("job.completed", { operation: operationLabel(job.kind) }));
          else if (job.state === "cancelled") onNotice(documentTranslator()("job.cancelled", { operation: operationLabel(job.kind) }), "error");
          else onNotice(job.error ?? documentTranslator()("job.failed", { operation: operationLabel(job.kind) }), "error");
        }
        if (presentation?.id === job.id) rememberJobPresentation({ ...presentation, postflightPending: false });
      }
    } catch (error) {
      conflictEditorContinuations.current.delete(job.id);
      const failedInlinePostflight = inlineResolveContexts.current.delete(job.id);
      if (failedInlinePostflight) {
        window.sessionStorage.removeItem(inlineResolveStorageKey());
        setInlinePostflightPending(false);
      }
      if (presentedJobReference.current?.id === job.id) setPresentedPostflightReady(false);
      setConflictPostflight({ jobId: job.id, inventoryState: "failed" });
      onNotice(
        error instanceof Error ? error.message : documentTranslator()("job.finishCheckFailed", { operation: operationLabel(job.kind) }),
        "error",
      );
    } finally {
      lifecycle.current.completeFinalization(job.id);
    }
  }, [
    checkRepository,
    foregroundDialogOpen,
    forgetJobPresentation,
    hasRepositorySnapshot,
    hasWorkingCopy,
    inlineResolveStorageKey,
    isConflictEditorActive,
    onCommitSettled,
    onConflictScanFailed,
    onNotice,
    onRelocateCompleted,
    onRepositoryStale,
    onSessionInvalidated,
    refreshAfterJob,
    rememberJobPresentation,
    updateTrackedJob,
  ]);

  useEffect(() => {
    if (!activeJob || isTerminalJob(activeJob)) return;
    let disposed = false;
    let timer: number | undefined;
    const startedAt = Date.now();
    const poll = async () => {
      try {
        const next = await api.job(activeJob.id);
        if (disposed) return;
        updateTrackedJob(next);
        if (isTerminalJob(next)) return;
      } catch {
        // A transient read failure must not orphan a hidden or background job.
      }
      // Most commits and updates finish within a few seconds; poll closely
      // then so completion is not held back by a fixed half-second tick.
      timer = window.setTimeout(() => void poll(), Date.now() - startedAt < 3_000 ? 150 : 500);
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [activeJob?.id, activeJob?.state, api, updateTrackedJob]);

  useEffect(() => {
    if (!activeJob || !isTerminalJob(activeJob)) return;
    void finalizeJob(activeJob);
  }, [activeJob?.id, activeJob?.state, finalizeJob]);

  useEffect(() => {
    if (!conflictAttention || foregroundDialogOpen) return;
    const current = presentationReference.current;
    if (!current || current.id !== conflictAttention.jobId || current.visible || !current.postflightPending) return;
    rememberJobPresentation({ ...current, visible: true, acknowledged: false });
  }, [conflictAttention, foregroundDialogOpen, rememberJobPresentation]);

  useEffect(() => {
    const presentation = presentationReference.current;
    if (
      !presentedOperationJob
      || !isTerminalJob(presentedOperationJob)
      || activeJob?.id === presentedOperationJob.id
      || presentation?.id !== presentedOperationJob.id
      || !presentation.postflightPending
      || !conflictInventory
    ) return;
    const outcome = classifyConflictPostflight(presentedOperationJob.kind, conflictInventory);
    setPresentedPostflightReady(true);
    if (outcome?.shouldReopenActivePrompt) {
      setConflictAttention({ jobId: presentedOperationJob.id, outcome });
      return;
    }
    rememberJobPresentation({ ...presentation, postflightPending: false });
  }, [activeJob?.id, conflictInventory, presentedOperationJob, rememberJobPresentation]);

  const openJobProgress = useCallback(() => {
    const current = presentationReference.current;
    const presented = presentedJobReference.current;
    if (!current || !canOpenOperationProgress(current, presented?.id)) return;
    rememberJobPresentation({ ...current, visible: true, acknowledged: false });
  }, [rememberJobPresentation]);

  const closeJobProgress = useCallback(() => {
    const current = presentationReference.current;
    const presented = presentedJobReference.current;
    if (!current || current.id !== presented?.id || !presented) return;
    const closed = closeActiveJobPresentation(current, presented.state);
    const needsVerification = presented.remoteOutcomeNeedsVerification || presented.resultMayBePartial || presented.result?.outcome?.verificationState === "partial";
    rememberJobPresentation({ ...closed, acknowledged: needsVerification ? false : closed.acknowledged });
  }, [rememberJobPresentation]);

  const dismissJobProgress = useCallback(() => {
    const presented = presentedJobReference.current;
    if (inlinePostflightPending) {
      closeJobProgress();
      return;
    }
    setConflictAttention((current) => current?.jobId === presented?.id ? undefined : current);
    if (presented && isTerminalJob(presented) && (!activeInlineJob || isTerminalJob(activeInlineJob))) {
      setFocusedConflictPath(undefined);
      setActiveInlineJob(undefined);
      setInlinePostflightPending(false);
      setPresentedJob(undefined);
      setPresentedPostflightReady(false);
      lifecycle.current.dismissJob(presented.id);
      forgetJobPresentation(presented.id);
      return;
    }
    const current = presentationReference.current;
    if (presented && current?.id === presented.id && conflictAttention?.jobId === presented.id) {
      rememberJobPresentation({ ...closeActiveJobPresentation(current, presented.state), postflightPending: false });
      return;
    }
    closeJobProgress();
  }, [activeInlineJob, closeJobProgress, conflictAttention?.jobId, forgetJobPresentation, inlinePostflightPending, rememberJobPresentation, setPresentedJob]);

  const dismissForConflictEditor = useCallback(() => {
    const presented = presentedJobReference.current;
    setConflictAttention((current) => current?.jobId === presented?.id ? undefined : current);
    const current = presentationReference.current;
    if (presented && current?.id === presented.id) {
      lifecycle.current.dismissJob(presented.id);
      forgetJobPresentation(presented.id);
      setPresentedJob(undefined);
      setPresentedPostflightReady(false);
      setActiveInlineJob(undefined);
      setInlinePostflightPending(false);
      return;
    }
    closeJobProgress();
  }, [closeJobProgress, forgetJobPresentation, setPresentedJob]);

  const prepareAuthenticationRetry = useCallback((job: OperationJobSnapshot): CredentialRetry | undefined => {
    const owner = lifecycle.current.peekAuthenticationRetry(job.id);
    if (!owner) return undefined;
    const current = presentationReference.current;
    if (current?.id === job.id) rememberJobPresentation({ ...current, visible: false, acknowledged: false });
    return lifecycle.current.consumeAuthenticationRetry(owner);
  }, [rememberJobPresentation]);

  const cancelPresentedOperation = useCallback(async (): Promise<OperationJobSnapshot> => {
    const target = activeInlineJob && !isTerminalJob(activeInlineJob)
      ? activeInlineJob
      : presentedJobReference.current;
    if (!target) throw new Error(documentTranslator()("job.noActiveOperation"));
    const next = await api.cancelJob(target.id);
    updateTrackedJob(next);
    return next;
  }, [activeInlineJob, api, updateTrackedJob]);

  const canRetryWithCredentials = useCallback((job: OperationJobSnapshot): boolean => (
    Boolean(lifecycle.current.peekAuthenticationRetry(job.id))
  ), []);

  const getActiveJob = useCallback(() => activeJobReference.current, []);
  const getPresentedJob = useCallback(() => presentedJobReference.current, []);
  const getJobPresentation = useCallback(() => presentationReference.current, []);
  const focusConflictPath = useCallback((path: string | undefined) => setFocusedConflictPath(path), []);

  useEffect(() => () => {
    transcriptGeneration.current += 1;
  }, []);

  return {
    activeJob,
    presentedOperationJob,
    presentedPostflightReady,
    activeInlineJob,
    inlinePostflightPending,
    operationEvents,
    resolvedConflictPaths,
    transcriptTruncated,
    transcriptLoadFailed,
    droppedTranscriptEventCount,
    focusedConflictPath,
    jobPresentation,
    conflictAttention,
    conflictPostflight,
    startJob,
    startConflictEditorJob,
    startInlineResolveJob,
    restoreJob,
    updateTrackedJob,
    focusConflictPath,
    setInlinePostflightPending,
    cancelPresentedOperation,
    openJobProgress,
    closeJobProgress,
    dismissJobProgress,
    dismissForConflictEditor,
    prepareAuthenticationRetry,
    canRetryWithCredentials,
    getActiveJob,
    getPresentedJob,
    getJobPresentation,
  };
}
