import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { ApiError, describeApiError, isAuthRequired, type ApiClient, type ApiErrorPresentation, type ErrorTranslator } from "../api";
import type { OperationJobSnapshot } from "../types";
import type { ChainedCommitIntent, Confirmation } from "../components/ConfirmDialog";
import type {
  AcquireWriteIntent,
  ReleaseWriteIntent,
  RequestCredentials,
  WriteIntentLease,
} from "../lib/write-intent";
import {
  beginPreviewRequest,
  createPreviewRequestGenerations,
  currentPreviewValue,
  invalidatePreviewRequest,
  previewRequestIsCurrent,
  type PreviewRequestResult,
  type PreviewRequestTicket,
} from "../lib/request-generation";
import {
  readWorkingCopyUiState,
  type WorkingCopyUiStateContext,
} from "../lib/working-copy-ui-state";
import type { OperationPlan } from "../../../shared/operation-plan.js";

// Stale-preview detection uses the structured error code; the server maps
// preview expiry/invalidation responses to PREVIEW_CONFLICT (409).
function isStaleWritePreviewError(error: unknown): boolean {
  return error instanceof ApiError && error.code === "PREVIEW_CONFLICT";
}

export type CommitTaskIntent = (
  | { kind: "commit"; paths: string[]; message: string }
  | { kind: "add"; paths: string[]; chainedCommit?: ChainedCommitIntent; onPreviewPaths?: (paths: string[]) => void }
) & { context: Readonly<object> };

export interface CommitConfirmationController {
  taskIntent: CommitTaskIntent | undefined;
  confirmation: Confirmation | undefined;
  confirmationFailure: ApiErrorPresentation | undefined;
  confirmBusy: boolean;
  /** Which preview request is currently in flight, for the review button. */
  previewPending: "commit" | "add" | undefined;
  /** An open confirmation was dropped by a material draft change; the task
   *  surface explains it instead of vanishing silently. */
  confirmationDismissed: boolean;
  /** Paths added to SVN by a completed Add phase, awaiting the chained commit. */
  addedPaths: readonly string[] | undefined;
  previewCommit: (paths: string[], message: string) => Promise<void>;
  previewAdd: (
    paths: string[],
    onPreviewPaths?: (paths: string[]) => void,
    chainedCommit?: ChainedCommitIntent,
  ) => Promise<void>;
  cancelPreview: () => void;
  executeConfirmation: () => Promise<void>;
  retryConfirmation: () => Promise<void>;
  cancelConfirmation: () => void;
}

const TERMINAL_JOB_STATES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);

// S4/S5 tier split: an in-task commit confirmation with a server plan
// renders in the compact review dialog, and so does an Add preview that
// carries a chained commit intent (two-phase add-and-commit). Consequence-tier
// commits and standalone Add previews keep the modal gate. The server-derived
// confirmationTier is authoritative.
export function splitCommitConfirmation(confirmation: Confirmation | undefined): {
  review: Confirmation | undefined;
  dialog: Confirmation | undefined;
} {
  if (confirmation?.kind === "add" && confirmation.chainedCommit) {
    return { review: confirmation, dialog: undefined };
  }
  if (
    confirmation?.kind === "commit"
    && confirmation.preview.plan
    && confirmation.preview.plan.confirmationTier !== "consequence"
  ) {
    return { review: confirmation, dialog: undefined };
  }
  return { review: undefined, dialog: confirmation };
}

