import type { ComponentChildren } from "preact";
import { CredentialDialog } from "./CredentialDialog";
import { DiscardChangesDialog } from "./DiscardChangesDialog";
import { GlobalFeedback } from "./GlobalFeedback";
import type { WorkbenchNotice } from "../hooks/useNoticeCoordinator";
import type { DiscardConfirmationRequest } from "../lib/discard-confirmation";

export interface WorkbenchOverlaysProps {
  credentials: {
    open: boolean;
    username?: string;
    repositoryRoot?: string;
    /** present only when a Relocate is what asked for credentials. */
    relocateScope?: string;
    onCancel: () => void;
    onSubmit: (username: string, password: string) => Promise<void>;
  };
  discard: {
    request: DiscardConfirmationRequest | undefined;
    onKeepEditing: () => void;
    onDiscard: () => void;
  };
  notice: WorkbenchNotice | undefined;
  onDismissNotice: (id?: number) => void;
}

/**
 * The shell-level overlays that are not task surfaces: credential capture, the
 * uncommitted-work guard, and global feedback.
 */
export function WorkbenchOverlays({
  credentials,
  discard,
  notice,
  onDismissNotice,
}: WorkbenchOverlaysProps): ComponentChildren {
  return (
    <>
      {discard.request ? (
        <DiscardChangesDialog
          request={discard.request}
          onKeepEditing={discard.onKeepEditing}
          onDiscard={discard.onDiscard}
        />
      ) : null}
      {credentials.open ? (
        <CredentialDialog
          initialUsername={credentials.username}
          {...(credentials.repositoryRoot ? { repositoryRoot: credentials.repositoryRoot } : {})}
          {...(credentials.relocateScope ? { relocateScope: credentials.relocateScope } : {})}
          onCancel={credentials.onCancel}
          onSubmit={credentials.onSubmit}
        />
      ) : null}
      <GlobalFeedback notice={notice} onDismiss={onDismissNotice} />
    </>
  );
}
