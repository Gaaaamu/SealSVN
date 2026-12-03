import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { describeApiError, type ApiClient } from "../api";
import type { RecoveryOverview, RecoveryRecordSummary } from "../types";
import { documentTranslator } from "../i18n";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { formatByteSize } from "../lib/format-bytes";
import { Button, Icon, IconButton, Spinner } from "./primitives";

/**
 * where saved local content lives, what it costs, and how to get it
 * back.
 *
 * The page is deliberately plain: it reports the real numbers the server
 * measured, names the directory so the user can open it themselves, and only
 * offers Restore for a copy the server says is still restorable. A record whose
 * write was interrupted, or whose path was edited afterwards, is listed with
 * its reason instead of a button that would fail.
 */
export function RecoveryPage({
  api,
  onRestore,
  onClose,
}: {
  api: ApiClient;
  /** Opens the normal one-time preview write for this record. */
  onRestore: (record: RecoveryRecordSummary) => void;
  onClose: () => void;
}) {
  const t = documentTranslator();
  const dialogReference = useDialogKeyboard(onClose);
  const [overview, setOverview] = useState<RecoveryOverview>();
  const [failure, setFailure] = useState<string>();
  const [loading, setLoading] = useState(true);
  const abort = useRef<AbortController>();

  const load = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    try {
      const next = await api.recoveryOverview(controller.signal);
      if (controller.signal.aborted) return;
      setOverview(next);
      setFailure(undefined);
    } catch (error) {
      if (controller.signal.aborted) return;
      setFailure(describeApiError(error, t).message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, t]);

  useEffect(() => {
    void load();
    return () => abort.current?.abort();
  }, [load]);

  return (
    <div class="modal-backdrop recovery-page-backdrop" role="presentation">
      <section
        ref={dialogReference}
        class="modal recovery-page"
        role="dialog"
        aria-modal="true"
        aria-labelledby="recovery-page-title"
        data-testid="recovery-page"
        tabIndex={-1}
      >
        <header class="recovery-page__header">
          <Icon name="history" />
          <div>
            <h2 id="recovery-page-title">{t("recovery.page.title")}</h2>
          </div>
          <IconButton
            className="recovery-page__close"
            data-dialog-initial-focus
            icon="close"
            label={t("recovery.page.close")}
            onClick={onClose}
          />
        </header>

        <div class="recovery-page__body">
          {loading && !overview ? (
            <p class="recovery-page__loading"><Spinner />{t("recovery.page.loading")}</p>
          ) : null}
          {failure ? (
            <p class="recovery-page__error" role="alert">
              <Icon name="warning" />
              {failure}
              <Button onClick={() => void load()}>{t("recovery.page.retry")}</Button>
            </p>
          ) : null}

          {overview ? (
            <>
              <dl class="recovery-page__usage">
                <div>
                  <dt>{t("recovery.page.location")}</dt>
                  <dd><code>{overview.directory || t("recovery.page.unavailable")}</code></dd>
                </div>
                <div>
                  <dt>{t("recovery.page.used")}</dt>
                  <dd>
                    {overview.limitBytes === undefined
                      ? formatByteSize(overview.usedBytes)
                      : t("recovery.page.usedOfLimit", {
                        used: formatByteSize(overview.usedBytes),
                        limit: formatByteSize(overview.limitBytes),
                      })}
                  </dd>
                </div>
                <div>
                  <dt>{t("recovery.page.records")}</dt>
                  <dd>{t("recovery.page.recordCount", { count: overview.recordCount, protected: overview.protectedCount })}</dd>
                </div>
              </dl>

              {overview.records.length === 0 ? (
                <p class="recovery-page__empty">{t("recovery.page.empty")}</p>
              ) : (
                <ul class="recovery-page__records">
                  {overview.records.map((record) => (
                    <li key={record.id} class="recovery-record" data-testid={`recovery-record-${record.id}`}>
                      <div class="recovery-record__head">
                        <span class="recovery-record__when">
                          {t("recovery.page.recordCreated", { when: record.createdAt })}
                        </span>
                        <span
                          class={`recovery-record__state recovery-record__state--${record.state}`}
                          data-testid={`recovery-state-${record.id}`}
                        >
                          {t(`recovery.state.${record.state}` as "recovery.state.recovered")}
                        </span>
                      </div>
                      <p class="recovery-record__scope">{record.scopePath}</p>
                      <ul class="recovery-record__targets">
                        {record.targets.map((target) => (
                          <li key={target.path}>
                            <span class="recovery-record__path">{target.path}</span>
                            <span class="recovery-record__meta">
                              {target.state === "captured" && target.byteLength !== null
                                ? formatByteSize(target.byteLength)
                                : t(`recovery.target.${target.state}` as "recovery.target.captured")}
                              {target.properties.length > 0
                                ? ` · ${t("recovery.page.properties", { count: target.properties.length })}`
                                : ""}
                            </span>
                          </li>
                        ))}
                      </ul>
                      <div class="recovery-record__actions">
                        {record.restorable ? (
                          <Button
                            icon="history"
                            data-testid={`recovery-restore-${record.id}`}
                            onClick={() => onRestore(record)}
                          >
                            {t("recovery.page.restore")}
                          </Button>
                        ) : (
                          <p class="recovery-record__note" data-testid={`recovery-note-${record.id}`}>
                            {t(record.state === "recovered" ? "recovery.page.notRestorableChanged" : "recovery.page.notRestorableUnfinished")}
                          </p>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </div>

        <footer class="recovery-page__footer">
          <Button onClick={() => void load()} loading={loading} icon="refresh">{t("recovery.page.refresh")}</Button>
          <Button onClick={onClose}>{t("recovery.page.close")}</Button>
        </footer>
      </section>
    </div>
  );
}