// Shared preview → confirm → execute machinery for the Changes views: write
// intent leases, preview request generations, stale-preview retry with the
// previous plan carried forward, and the commit draft revision handshake. The
// caller owns the intent context object; changing it invalidates any open
// confirmation. Behavior mirrors the earlier inline implementation.
export function useCommitConfirmation({
  api,
  context,
  draftMessage,
  stateContext,
  t,
  onNotice,
  onRefresh,
  onJobStarted,
  onAuthRequired,
  onAcquireWriteIntent,
  onReleaseWriteIntent,
}: {
  api: ApiClient;
  context: Readonly<object>;
  draftMessage?: string;
  stateContext: WorkingCopyUiStateContext;
  t: ErrorTranslator;
  onNotice: (message: string, tone?: "success" | "error") => void;
  onRefresh: () => Promise<void>;
  onJobStarted: (
    job: OperationJobSnapshot,
    authenticationRetry?: () => Promise<void>,
    commitDraftRevision?: number,
    writeIntent?: WriteIntentLease,
  ) => void;
  onAuthRequired: RequestCredentials;
  onAcquireWriteIntent: AcquireWriteIntent;
  onReleaseWriteIntent: ReleaseWriteIntent;
}): CommitConfirmationController {
  const latestPreviewContext = useRef(context);
  const observedPreviewContext = useRef(context);
  const previewGenerations = useRef(createPreviewRequestGenerations());
  const mountedReference = useRef(true);
  latestPreviewContext.current = context;
  const [confirmationResult, setConfirmationResult] = useState<
    PreviewRequestResult<Confirmation, Readonly<object>> & { lease: WriteIntentLease }
  >();
  const confirmationResultReference = useRef(confirmationResult);
  confirmationResultReference.current = confirmationResult;
  const [confirmationFailure, setConfirmationFailure] = useState<ApiErrorPresentation>();
  const [taskIntent, setTaskIntent] = useState<CommitTaskIntent>();
  const taskIntentReference = useRef<CommitTaskIntent>();
  const storeTaskIntent = (intent: CommitTaskIntent | undefined) => {
    taskIntentReference.current = intent;
    setTaskIntent(intent);
  };
  // Paths written to version control by a completed Add phase of a chained
  // add-and-commit; shown in the commit phase and cleared with the
  // confirmation.
  const [addedPaths, setAddedPaths] = useState<readonly string[]>();
  const addedPathsReference = useRef(addedPaths);
  addedPathsReference.current = addedPaths;
  const stalePlanReference = useRef<OperationPlan>();
  const writeIntentReference = useRef<WriteIntentLease>();
  const confirmationExecutionReference = useRef<WriteIntentLease>();
  const confirmation = currentPreviewValue(
    previewGenerations.current,
    confirmationResult,
    context,
  );
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [previewPending, setPreviewPending] = useState<"commit" | "add" | undefined>();
  const [confirmationDismissed, setConfirmationDismissed] = useState(false);

  const detachConfirmation = useCallback((
    result = confirmationResultReference.current,
  ) => {
    if (!result || confirmationResultReference.current !== result) return;
    confirmationResultReference.current = undefined;
    stalePlanReference.current = undefined;
    setConfirmationFailure(undefined);
    setAddedPaths(undefined);
    addedPathsReference.current = undefined;
    setConfirmationResult(undefined);
    taskIntentReference.current = undefined;
    setTaskIntent(undefined);
  }, []);

  const releaseConfirmation = useCallback((
    result = confirmationResultReference.current,
  ) => {
    if (!result || confirmationResultReference.current !== result) return;
    detachConfirmation(result);
    if (writeIntentReference.current === result.lease) writeIntentReference.current = undefined;
    onReleaseWriteIntent(result.lease);
  }, [detachConfirmation, onReleaseWriteIntent]);

  const releaseWriteIntent = useCallback((lease = writeIntentReference.current) => {
    if (!lease) return;
    if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
    onReleaseWriteIntent(lease);
  }, [onReleaseWriteIntent]);

  // The unmount teardown must run exactly once: a changing callback identity
  // must not mark the hook unmounted mid-life.
  const releaseWriteIntentCallbackReference = useRef(onReleaseWriteIntent);
  releaseWriteIntentCallbackReference.current = onReleaseWriteIntent;

  useEffect(() => {
    if (observedPreviewContext.current === context) return;
    observedPreviewContext.current = context;
    invalidatePreviewRequest(previewGenerations.current, "changes");
    const current = confirmationResultReference.current;
    if (taskIntentReference.current) {
      // Approval expires, but the user is still editing the same task.
      setConfirmationDismissed(true);
      stalePlanReference.current = current?.value.kind === "commit" ? current.value.preview.plan : undefined;
      confirmationResultReference.current = undefined;
      setConfirmationResult(undefined);
      setConfirmationFailure(undefined);
      setPreviewPending(undefined);
    }
    releaseWriteIntent();
  }, [detachConfirmation, context, releaseWriteIntent]);
  useEffect(
    () => () => {
      mountedReference.current = false;
      invalidatePreviewRequest(previewGenerations.current, "changes");
      const current = writeIntentReference.current;
      if (current) releaseWriteIntentCallbackReference.current(current);
    },
    [],
  );

  const previewStillCurrent = (
    ticket: PreviewRequestTicket<Readonly<object>>,
  ): boolean => previewRequestIsCurrent(
    previewGenerations.current,
    ticket,
    latestPreviewContext.current,
  );

  const previewCommitRequest = async (
    paths: string[],
    commitMessage: string,
    expectedContext: Readonly<object> = context,
    existingLease?: WriteIntentLease,
  ): Promise<void> => {
    if (!mountedReference.current || expectedContext !== latestPreviewContext.current) return;
    // Commit the context this request runs under. The effect that invalidates
    // work from a superseded context flushes asynchronously, and must not kill
    // a preview that already started against the new context.
    observedPreviewContext.current = expectedContext;
    setConfirmationDismissed(false);
    setPreviewPending("commit");
    const lease = onAcquireWriteIntent("changes:commit", existingLease);
    if (!lease) {
      setPreviewPending(undefined);
      return;
    }
    const previous = confirmationResultReference.current;
    if (previous && previous.lease !== lease) releaseWriteIntent(previous.lease);
    writeIntentReference.current = lease;
    const ticket = beginPreviewRequest(previewGenerations.current, "changes", expectedContext);
    storeTaskIntent({ kind: "commit", paths: [...paths], message: commitMessage, context: expectedContext });
    confirmationResultReference.current = undefined;
    setConfirmationResult(undefined);
    setConfirmationFailure(undefined);
    try {
      const preview = await api.previewCommit(paths, commitMessage);
      if (!previewStillCurrent(ticket)) return;
      // A re-check after a stale preview carries the previous plan forward so
      // the confirmation can list how the reviewed targets changed.
      const previousPlan = stalePlanReference.current;
      stalePlanReference.current = undefined;
      setConfirmationFailure(undefined);
      const next = {
        ticket,
        value: { kind: "commit" as const, preview, ...(previousPlan ? { previousPlan } : {}) },
        lease,
      };
      confirmationResultReference.current = next;
      setConfirmationResult(next);
    } catch (error) {
      if (!previewStillCurrent(ticket)) return;
      if (isAuthRequired(error)) {
        onAuthRequired(async () => {
          if (!previewStillCurrent(ticket)) return;
          await previewCommitRequest(paths, commitMessage, expectedContext, lease);
        }, undefined, () => { if (previewStillCurrent(ticket)) cancelConfirmation(); });
      } else {
        releaseWriteIntent(lease);
        setConfirmationFailure(describeApiError(error, t, t("refresh.commitPreviewFailed")));
      }
    } finally {
      if (previewGenerations.current.changes === ticket.generation) setPreviewPending(undefined);
    }
  };

  const previewAddRequest = async (
    paths: string[],
    expectedContext: Readonly<object> = context,
    existingLease?: WriteIntentLease,
    onPreviewPaths?: (paths: string[]) => void,
    chainedCommit?: ChainedCommitIntent,
  ): Promise<void> => {
    if (!mountedReference.current || expectedContext !== latestPreviewContext.current) return;
    // Same contract as previewCommitRequest: starting work marks the context
    // as observed, so a late-flushing invalidation effect leaves it alone.
    observedPreviewContext.current = expectedContext;
    setConfirmationDismissed(false);
    setPreviewPending("add");
    const lease = onAcquireWriteIntent("changes:add", existingLease);
    if (!lease) {
      setPreviewPending(undefined);
      return;
    }
    const previous = confirmationResultReference.current;
    if (previous && previous.lease !== lease) releaseWriteIntent(previous.lease);
    writeIntentReference.current = lease;
    const ticket = beginPreviewRequest(previewGenerations.current, "changes", expectedContext);
    storeTaskIntent({ kind: "add", paths: [...paths], context: expectedContext, onPreviewPaths,
      ...(chainedCommit ? { chainedCommit: { paths: [...chainedCommit.paths], message: chainedCommit.message } } : {}),
    });
    confirmationResultReference.current = undefined;
    setConfirmationResult(undefined);
    setConfirmationFailure(undefined);
    try {
      const preview = await api.previewAdd(paths);
      if (!previewStillCurrent(ticket)) return;
      if (onPreviewPaths) onPreviewPaths(preview.paths);
      stalePlanReference.current = undefined;
      setConfirmationFailure(undefined);
      const next = {
        ticket,
        value: {
          kind: "add" as const,
          preview,
          ...(chainedCommit ? { chainedCommit } : {}),
        },
        lease,
      };
      confirmationResultReference.current = next;
      setConfirmationResult(next);
    } catch (error) {
      if (!previewStillCurrent(ticket)) return;
      if (isAuthRequired(error)) {
        onAuthRequired(async () => {
          if (!previewStillCurrent(ticket)) return;
          await previewAddRequest(paths, expectedContext, lease, onPreviewPaths, chainedCommit);
        }, undefined, () => { if (previewStillCurrent(ticket)) cancelConfirmation(); });
      } else {
        releaseWriteIntent(lease);
        setConfirmationFailure(describeApiError(error, t, t("refresh.addPreviewFailed")));
      }
    } finally {
      if (previewGenerations.current.changes === ticket.generation) setPreviewPending(undefined);
    }
  };

  const previewCommit = async (paths: string[], message: string) => {
    await previewCommitRequest(paths, message);
  };

  const previewAdd = async (
    paths: string[],
    onPreviewPaths?: (paths: string[]) => void,
    chainedCommit?: ChainedCommitIntent,
  ) => {
    await previewAddRequest(paths, context, undefined, onPreviewPaths, chainedCommit);
  };

  const executeStoredConfirmation = async (
    stored: NonNullable<typeof confirmationResult>,
  ): Promise<void> => {
    const pendingConfirmation = stored.value;
    const lease = onAcquireWriteIntent(
      `changes:${pendingConfirmation.kind}`,
      stored.lease,
    );
    if (!lease) {
      releaseConfirmation(stored);
      return;
    }
    confirmationExecutionReference.current = lease;
    const pendingContext = stored.ticket.contextSnapshot;
    const authenticationRetry = async () => {
      if (pendingConfirmation.kind === "commit") {
        await previewCommitRequest(
          pendingConfirmation.preview.paths,
          pendingConfirmation.preview.message,
          pendingContext,
          lease,
        );
      } else {
        await previewAddRequest(
          pendingConfirmation.preview.paths,
          pendingContext,
          lease,
          undefined,
          pendingConfirmation.chainedCommit,
        );
      }
    };
    setConfirmBusy(true);
    try {
      if (pendingConfirmation.kind === "commit") {
        const draftRevision = readWorkingCopyUiState(window.sessionStorage, stateContext)
          ?.changes.commitDraftRevision;
        onJobStarted(
          await api.executeCommit(pendingConfirmation.preview.previewId),
          authenticationRetry,
          draftRevision,
          lease,
        );
        if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
        detachConfirmation(stored);
      } else if (!pendingConfirmation.chainedCommit) {
        onJobStarted(
          await api.executeAdd(pendingConfirmation.preview.previewId),
          authenticationRetry,
          undefined,
          lease,
        );
        if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
        detachConfirmation(stored);
      } else {
        // Chained add-and-commit runs as one task: the Add job itself is not
        // a user-facing operation job, so it is awaited inside the hook on the
        // same lease and confirmation context.
        const chained = pendingConfirmation.chainedCommit;
        let job = await api.executeAdd(pendingConfirmation.preview.previewId);
        while (!TERMINAL_JOB_STATES.has(job.state)) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          if (!mountedReference.current) return;
          if (confirmationResultReference.current?.lease !== lease) return;
          job = await api.job(job.id);
        }
        // A cancel or draft change during the Add job kills the chain; the
        // written paths stay in the working copy and the next refresh shows
        // their real added status.
        if (!mountedReference.current) return;
        if (confirmationResultReference.current?.lease !== lease) return;
        if (writeIntentReference.current !== lease) return;
        if (job.state !== "succeeded") {
          setConfirmationFailure({
            message: job.error ?? t("job.failed", { operation: t("job.kind.add") }),
          });
          return;
        }
        addedPathsReference.current = pendingConfirmation.preview.paths;
        setAddedPaths(pendingConfirmation.preview.paths);
        await previewCommitRequest(chained.paths, chained.message, pendingContext, lease);
        // One task, one decision: when the chained commit preview matches the
        // reviewed intent exactly, it executes as the same task. Only a real
        // difference — scope, message, or an escalated confirmation tier —
        // pauses so the user reviews what is actually new.
        const chainedResult = confirmationResultReference.current;
        const commitPreview = chainedResult?.lease === lease && chainedResult.value.kind === "commit"
          ? chainedResult.value.preview
          : undefined;
        const sortedPreviewPaths = commitPreview ? [...commitPreview.paths].sort() : [];
        const sortedIntentPaths = [...chained.paths].sort();
        const scopeMatches = commitPreview !== undefined
          && commitPreview.message === chained.message
          && sortedPreviewPaths.length === sortedIntentPaths.length
          && sortedPreviewPaths.every((path, index) => path === sortedIntentPaths[index])
          && commitPreview.plan?.confirmationTier !== "consequence";
        if (scopeMatches && chainedResult) {
          await executeStoredConfirmation(chainedResult);
        }
      }
    } catch (error) {
      if (isAuthRequired(error)) {
        detachConfirmation(stored);
        onAuthRequired(authenticationRetry, undefined, () => releaseWriteIntent(lease));
      } else if (isStaleWritePreviewError(error)) {
        // A stale preview keeps the reviewed confirmation open with its lease:
        // the user re-checks the same intent instead of rebuilding it.
        if (pendingConfirmation.kind === "commit" && pendingConfirmation.preview.plan) {
          stalePlanReference.current = pendingConfirmation.preview.plan;
        }
        setConfirmationFailure(describeApiError(error, t, "SVN write preview is invalid or expired."));
      } else if (
        pendingConfirmation.kind === "commit"
        && (addedPathsReference.current?.length ?? 0) > 0
      ) {
        // Chained phase two: the Add already wrote to the working copy,
        // so keep the confirmation open on its lease with the failure shown
        // for an explicit re-check; the draft is untouched and no automatic
        // refresh rewrites the list underneath it. Cancelling afterwards
        // refreshes to show the real added status; nothing reverts it.
        setConfirmationFailure(describeApiError(error, t, t("refresh.actionFailed")));
      } else {
        setConfirmationFailure(describeApiError(error, t, t("refresh.actionFailed")));
      }
    } finally {
      if (confirmationExecutionReference.current === lease) {
        confirmationExecutionReference.current = undefined;
      }
      setConfirmBusy(false);
    }
  };

  const executeConfirmation = async () => {
    if (!confirmation || !confirmationResult) return;
    if (confirmationFailure || previewPending || confirmationDismissed) return;
    if (confirmationExecutionReference.current) return;
    await executeStoredConfirmation(confirmationResult);
  };

  const retryConfirmation = async () => {
    const intent = taskIntentReference.current;
    if (!intent || confirmationExecutionReference.current || previewPending) return;
    if (intent.kind === "commit") {
      await previewCommitRequest(
        intent.paths,
        draftMessage ?? intent.message,
        latestPreviewContext.current,
        writeIntentReference.current,
      );
    } else {
      await previewAddRequest(
        intent.paths,
        latestPreviewContext.current,
        writeIntentReference.current,
        intent.onPreviewPaths,
        intent.chainedCommit ? { ...intent.chainedCommit, message: draftMessage ?? intent.chainedCommit.message } : undefined,
      );
    }
  };

  const cancelConfirmation = () => {
    if (confirmationExecutionReference.current) return;
    const wrotePaths = (addedPathsReference.current?.length ?? 0) > 0;
    invalidatePreviewRequest(previewGenerations.current, "changes");
    confirmationResultReference.current = undefined;
    setConfirmationResult(undefined);
    stalePlanReference.current = undefined;
    setConfirmationFailure(undefined);
    setPreviewPending(undefined);
    setConfirmationDismissed(false);
    addedPathsReference.current = undefined;
    setAddedPaths(undefined);
    storeTaskIntent(undefined);
    releaseWriteIntent();
    if (wrotePaths) void onRefresh();
  };

  return {
    taskIntent,
    confirmation,
    confirmationFailure,
    confirmBusy,
    previewPending,
    confirmationDismissed,
    addedPaths,
    previewCommit,
    previewAdd,
    cancelPreview: cancelConfirmation,
    executeConfirmation,
    retryConfirmation,
    cancelConfirmation,
  };
}
