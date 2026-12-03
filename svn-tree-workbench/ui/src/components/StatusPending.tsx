import { useEffect, useState } from "preact/hooks";
import { documentTranslator } from "../i18n";
import { Button, Icon, Spinner } from "./primitives";

/** After this long the first read is clearly a large or cold working copy. */
const SLOW_STATUS_HINT_MS = 8_000;

export type InitialStatusState =
  | { state: "loading" }
  | { state: "failed"; message: string };

/**
 * Stands in for the change list while the first status read of a working
 * copy is still running or has failed. The rest of the window stays usable.
 */
export function StatusPending({ status, onRetry }: { status: InitialStatusState; onRetry: () => void }) {
  const t = documentTranslator();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (status.state !== "loading") return undefined;
    const timer = window.setTimeout(() => setSlow(true), SLOW_STATUS_HINT_MS);
    return () => window.clearTimeout(timer);
  }, [status.state]);

  if (status.state === "failed") {
    return (
      <section class="status-pending">
        <div class="error-state" role="alert">
          <Icon name="error" />
          <strong>{t("changes.statusFailed")}</strong>
          <p class="status-pending__detail">{status.message}</p>
          <Button compact icon="refresh" onClick={onRetry}>{t("changes.statusRetry")}</Button>
        </div>
      </section>
    );
  }
  return (
    <section class="status-pending" aria-busy="true">
      <div class="empty-state">
        <Spinner label={t("changes.statusLoading")} />
        {slow ? <p class="status-pending__detail">{t("changes.statusLoadingSlow")}</p> : null}
      </div>
    </section>
  );
}
