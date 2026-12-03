import { useEffect, useMemo, useReducer } from "preact/hooks";
import type { ApiClient } from "../api";
import { SharedCommitDraft } from "../lib/shared-commit-draft";
import { messageRecoveryFor } from "../lib/commit-message-recovery";
import { readWorkingCopyUiState, updateWorkingCopyCommitDraft, updateWorkingCopyUiState, type WorkingCopyUiStateContext } from "../lib/working-copy-ui-state";

export function useSharedCommitDraft(api: ApiClient, context: WorkingCopyUiStateContext, onNotice: (message: string, tone?: "error") => void, readOnly: boolean, onRemotePathsChanged: () => Promise<void>) {
  const [, render] = useReducer((value: number) => value + 1, 0);
  const lifetime = useMemo(() => ({ active: true }), [api, context]);
  const recovery = useMemo(() => messageRecoveryFor(api, context), [api, context]);
  useEffect(() => {
    const changed = () => render(undefined);
    recovery.listeners.add(changed);
    void recovery.load();
    return () => { recovery.listeners.delete(changed); };
  }, [recovery]);
  useEffect(() => {
    lifetime.active = true;
    return () => { lifetime.active = false; };
  }, [lifetime]);
  const controller = useMemo(() => {
    const stored = readWorkingCopyUiState(window.sessionStorage, context)?.changes;
    const storedLocal = stored?.sharedMessagePending || (!stored?.sharedMessageInitialized && stored?.commitMessage)
      ? { message: stored.commitMessage, baseRevision: stored.sharedMessageBaseRevision ?? null, ...(stored.sharedMessageRequiresReview ? { requiresReview: true } : {}) }
      : undefined;
    const local = recovery.local ?? storedLocal;
    if (local && !readOnly) void recovery.persist(local);
    return new SharedCommitDraft(api, local, () => { if (lifetime.active) render(undefined); }, (pending) => {
      // A late response from an unmounted view must not erase a newer view's
      // recovery buffer for the same working copy.
      if (!lifetime.active) return;
      if (!readOnly) void recovery.persist(pending);
      updateWorkingCopyUiState(window.sessionStorage, context, { changes: {
        commitMessage: pending?.message ?? "", sharedMessageInitialized: true,
        sharedMessagePending: Boolean(pending), sharedMessageBaseRevision: pending?.baseRevision ?? null,
        sharedMessageRequiresReview: pending?.requiresReview === true,
      } });
    });
  }, [api, context, lifetime, recovery, readOnly]);
  useEffect(() => {
    let active = true;
    let busy = false;
    const refresh = async () => {
      if (busy) return;
      busy = true;
      try {
        const before = controller.loaded ? new Set(controller.draft.paths) : undefined;
        await controller.refresh();
        // Only newly staged paths can require a newer SVN snapshot. Removing
        // paths (including server-side post-commit cleanup) changes no files;
        // refreshing then would race the commit job's own postflight.
        if (active && before && controller.draft.paths.some((target) => !before.has(target))) void onRemotePathsChanged();
      }
      catch (error) { if (active && !controller.loaded) onNotice(error instanceof Error ? error.message : String(error), "error"); }
      finally { busy = false; }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 750);
    const visible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [controller, onNotice, onRemotePathsChanged]);
  useEffect(() => {
    if (readOnly || !controller.loaded || !controller.pending || controller.conflict || controller.error) return;
    const timer = window.setTimeout(() => { void controller.flush(); }, 250);
    return () => window.clearTimeout(timer);
  }, [controller, controller.message, controller.loaded, controller.pending, controller.conflict, controller.error, readOnly]);
  const setMessage = (message: string) => {
    updateWorkingCopyCommitDraft(window.sessionStorage, context, {});
    controller.edit(message);
  };
  return { controller, recovery, message: controller.message, setMessage };
}
