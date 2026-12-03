import { createPortal } from "preact/compat";
import type { ComponentChildren } from "preact";
import type { ApiErrorPresentation } from "../api";
import type { OperationRiskFactor } from "../../../shared/operation-plan.js";
import { diffPlanTargets } from "../lib/plan-diff";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import type { Confirmation } from "./ConfirmDialog";
import type { CommitTaskIntent } from "../hooks/useCommitConfirmation";
import { Button, Icon, Spinner } from "./primitives";

/** A short exact-path list is shown open; a longer one stays a count-led disclosure. */
export const EXPANDED_EXACT_PATH_LIMIT = 10;

// Consequence-tier plans keep their dedicated warning confirmation.
const REVIEW_RISK_LABEL_KEYS: Partial<Record<OperationRiskFactor, MessageKey>> = {
  "no-verified-recovery": "changes.riskNoVerifiedRecovery",
};

export function CommitReviewDialog({
  message, onMessageChange, requiredDependencies, confirmation, taskIntent,
  addedPaths, confirmationFailure, confirmBusy, previewPending,
  confirmationDismissed, onExecuteConfirmation, onCancelConfirmation, onRetryConfirmation,
  draftStatus, draftBlocked,
}: {
  message: string;
  onMessageChange: (value: string) => void;
  requiredDependencies: readonly string[];
  confirmation?: Confirmation;
  taskIntent?: CommitTaskIntent;
  addedPaths?: readonly string[];
  confirmationFailure?: ApiErrorPresentation;
  confirmBusy: boolean;
  previewPending?: "commit" | "add";
  confirmationDismissed: boolean;
  onExecuteConfirmation: () => void;
  onCancelConfirmation: () => void;
  onRetryConfirmation: () => void;
  draftStatus?: ComponentChildren;
  draftBlocked?: boolean;
}) {
  const t = documentTranslator();
  const commitConfirmation = confirmation?.kind === "commit" ? confirmation : undefined;
  const addConfirmation = confirmation?.kind === "add" ? confirmation : undefined;
  const plan = commitConfirmation?.preview.plan;
  const { addedTargets, removedTargets } = commitConfirmation
    ? diffPlanTargets(commitConfirmation.previousPlan, plan)
    : { addedTargets: [], removedTargets: [] };
  const riskLabels = (plan?.risks ?? [])
    .map((risk) => REVIEW_RISK_LABEL_KEYS[risk])
    .filter((key): key is MessageKey => Boolean(key))
    .map((key) => t(key));
  const adding = taskIntent ? taskIntent.kind === "add" : Boolean(addConfirmation);
  const chainedCommit = taskIntent?.kind === "add" ? taskIntent.chainedCommit : addConfirmation?.chainedCommit;
  const titleKey = adding ? chainedCommit ? "commitConfirmation.titleAddCommit" : "commitConfirmation.titleAdd" : "commitConfirmation.titleCommit";
  const exactPaths = commitConfirmation?.preview.paths ?? addConfirmation?.preview.paths ?? taskIntent?.paths ?? [];
  const scopeChanges = [...addedTargets.map((path) => `+ ${path}`), ...removedTargets.map((path) => `− ${path}`)];
  const dependencies = adding && !chainedCommit ? [] : plan?.requiredTargets.map((target) => target.path) ?? requiredDependencies;
  const pathDetails = (label: string, paths: readonly string[], open = false) => paths.length ? (
    <details class="task-details" open={open}>
      <summary>{label} · {paths.length}</summary>
      <ul>{paths.map((path) => <li key={path}>{path}</li>)}</ul>
    </details>
  ) : null;
  const dialogRef = useDialogKeyboard(() => { if (!confirmBusy) onCancelConfirmation(); });
  return createPortal(
    <div class="modal-backdrop commit-review-backdrop">
      <section ref={dialogRef} class="modal commit-review" role="dialog" aria-modal="true" aria-labelledby="commit-review-title" tabIndex={-1}>
        <header class="modal__header"><h2 id="commit-review-title">{t(titleKey)}</h2></header>
        {(!adding || chainedCommit) ? <label class="commit-review__message">
          <span>{t("changes.commitMessage")}</span>
          <textarea value={message} onInput={(event) => onMessageChange(event.currentTarget.value)} placeholder={t("changes.commitPlaceholder")} rows={5} disabled={confirmBusy} />
        </label> : null}
        <section class="commit-review__details">
          {draftStatus}
          {previewPending ? <p><Spinner label={t("changes.reviewPending")} /></p> : null}
          <p class="commit-review__dismissed" role={confirmationDismissed ? "status" : undefined} aria-hidden={!confirmationDismissed}>
            {confirmationDismissed ? <><Icon name="info" />{t("changes.confirmationDismissed")}</> : null}
          </p>
          {confirmationFailure ? <div class="operation-warnings" role="alert"><p><Icon name="warning" />{confirmationFailure.message}</p>{confirmationFailure.detail ? <details class="task-details"><summary>{t("operationProgress.details")}</summary><p>{confirmationFailure.detail}</p></details> : null}</div> : null}
          {addedPaths?.length ? <p class="commit-review__note">{t("changes.addedPathsIncluded", { count: addedPaths.length })}</p> : null}
          {pathDetails(t("commitConfirmation.targetsChanged"), scopeChanges, true)}
          {pathDetails(t("commitConfirmation.requiredAncestors"), dependencies)}
          {pathDetails(t("commitConfirmation.exactPaths"), exactPaths, exactPaths.length <= EXPANDED_EXACT_PATH_LIMIT)}
          {chainedCommit ? pathDetails(t("feedback.otherCommitPaths"), chainedCommit.paths.filter((path) => !exactPaths.includes(path))) : null}
          {riskLabels.length ? <p class="commit-review__note">{t("changes.planRisksLabel")}: {riskLabels.join("; ")}</p> : null}
        </section>
        <footer class="modal__footer commit-review__actions">
          <Button compact data-dialog-initial-focus disabled={confirmBusy} onClick={onCancelConfirmation}>{t("common.cancel")}</Button>
          {confirmationFailure || confirmationDismissed || !confirmation ? <Button compact icon="refresh" disabled={confirmBusy || Boolean(previewPending)} onClick={onRetryConfirmation}>{t("commitConfirmation.retryReview")}</Button> : null}
          {confirmation ? <Button tone="primary" icon="check" disabled={draftBlocked || confirmBusy || Boolean(confirmationFailure) || Boolean(previewPending)} onClick={onExecuteConfirmation}>
            {confirmBusy ? <Spinner label={t(addConfirmation ? "commitConfirmation.addingThenCommitting" : "commitConfirmation.committing")} /> : t(addConfirmation ? "changes.addAndCommitExecuteCount" : "changes.commitIncludedCount", { count: addConfirmation?.chainedCommit?.paths.length ?? exactPaths.length })}
          </Button> : null}
        </footer>
      </section>
    </div>,
    document.body,
  );
}
