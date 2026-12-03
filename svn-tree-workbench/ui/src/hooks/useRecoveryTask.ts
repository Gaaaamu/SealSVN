import { useCallback, useState } from "preact/hooks";
import type { AcquireWriteIntent } from "../lib/write-intent";
import type { WriteIntentLease } from "../lib/write-intent";
import type { RecoveryRecordSummary } from "../types";

export interface RecoveryRestoreSelection {
  recoveryId: string;
  /** The exact paths the record holds, frozen when the task opened. */
  paths: readonly string[];
}

export interface RecoveryTaskOptions {
  /** Takes the single write-intent lease the review surface will hold. */
  acquireWriteIntent: AcquireWriteIntent;
  /**
   * Marks the restore review as open. The review is foreground work and blocks
   * other tasks; the overview does not, because nothing is being reviewed until
   * a record is chosen.
   */
  onRestoreOpen: (open: boolean) => void;
  /** Clears an unrelated review task by handing the lease to the caller. */
  onLeaseAcquired: (lease: WriteIntentLease) => void;
  /** Clears an unrelated review task before this one opens. */
  onBeforeOpen: () => void;
  /**
   * A read-only session is the one case that needs explaining: a busy write has
   * already opened the progress window that names what is running.
   */
  onReadOnlyBlocked: () => void;
}

export interface RecoveryTaskController {
  /** True while the recovery overview is open. */
  open: boolean;
  /** The record whose restore the shared review surface is showing. */
  restore: RecoveryRestoreSelection | undefined;
  /** Opens the overview; a read-only session may still look at its copies. */
  openOverview: () => void;
  closeOverview: () => void;
  /** Starts the reviewed restore for one restorable record. */
  openRestore: (record: RecoveryRecordSummary) => void;
  /** Ends the review task; the executor calls this once it owns the write. */
  cancelRestore: () => void;
}

/**
 * the recovery surface's own state and its write intent.
 *
 * It lives outside App so the shell keeps only the entry points: the overview,
 * the record under review, the single lease that authorizes the restore, and
 * the transition between them are one concern. Restoring is a write, so it
 * takes the same one-lease discipline as a revert.
 */
export function useRecoveryTask({ acquireWriteIntent, onRestoreOpen, onLeaseAcquired, onBeforeOpen, onReadOnlyBlocked }: RecoveryTaskOptions): RecoveryTaskController {
  const [open, setOpen] = useState(false);
  const [restore, setRestore] = useState<RecoveryRestoreSelection>();

  const openOverview = useCallback(() => setOpen(true), []);
  const closeOverview = useCallback(() => {
    setOpen(false);
    setRestore(undefined);
    onRestoreOpen(false);
  }, [onRestoreOpen]);

  const openRestore = useCallback((record: RecoveryRecordSummary) => {
    // A record the server has not verified as restorable has no write to
    // review, so the overview stays open instead of opening an empty task.
    if (!record.restorable) return;
    const paths = record.targets.filter((target) => target.state === "captured").map((target) => target.path);
    if (paths.length === 0) return;
    const lease = acquireWriteIntent("operation:recovery-restore");
    if (!lease) {
      onReadOnlyBlocked();
      return;
    }
    onLeaseAcquired(lease);
    onBeforeOpen();
    setOpen(false);
    setRestore({ recoveryId: record.id, paths });
    onRestoreOpen(true);
  }, [acquireWriteIntent, onBeforeOpen, onLeaseAcquired, onReadOnlyBlocked, onRestoreOpen]);

  const cancelRestore = useCallback(() => {
    setRestore(undefined);
    onRestoreOpen(false);
  }, [onRestoreOpen]);

  return { open, restore, openOverview, closeOverview, openRestore, cancelRestore };
}
