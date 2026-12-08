import { documentTranslator } from "../i18n";
import { ElapsedTime, useElapsedSeconds } from "./ElapsedTime";
import { Button, Icon, Spinner } from "./primitives";

export type InitialStatusState =
  | { state: "loading"; startedAt: number }
  | { state: "failed"; message: string };

/**
 * Stands in for the change list while the first status read of a working
 * copy is still running or has failed. The rest of the window stays usable.
 */
export function StatusPending({ status, onRetry }: { status: InitialStatusState; onRetry: () => void }) {
  const t = documentTranslator();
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
  return <StatusLoading startedAt={status.startedAt} />;
}

function StatusLoading({ startedAt }: { startedAt: number }) {
  const t = documentTranslator();
  const seconds = useElapsedSeconds(startedAt);
  return (
    <section class="status-pending" aria-busy="true">
      <div class="empty-state">
        <Spinner label={t("changes.statusLoading")} />
        {/* Space is kept from the start so the centred text does not jump when the time appears. */}
        <ElapsedTime class={`status-pending__detail${seconds < 1 ? " status-pending__detail--pending" : ""}`} seconds={seconds} />
      </div>
    </section>
  );
}
