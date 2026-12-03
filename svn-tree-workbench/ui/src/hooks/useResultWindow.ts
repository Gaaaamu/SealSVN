import { useMemo } from "preact/hooks";
import { overlayPostflightConflicts, parseOperationOutputEvents } from "../lib/operation-output";
import type { ConflictInventory, OperationJobSnapshot } from "../types";
import { operationResultState, type OperationResultState } from "../components/PresentedOperationProgress";

/** Job kinds whose postflight conflicts belong to the result window. */
const CONFLICT_RESULT_KINDS = new Set(["update", "switch", "merge", "patch-apply"]);

export interface ResultWindowModel {
  /** Conflicts to overlay on the transcript, once the postflight proves them. */
  conflicts: NonNullable<ConflictInventory["conflicts"]>;
  /** Transcript rows, with postflight conflicts pinned to the right path. */
  rows: ReturnType<typeof parseOperationOutputEvents>;
  /** How the window states its own progress and completeness. */
  state: OperationResultState;
}

/**
 * Derives everything the presented result window renders from the job, its
 * streamed transcript, and the conflict postflight. Keeping the precedence in
 * one function means the window cannot disagree with the job it presents.
 */
export function useResultWindow(args: {
  job: OperationJobSnapshot | undefined;
  terminal: boolean;
  postflightReady: boolean;
  conflictScanFailed: boolean;
  conflictInventory?: ConflictInventory;
  operationEvents: Parameters<typeof parseOperationOutputEvents>[0];
  resolvedConflictPaths: readonly string[];
}): ResultWindowModel {
  const { job, postflightReady, conflictInventory } = args;
  const conflicts = useMemo(() => (
    job
      && postflightReady
      && !job.result?.sessionInvalidated
      && !job.result?.attachmentUncertain
      && CONFLICT_RESULT_KINDS.has(job.kind)
      ? conflictInventory?.conflicts ?? []
      : []
  ), [
    conflictInventory?.conflicts,
    job?.id,
    job?.kind,
    job?.result?.attachmentUncertain,
    job?.result?.sessionInvalidated,
    postflightReady,
  ]);

  const rows = useMemo(() => overlayPostflightConflicts(
    parseOperationOutputEvents(args.operationEvents),
    conflicts,
    args.resolvedConflictPaths,
    postflightReady && conflictInventory?.state === "complete",
  ), [
    conflictInventory?.state,
    args.operationEvents,
    postflightReady,
    args.resolvedConflictPaths,
    conflicts,
  ]);

  const state = job
    ? operationResultState({
      job,
      terminal: args.terminal,
      postflightReady,
      conflictScanFailed: args.conflictScanFailed,
      ...(conflictInventory ? { conflictInventory } : {}),
    })
    : "running";

  return { conflicts, rows, state };
}
