import type { SharedCommitDraft } from "../lib/shared-commit-draft";
import { documentTranslator } from "../i18n";
import { Button } from "./primitives";
import type { CommitMessageRecovery } from "../lib/commit-message-recovery";
import { CommitMessageRecoveryStatus } from "./CommitMessageRecoveryStatus";

export function CommitDraftStatus({ draft, disabled, recovery }: { draft: SharedCommitDraft; disabled: boolean; recovery?: CommitMessageRecovery }) {
  const t = documentTranslator();
  // Routine autosave must not insert/remove a row on every keystroke.
  if (!draft.conflict && !draft.error && !(recovery?.error && draft.pending) && !recovery?.buffers.length && !recovery?.loadError) return null;
  const message = draft.recovered ? t("changes.messageRecoveredReview") : draft.conflict ? t("changes.draftConflict") : draft.error;
  return <div class="commit-draft-status" role={draft.conflict || draft.error ? "alert" : "status"}>
    {message ? <span>{message}</span> : null}
    {draft.conflict ? <>
      <details class="task-details"><summary>{t("changes.sharedMessage")}</summary><pre>{draft.draft.message}</pre></details>
      <Button compact disabled={disabled} onClick={() => draft.useShared()}>{t("changes.useSharedMessage")}</Button>
      <Button compact disabled={disabled} onClick={() => { void draft.saveMine(); }}>{t("changes.saveMyMessage")}</Button>
    </> : draft.error ? <Button compact disabled={disabled} onClick={() => { void draft.flush(); }}>{t("changes.retrySaveMessage")}</Button> : null}
    {recovery ? <CommitMessageRecoveryStatus recovery={recovery} draft={draft} disabled={disabled} /> : null}
  </div>;
}
