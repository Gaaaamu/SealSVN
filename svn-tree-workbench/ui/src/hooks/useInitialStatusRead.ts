import { useCallback, useState } from "preact/hooks";
import type { StateUpdater } from "preact/hooks";
import { describeApiError, type ApiClient } from "../api";
import { documentTranslator } from "../i18n";
import { withoutConflictArtifacts } from "../lib/conflict-artifacts";
import type { InitialStatusState } from "../components/StatusPending";
import type { StatusSnapshot } from "../types";

/**
 * The first status read of an open working copy. It never holds the window:
 * on a large working copy with a cold file cache it can take minutes, so the
 * window opens at once and the change list fills in when the read finishes.
 * A Refresh or postflight that lands first wins; this read then changes
 * nothing.
 */
export function useInitialStatusRead(
  api: ApiClient,
  setSnapshot: (update: StateUpdater<StatusSnapshot | undefined>) => void,
) {
  const [initialStatus, setInitialStatus] = useState<InitialStatusState>(() => ({ state: "loading", startedAt: Date.now() }));
  const loadInitialStatus = useCallback(async (signal?: AbortSignal) => {
    setInitialStatus({ state: "loading", startedAt: Date.now() });
    try {
      const next = withoutConflictArtifacts(await api.status(signal));
      if (signal?.aborted) return;
      setSnapshot((current) => current ?? next);
    } catch (error) {
      if (signal?.aborted) return;
      const t = documentTranslator();
      setInitialStatus({ state: "failed", message: describeApiError(error, t, t("changes.statusFailed")).message });
    }
  }, [api, setSnapshot]);
  return { initialStatus, loadInitialStatus };
}
