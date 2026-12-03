import { useMemo } from "preact/hooks";

/**
 * what counts as foreground work.
 *
 * The set has to be one value, because three different surfaces gate on it: the
 * Toolbar hides its running-job strip behind it, and every write entry point
 * refuses to start a second review while it is open. Keeping it derived in one
 * place means adding a new task surface cannot silently change one gate without
 * the others.
 *
 * A finished job's result window is deliberately absent: an unread result is a
 * notification, not a lock on the next task.
 *
 * The credential dialog is passed in rather than read from a hook here: its
 * state is owned by `useCredentialTask`, which is declared after the booleans
 * below, and a value cannot be read before it exists.
 */
export function useForegroundDialog(gate: {
  operationDraftOpen: boolean;
  operationPreviewOpen: boolean;
  credentialDialogOpen: boolean;
  discardConfirmationOpen: boolean;
  aboutOpen: boolean;
  recoveryRestoreOpen: boolean;
}): boolean {
  return useMemo(() => Boolean(
    gate.operationDraftOpen
    || gate.operationPreviewOpen
    || gate.credentialDialogOpen
    || gate.discardConfirmationOpen
    || gate.aboutOpen
    || gate.recoveryRestoreOpen,
  ), [
    gate.aboutOpen,
    gate.credentialDialogOpen,
    gate.discardConfirmationOpen,
    gate.operationDraftOpen,
    gate.operationPreviewOpen,
    gate.recoveryRestoreOpen,
  ]);
}
