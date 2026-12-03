import type { AddPreview, CommitPreview } from "../types";
import type { OperationPlan } from "../../../shared/operation-plan.js";
import { diffPlanTargets } from "../lib/plan-diff";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { documentTranslator } from "../i18n";
import { Button, Icon, Spinner } from "./primitives";

export interface ChainedCommitIntent {
  paths: string[];
  message: string;
}

export type Confirmation =
  | { kind: "commit"; preview: CommitPreview; previousPlan?: OperationPlan }
  | { kind: "add"; preview: AddPreview; chainedCommit?: ChainedCommitIntent };

export function ConfirmDialog({
  confirmation,
  busy,
  failure,
  failureDetail,
  onCancel,
  onConfirm,
  onRetry,
}: {
  confirmation: Confirmation;
  busy: boolean;
  /** A stale-preview execute failure shown in place so the user can re-check. */
  failure?: string;
  /** The server's original error text kept as technical detail. */
  failureDetail?: string;
  onCancel: () => void;
  onConfirm: () => void;
  onRetry?: () => void;
}) {
  const t = documentTranslator();
  const committing = confirmation.kind === "commit";
  const plan = committing ? confirmation.preview.plan : undefined;
  const requiredTargets = plan?.requiredTargets ?? [];
  const consequence = plan?.confirmationTier === "consequence";
  const { addedTargets, removedTargets } = committing
    ? diffPlanTargets(confirmation.previousPlan, plan)
    : { addedTargets: [], removedTargets: [] };
  const dialogReference = useDialogKeyboard(() => {
    if (!busy) onCancel();
  });
  return (
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title" tabIndex={-1}>
        <header class="modal__header">
          <span class={`modal__icon ${committing ? "" : "modal__icon--add"}`}>
            <Icon name={committing ? "commit-upload" : "diff-added"} />
          </span>
          <div>
            <h2 id="confirm-title">{committing ? t("commitConfirmation.titleCommit") : t("commitConfirmation.titleAdd")}</h2>
          </div>
        </header>
        {committing ? (
          <div class="modal__message">
            <span>{t("commitConfirmation.message")}</span>
            <strong>{confirmation.preview.message}</strong>
          </div>
        ) : null}
        {consequence ? (
          <div class="operation-warnings">
            <p><Icon name="warning" />{t("commitConfirmation.subtreeWarning")}</p>
          </div>
        ) : null}
        {failure ? (
          <div class="operation-warnings" role="alert">
            <p><Icon name="warning" />{failure}</p>
            {failureDetail ? <p class="operation-warnings__detail">{failureDetail}</p> : null}
          </div>
        ) : null}
        {addedTargets.length + removedTargets.length > 0 ? (
          <>
            <div class="modal__list-header">
              <span>{t("commitConfirmation.targetsChanged")}</span>
              <span>{addedTargets.length + removedTargets.length}</span>
            </div>
            <ul class="modal__path-list">
              {addedTargets.map((targetPath) => <li key={`+${targetPath}`}>{`+ ${targetPath}`}</li>)}
              {removedTargets.map((targetPath) => <li key={`-${targetPath}`}>{`− ${targetPath}`}</li>)}
            </ul>
          </>
        ) : null}
        {requiredTargets.length ? (
          <>
            <div class="modal__list-header">
              <span>{t("commitConfirmation.requiredAncestors")}</span>
              <span>{requiredTargets.length}</span>
            </div>
            <ul class="modal__path-list">
              {requiredTargets.map((target) => <li key={target.path}>{target.path}</li>)}
            </ul>
          </>
        ) : null}
        <div class="modal__list-header">
          <span>{t("commitConfirmation.exactPaths")}</span>
          <span>{confirmation.preview.paths.length}</span>
        </div>
        <ul class="modal__path-list">
          {confirmation.preview.paths.map((itemPath) => <li key={itemPath}>{itemPath}</li>)}
        </ul>
        <footer class="modal__footer">
          <Button data-dialog-initial-focus disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
          {failure && onRetry ? (
            <Button icon="refresh" disabled={busy} onClick={onRetry}>{t("commitConfirmation.retryReview")}</Button>
          ) : null}
          <Button tone="primary" disabled={busy} onClick={onConfirm} icon={committing ? "check" : "diff-added"}>
            {busy ? <Spinner label={committing ? t("commitConfirmation.committing") : t("commitConfirmation.adding")} /> : committing ? t("commitConfirmation.commitExactPaths") : t("commitConfirmation.addExactPaths")}
          </Button>
        </footer>
      </section>
    </div>
  );
}
