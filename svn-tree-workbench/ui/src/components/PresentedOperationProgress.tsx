import type { ComponentChildren } from "preact";
import type { ConflictInventory, OperationJobSnapshot } from "../types";
import { OperationProgressDialog } from "./OperationProgressDialog";

export type OperationResultState = "running" | "scanning" | "partial" | "complete";

/**
 * Derives how the result window should present a finished job. Kept out of the
 * shell so the precedence — a job-level partial result outranks a conflict scan
 * that has not finished yet — stays in one place.
 */
export function operationResultState(args: {
  job: OperationJobSnapshot;
  terminal: boolean;
  postflightReady: boolean;
  conflictScanFailed: boolean;
  conflictInventory?: ConflictInventory;
}): OperationResultState {
  if (args.job.kind === "automation-script") return args.terminal ? "complete" : "running";
  if (!args.terminal) return "running";
  if (args.job.result?.sessionInvalidated || args.job.result?.attachmentUncertain) return "partial";
  if (!args.postflightReady && !args.conflictScanFailed) return "scanning";
  if (args.conflictScanFailed || args.conflictInventory?.state === "partial") return "partial";
  return "complete";
}

export interface PresentedOperationProgressProps {
  visible: boolean;
  job: OperationJobSnapshot | undefined;
  resultState: OperationResultState;
  activeInlineJob: OperationJobSnapshot | undefined;
  inlinePostflightPending: boolean;
  rows: Parameters<typeof OperationProgressDialog>[0]["rows"];
  conflicts: Parameters<typeof OperationProgressDialog>[0]["conflicts"];
  focusConflictPath?: string;
  readOnly: boolean;
  transcriptTruncated: boolean;
  transcriptLoadFailed: boolean;
  droppedEventCount: number;
  authenticationRequired: (() => void) | undefined;
  onHide: () => void;
  onInspectResult?: () => void;
  onRevealPath?: (path: string) => void;
  onUpdateWorkingCopy?: () => void;
  recommitReady?: boolean;
  scopeLabel?: string;
  rootRepositoryPath?: string;
  onCancel: () => Promise<OperationJobSnapshot>;
  onFocusConflictPath: (path: string) => void;
  onLoadConflict: Parameters<typeof OperationProgressDialog>[0]["onLoadConflict"];
  onPreviewResolve: Parameters<typeof OperationProgressDialog>[0]["onPreviewResolve"];
  onExecuteResolve: Parameters<typeof OperationProgressDialog>[0]["onExecuteResolve"];
  onReleaseResolvePreview: Parameters<typeof OperationProgressDialog>[0]["onReleaseResolvePreview"];
  onOpenConflictEditor: Parameters<typeof OperationProgressDialog>[0]["onOpenConflictEditor"];
  onUpdate: (job: OperationJobSnapshot) => void;
}

/** The single presented job's result window, or nothing while it stays hidden. */
export function PresentedOperationProgress({
  visible,
  job,
  ...rest
}: PresentedOperationProgressProps): ComponentChildren {
  if (!visible || !job) return null;
  return (
    <OperationProgressDialog
      job={job}
      activeInlineJob={rest.activeInlineJob}
      inlinePostflightPending={rest.inlinePostflightPending}
      rows={rest.rows}
      conflicts={rest.conflicts}
      resultState={rest.resultState}
      focusConflictPath={rest.focusConflictPath}
      readOnly={rest.readOnly}
      transcriptTruncated={rest.transcriptTruncated}
      transcriptLoadFailed={rest.transcriptLoadFailed}
      droppedEventCount={rest.droppedEventCount}
      onHide={rest.onHide}
      onInspectResult={rest.onInspectResult}
      onRevealPath={rest.onRevealPath}
      onUpdateWorkingCopy={rest.onUpdateWorkingCopy}
      recommitReady={rest.recommitReady}
      scopeLabel={rest.scopeLabel}
      rootRepositoryPath={rest.rootRepositoryPath}
      onCancel={rest.onCancel}
      onFocusConflictPath={rest.onFocusConflictPath}
      onLoadConflict={rest.onLoadConflict}
      onPreviewResolve={rest.onPreviewResolve}
      onExecuteResolve={rest.onExecuteResolve}
      onReleaseResolvePreview={rest.onReleaseResolvePreview}
      onOpenConflictEditor={rest.onOpenConflictEditor}
      onUpdate={rest.onUpdate}
      onAuthenticationRequired={rest.authenticationRequired}
    />
  );
}
