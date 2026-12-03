import { useState } from "preact/hooks";
import type { CommitMessageRecovery } from "../lib/commit-message-recovery";
import type { SharedCommitDraft } from "../lib/shared-commit-draft";
import { documentTranslator } from "../i18n";
import { Button } from "./primitives";

export function CommitMessageRecoveryStatus({ recovery, draft, disabled }: {
  recovery: CommitMessageRecovery; draft: SharedCommitDraft; disabled: boolean;
}) {
  const t = documentTranslator();
  const [copyFailed, setCopyFailed] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(draft.message); setCopyFailed(false); }
    catch { setCopyFailed(true); }
  };
  return <>
    {recovery.error && draft.pending ? <div role="alert">
      {t("changes.messageRecoveryFailed")}
      <Button compact disabled={disabled} onClick={() => { void recovery.persist(recovery.local, true); }}>{t("changes.retrySaveMessage")}</Button>
      <Button compact onClick={() => { void copy(); }}>{t("changes.copyMessage")}</Button>
      {copyFailed ? <span>{t("changes.copyMessageFailed")}</span> : null}
    </div> : null}
    {recovery.loadError ? <div role="alert">{t("changes.messageRecoveryLoadFailed")} <Button compact onClick={() => { void recovery.load(); }}>{t("changes.retryLoadMessageCopies")}</Button></div> : null}
    {recovery.buffers.length ? <details class="task-details commit-message-recovery">
      <summary>{t("changes.recoveredMessages", { count: recovery.buffers.length })}</summary>
      {recovery.buffers.map((buffer) => <details class="task-details" key={buffer.editorId}>
        <summary>{new Date(buffer.updatedAt).toLocaleString()} · {buffer.message.slice(0, 48)}</summary>
        <pre>{buffer.message}</pre>
        <Button compact disabled={disabled || draft.pending} onClick={() => draft.restore(recovery.adopt(buffer))}>{t("changes.restoreMessage")}</Button>
        <Button compact disabled={disabled} onClick={() => { void recovery.discard(buffer); }}>{t("changes.discardSavedMessage")}</Button>
      </details>)}
    </details> : null}
  </>;
}
