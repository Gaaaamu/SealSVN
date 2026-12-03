import { useCallback, useMemo, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { CredentialLeaseSummary, WorkingCopyInfo } from "../types";
import type { MessageKey } from "../i18n/types";
import type { MessageParams } from "../i18n";
import {
  credentialRetryFailureDetail,
  credentialRetryFailureMessage,
  runCredentialRetryQueue,
  type CredentialRetry,
} from "../lib/credential-retry-queue";
import type { RequestCredentials } from "../lib/write-intent";

export interface CredentialOverlayState {
  open: boolean;
  username?: string;
  /** The repository the lease is bound to: the active working copy's own. */
  repositoryRoot?: string;
  /** present only when a Relocate is what asked for credentials. */
  relocateScope?: string;
  onCancel: () => void;
  onSubmit: (username: string, password: string) => Promise<void>;
}

export interface CredentialTaskOptions {
  api: ApiClient;
  /** The active session's identity, for the repository row of the dialog. */
  info: WorkingCopyInfo | undefined;
  summary: CredentialLeaseSummary;
  onSummary: (summary: CredentialLeaseSummary) => void;
  onNotice: (message: string, tone?: "success" | "error") => void;
  translate: (key: MessageKey, params?: MessageParams) => string;
}

export interface CredentialTaskController {
  /** The dialog's inputs, assembled here so no call site can omit the scope. */
  overlay: CredentialOverlayState;
  /** The credential-request entry point every task and menu item uses. */
  request: RequestCredentials;
  cancel: () => void;
  runRetryQueue: (retries: readonly CredentialRetry[]) => Promise<void>;
}

/**
 * the credential lease as one task, not three call sites.
 *
 * A credential request always carries three facts: which account, which
 * repository, and how long it is kept. This hook owns all three together with
 * the queue of operations waiting for the answer, so a caller cannot ask for
 * credentials and forget to say what they are for, and cancelling always
 * returns to the task that asked by re-running its own retry.
 */
export function useCredentialTask({
  api,
  info,
  summary,
  onSummary,
  onNotice,
  translate,
}: CredentialTaskOptions): CredentialTaskController {
  const [open, setOpen] = useState(false);
  const [relocateScope, setRelocateScope] = useState<string>();
  const retries = useRef<CredentialRetry[]>([]);

  const request = useCallback<RequestCredentials>((retry, repositoryRoot, cancel) => {
    if (retry) {
      retries.current.push({
        run: retry,
        ...(repositoryRoot ? { repositoryRoot } : {}),
        ...(cancel ? { cancel } : {}),
      });
    }
    setRelocateScope(repositoryRoot);
    setOpen(true);
  }, []);

  const runRetryQueue = useCallback(async (queued: readonly CredentialRetry[]) => {
    const failures = await runCredentialRetryQueue(queued);
    const partial = credentialRetryFailureMessage(failures);
    if (!partial) return;
    // The sentence comes from the catalog; the raw SVN diagnostic is appended
    // as an argument and stays verbatim.
    const detail = credentialRetryFailureDetail(failures);
    onNotice(translate(partial.key, { count: partial.count, detail: detail ?? "" }), "error");
  }, [onNotice, translate]);

  const cancel = useCallback(() => {
    const queued = retries.current;
    retries.current = [];
    // Cancelling does not discard the request: each waiting task is told, so it
    // can leave its own preview and draft intact for the next attempt.
    for (const retry of queued) retry.cancel?.();
    setRelocateScope(undefined);
    setOpen(false);
  }, []);

  const submit = useCallback(async (username: string, password: string) => {
    onSummary(await api.setCredentials(username, password, relocateScope));
    const queued = retries.current;
    retries.current = [];
    setOpen(false);
    setRelocateScope(undefined);
    await runRetryQueue(queued);
  }, [api, onSummary, relocateScope, runRetryQueue]);

  const overlay = useMemo<CredentialOverlayState>(() => ({
    open,
    username: summary.username,
    ...(info?.repositoryRoot ? { repositoryRoot: info.repositoryRoot } : {}),
    ...(relocateScope ? { relocateScope } : {}),
    onCancel: cancel,
    onSubmit: submit,
  }), [cancel, info?.repositoryRoot, open, relocateScope, submit, summary.username]);

  return { overlay, request, cancel, runRetryQueue };
}
