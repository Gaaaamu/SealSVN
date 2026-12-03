import type { ComponentChildren } from "preact";
import { OperationConfirmDialog, OperationFormDialog, OperationPreviewPendingDialog, isFormOperationPreview, type OperationDraft, type OperationFormDraft } from "./OperationDialogs";
import { RevertDialog } from "./RevertDialog";
import { documentTranslator } from "../i18n";
import { scopeRootLabel } from "../i18n/operation-presentation";
import type { ApiClient, ApiErrorPresentation } from "../api";
import type { OperationPreview, OperationRequest, WorkingCopyInfo } from "../types";

export interface WorkbenchTaskDialogsProps {
  draft: OperationDraft | undefined;
  preview: OperationPreview | undefined;
  busy: boolean;
  failure?: ApiErrorPresentation;
  basePath: string;
  workingCopyInfo?: WorkingCopyInfo;
  api: ApiClient;
  /** A stale revert preview stays inside the task instead of becoming a toast. */
  revertFailure?: { message: string; detail?: string };
  /** the saved copy whose restoration is being reviewed. */
  recoveryRestore?: { recoveryId: string; paths: readonly string[] };
  onRevertPreviewChange: (preview: OperationPreview | undefined) => void;
  onRevertPreviewFailed: (request: OperationRequest, failure: { message: string; detail?: string }) => void;
  onRevertConfirm: (previewId: string) => void;
  onReview: (request: OperationRequest) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * The write-operation task surfaces. Revert owns a task-specific dialog
 * that previews and confirms on its own surface; the remaining
 * operations keep the reviewed-scope form and the consequence-tier modal.
 * Recovery restore reuses that surface for restoring saved content, because both are a
 * per-path consequence review over a server plan.
 */
export function WorkbenchTaskDialogs({
  draft,
  preview,
  busy,
  failure,
  basePath,
  workingCopyInfo,
  api,
  revertFailure,
  recoveryRestore,
  onRevertPreviewChange,
  onRevertPreviewFailed,
  onRevertConfirm,
  onReview,
  onConfirm,
  onCancel,
}: WorkbenchTaskDialogsProps): ComponentChildren {
  if (recoveryRestore) {
    return (
      <RevertDialog
        paths={recoveryRestore.paths}
        recoveryId={recoveryRestore.recoveryId}
        api={api}
        failure={revertFailure ?? failure}
        busy={busy}
        onPreviewChange={onRevertPreviewChange}
        onPreviewFailed={onRevertPreviewFailed}
        onConfirm={() => {
          if (preview?.previewId) onRevertConfirm(preview.previewId);
        }}
        onCancel={onCancel}
      />
    );
  }
  if (draft?.kind === "revert") {
    return (
      <RevertDialog
        paths={draft.paths ?? []}
        api={api}
        failure={revertFailure ?? failure}
        busy={busy}
        onPreviewChange={onRevertPreviewChange}
        onPreviewFailed={onRevertPreviewFailed}
        onConfirm={() => {
          if (preview?.previewId) onRevertConfirm(preview.previewId);
        }}
        onCancel={onCancel}
      />
    );
  }
  const formDraft = draft ? draft as OperationFormDraft : undefined;
  const confirmable = isFormOperationPreview(preview) ? preview : undefined;
  // A shortcut that previews at once has no form to show while it waits.
  const directPreviewPending = Boolean(formDraft?.reviewDirectly && busy && !failure && !preview);
  return (
    <>
      {formDraft ? (
        <OperationFormDialog
          draft={formDraft}
          active={!preview && !directPreviewPending}
          basePath={basePath}
          {...(workingCopyInfo ? { workingCopyInfo } : {})}
          busy={busy}
          failure={failure}
          api={api}
          onCancel={onCancel}
          onReview={onReview}
        />
      ) : null}
      {formDraft && directPreviewPending ? <OperationPreviewPendingDialog kind={formDraft.kind} onCancel={onCancel} /> : null}
      {confirmable ? (
        <OperationConfirmDialog preview={confirmable} scopeLabel={scopeRootLabel(workingCopyInfo, documentTranslator())} busy={busy} onCancel={onCancel} onConfirm={onConfirm} />
      ) : null}
    </>
  );
}
