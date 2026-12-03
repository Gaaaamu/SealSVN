import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { type ApiClient } from "../api";
import type {
  OperationJobSnapshot,
  SessionResponse,
  WorkingCopyEntry,
  WorkingCopySelectionResponse,
} from "../types";
import {
  ExclusiveOperationGate,
  type ExclusiveOperationLease,
  withExclusiveOperationLease,
} from "../lib/exclusive-operation";
import { handoffWarningStorageKey } from "../lib/storage-keys";
import type { WorkingCopyHandoffPermit } from "../lib/working-copy-handoff";
import {
  isWorkingCopyActivityActive,
  shouldPollWorkingCopyActivity,
  WORKING_COPY_ACTIVITY_POLL_INTERVAL_MS,
} from "../lib/working-copy-activity";
import { clearWorkingCopyUiState } from "../lib/working-copy-ui-state";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { CANCELLED_STATUS_ICON, operationJobStatusPresentation } from "../lib/operation-feedback";
import { documentTranslator, type Locale } from "../i18n";
import { Button, Icon, IconButton, Spinner } from "./primitives";
import { OperationStatusButton } from "./OperationStatusButton";

function pathName(scopePath: string): string {
  return scopePath.split(/[\\/]/u).filter(Boolean).at(-1) ?? scopePath;
}

function activeTitle(session: SessionResponse, entry: WorkingCopyEntry | undefined): string {
  if (!session.info) return documentTranslator()("workingCopy.choose");
  const scope = pathName(session.info.scopePath);
  const label = entry?.label.trim() || scope;
  const identity = label.localeCompare(scope, undefined, { sensitivity: "base" }) === 0
    ? label
    : `${label} / ${scope}`;
  return `${identity} · r${session.info.revision}`;
}

function activityIcon(entry: WorkingCopyEntry): string | undefined {
  if (entry.registrationMissing) return "warning";
  switch (entry.activity?.state) {
    case "queued":
    case "running":
    case "cancelling":
      return "loading";
    case "succeeded":
      return "pass-filled";
    case "failed":
      return "warning";
    case "cancelled":
      return CANCELLED_STATUS_ICON;
    default:
      return undefined;
  }
}

function activityLabel(entry: WorkingCopyEntry): string | undefined {
  const t = documentTranslator();
  if (entry.registrationMissing) return t("workingCopy.removedElsewhere");
  if (!entry.activity) return undefined;
  const presentation = operationJobStatusPresentation(entry.activity.kind, entry.activity.state);
  return t("job.status", { operation: t(presentation.operationKey), state: t(presentation.stateKey) });
}

function rememberHandoffWarning(sessionId: string, warning: string | undefined): void {
  const storageKey = handoffWarningStorageKey(sessionId);
  if (warning) {
    window.sessionStorage.setItem(storageKey, warning);
  } else {
    window.sessionStorage.removeItem(storageKey);
  }
}

export function WorkingCopySwitcher({
  api,
  session,
  locale,
  backgroundJob,
  onOpenOperation,
  onAdoptSession,
  onNotice,
  canSwitch,
}: {
  api: ApiClient;
  session: SessionResponse;
  locale: Locale;
  backgroundJob?: OperationJobSnapshot;
  onOpenOperation: () => void;
  onAdoptSession: (token: string, permit: WorkingCopyHandoffPermit) => boolean;
  onNotice: (message: string, tone?: "success" | "error") => void;
  canSwitch: (
    previousPermit?: WorkingCopyHandoffPermit,
  ) => Promise<WorkingCopyHandoffPermit | undefined>;
}) {
  const t = documentTranslator();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<WorkingCopyEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [busyKey, setBusyKey] = useState<string>();
  const [editingId, setEditingId] = useState<string>();
  const [editingLabel, setEditingLabel] = useState("");
  const [confirmForgetId, setConfirmForgetId] = useState<string>();
  const [expandedActionsId, setExpandedActionsId] = useState<string>();
  const rootReference = useRef<HTMLDivElement>(null);
  const triggerReference = useRef<HTMLButtonElement>(null);
  const listGeneration = useRef(0);
  const listRequest = useRef<AbortController>();
  const pickerRequest = useRef<AbortController>();
  const operationGate = useRef(new ExclusiveOperationGate());
  const closeSwitcher = useCallback(() => {
    pickerRequest.current?.abort();
    setExpandedActionsId(undefined);
    setOpen(false);
  }, []);
  const dialogReference = useDialogKeyboard(closeSwitcher, open);

  const invalidateListRequest = useCallback(() => {
    listGeneration.current += 1;
    listRequest.current?.abort();
    listRequest.current = undefined;
    setLoading(false);
  }, []);

  const beginBusy = useCallback((key: string): ExclusiveOperationLease | undefined => {
    const lease = operationGate.current.acquire(key);
    if (lease) {
      invalidateListRequest();
      setBusyKey(key);
    }
    return lease;
  }, [invalidateListRequest]);

  const finishBusy = useCallback((lease: ExclusiveOperationLease) => {
    if (operationGate.current.release(lease)) setBusyKey(undefined);
  }, []);

  const focusEntryActions = useCallback((entryId: string) => {
    window.requestAnimationFrame(() => {
      const entry = [...(rootReference.current?.querySelectorAll<HTMLElement>("[data-working-copy-id]") ?? [])]
        .find((candidate) => candidate.dataset.workingCopyId === entryId);
      const target = entry
        ?.querySelector<HTMLButtonElement>(".working-copy-switcher__entry-actions > .icon-button")
        ?? rootReference.current?.querySelector<HTMLButtonElement>(".working-copy-switcher__footer .button");
      target?.focus();
    });
  }, []);

  const focusEntry = useCallback((entryId: string) => {
    window.requestAnimationFrame(() => {
      const entry = [...(rootReference.current?.querySelectorAll<HTMLElement>("[data-working-copy-id]") ?? [])]
        .find((candidate) => candidate.dataset.workingCopyId === entryId);
      const target = entry?.querySelector<HTMLButtonElement>(".working-copy-switcher__entry-main")
        ?? rootReference.current?.querySelector<HTMLButtonElement>(".working-copy-switcher__footer .button");
      target?.focus();
    });
  }, []);

  const focusForgetConfirmation = useCallback((entryId: string) => {
    window.requestAnimationFrame(() => {
      const entry = [...(rootReference.current?.querySelectorAll<HTMLElement>("[data-working-copy-id]") ?? [])]
        .find((candidate) => candidate.dataset.workingCopyId === entryId);
      const target = entry?.querySelector<HTMLButtonElement>(".working-copy-switcher__confirm .button")
        ?? rootReference.current?.querySelector<HTMLButtonElement>(".working-copy-switcher__footer .button");
      target?.focus();
    });
  }, []);

  const focusAddExisting = useCallback(() => {
    window.requestAnimationFrame(() => {
      rootReference.current
        ?.querySelector<HTMLButtonElement>(".working-copy-switcher__footer .button")
        ?.focus();
    });
  }, []);

  const loadEntries = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    if (silent && listRequest.current) return;
    const generation = listGeneration.current + 1;
    listGeneration.current = generation;
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    if (!silent) {
      setLoading(true);
      setError(undefined);
    }
    try {
      const response = await api.workingCopies(controller.signal);
      if (listGeneration.current !== generation) return;
      setEntries(response.entries);
    } catch (loadError) {
      if (controller.signal.aborted || listGeneration.current !== generation) return;
      if (!silent) {
        setError(loadError instanceof Error ? loadError.message : documentTranslator()("workingCopy.actionFailed"));
      }
    } finally {
      if (listGeneration.current === generation) {
        if (listRequest.current === controller) listRequest.current = undefined;
        if (!silent) setLoading(false);
      }
    }
  }, [api]);

  useEffect(() => {
    void loadEntries();
    return () => {
      listGeneration.current += 1;
      listRequest.current?.abort();
      listRequest.current = undefined;
      pickerRequest.current?.abort();
    };
  }, [loadEntries, session.sessionId, session.workingCopyId]);

  const pollActivity = shouldPollWorkingCopyActivity(open, entries);
  useEffect(() => {
    if (!pollActivity || busyKey) return;
    let disposed = false;
    let timer: number | undefined;
    const poll = async () => {
      if (!document.hidden) await loadEntries({ silent: true });
      if (!disposed) {
        timer = window.setTimeout(poll, WORKING_COPY_ACTIVITY_POLL_INTERVAL_MS);
      }
    };
    timer = window.setTimeout(poll, WORKING_COPY_ACTIVITY_POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [busyKey, loadEntries, pollActivity]);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (event.defaultPrevented) return;
      if (!rootReference.current?.contains(event.target as Node)) closeSwitcher();
    };
    document.addEventListener("pointerdown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
    };
  }, [closeSwitcher, open]);

  const activeEntry = useMemo(
    () => entries.find((entry) => entry.id === session.workingCopyId),
    [entries, session.workingCopyId],
  );

  const adoptSelection = useCallback(async (
    key: string,
    action: (signal: AbortSignal) => Promise<WorkingCopySelectionResponse>,
    restoreFocus?: () => void,
  ) => {
    const lease = beginBusy(key);
    if (!lease) return;
    await withExclusiveOperationLease(lease, finishBusy, async () => {
      let controller: AbortController | undefined;
      try {
        const permit = await canSwitch();
        if (!permit) {
          await loadEntries();
          restoreFocus?.();
          return;
        }
        controller = new AbortController();
        pickerRequest.current = controller;
        setError(undefined);
        const result = await action(controller.signal);
        if (result.cancelled) {
          await loadEntries();
          restoreFocus?.();
          return;
        }
        if (result.token) {
          const revalidatedPermit = await canSwitch(permit);
          if (!revalidatedPermit) {
            await loadEntries();
            restoreFocus?.();
            return;
          }
          rememberHandoffWarning(result.session.sessionId, result.workbenchWarning);
          if (!onAdoptSession(result.token, revalidatedPermit)) {
            rememberHandoffWarning(result.session.sessionId, undefined);
            await loadEntries();
            restoreFocus?.();
          }
          return;
        }
        await loadEntries();
        if (result.workbenchWarning) onNotice(result.workbenchWarning, "error");
        restoreFocus?.();
      } catch (actionError) {
        if (controller?.signal.aborted) return;
        const message = actionError instanceof Error ? actionError.message : documentTranslator()("workingCopy.actionFailed");
        await loadEntries();
        setError(message);
        onNotice(message, "error");
        restoreFocus?.();
      } finally {
        if (controller && pickerRequest.current === controller) pickerRequest.current = undefined;
      }
    });
  }, [beginBusy, canSwitch, finishBusy, loadEntries, onAdoptSession, onNotice]);

  const activate = useCallback(async (entry: WorkingCopyEntry) => {
    if (entry.id === session.workingCopyId) return;
    const lease = beginBusy(`activate:${entry.id}`);
    if (!lease) return;
    await withExclusiveOperationLease(lease, finishBusy, async () => {
      try {
        const permit = await canSwitch();
        if (!permit) {
          await loadEntries();
          focusEntry(entry.id);
          return;
        }
        setError(undefined);
        const result = await api.activateWorkingCopy(entry.id);
        const revalidatedPermit = await canSwitch(permit);
        if (!revalidatedPermit) {
          await loadEntries();
          focusEntry(entry.id);
          return;
        }
        rememberHandoffWarning(result.session.sessionId, result.workbenchWarning);
        if (!onAdoptSession(result.token, revalidatedPermit)) {
          rememberHandoffWarning(result.session.sessionId, undefined);
          await loadEntries();
          focusEntry(entry.id);
        }
      } catch (actionError) {
        const message = actionError instanceof Error ? actionError.message : documentTranslator()("workingCopy.openFailed");
        setError(message);
        onNotice(message, "error");
        await loadEntries();
        focusEntry(entry.id);
      }
    });
  }, [api, beginBusy, canSwitch, finishBusy, focusEntry, loadEntries, onAdoptSession, onNotice, session.workingCopyId]);

  const updateEntry = useCallback(async (
    entry: WorkingCopyEntry,
    update: { label?: string; pinned?: boolean },
  ) => {
    const lease = beginBusy(`update:${entry.id}`);
    if (!lease) return;
    setError(undefined);
    try {
      await api.updateWorkingCopy(entry.id, update);
      await loadEntries();
      setEditingId(undefined);
      focusEntryActions(entry.id);
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : documentTranslator()("workingCopy.saveFailed");
      await loadEntries();
      setError(message);
      onNotice(message, "error");
      focusEntryActions(entry.id);
    } finally {
      finishBusy(lease);
    }
  }, [api, beginBusy, finishBusy, focusEntryActions, loadEntries, onNotice]);

  const forget = useCallback(async (entry: WorkingCopyEntry) => {
    if (entry.id === session.workingCopyId || isWorkingCopyActivityActive(entry)) return;
    const lease = beginBusy(`forget:${entry.id}`);
    if (!lease) return;
    setError(undefined);
    try {
      await api.forgetWorkingCopy(entry.id);
      clearWorkingCopyUiState(window.sessionStorage, entry.id);
      await loadEntries();
      setConfirmForgetId(undefined);
      setExpandedActionsId(undefined);
      setOpen(false);
      window.requestAnimationFrame(() => triggerReference.current?.focus());
    } catch (actionError) {
      const message = actionError instanceof Error ? actionError.message : documentTranslator()("workingCopy.removeFailed");
      await loadEntries();
      setError(message);
      onNotice(message, "error");
      focusForgetConfirmation(entry.id);
    } finally {
      finishBusy(lease);
    }
  }, [api, beginBusy, finishBusy, focusForgetConfirmation, loadEntries, onNotice, session.workingCopyId]);

  const title = activeTitle(session, activeEntry);
  const subtitle = session.info?.scopePath ?? session.basePath;
  const actionBusy = Boolean(busyKey);
  const registeredCount = entries.filter((entry) => !entry.registrationMissing).length;
  const registeredLabel = t(registeredCount === 1 ? "workingCopy.count" : "workingCopy.countPlural", { count: registeredCount });

  return (
    <div ref={rootReference} class="app-toolbar__scope working-copy-switcher">
      <button
        ref={triggerReference}
        type="button"
        class="working-copy-switcher__trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={`${title}\n${subtitle}`}
        onClick={() => {
          setOpen((current) => {
            if (!current) {
              void loadEntries();
            } else {
              pickerRequest.current?.abort();
              setExpandedActionsId(undefined);
            }
            return !current;
          });
        }}
      >
        <Icon name={session.info ? "working-copy" : "checkout"} />
        <span class="working-copy-switcher__copy">
          <strong>{title}</strong>
          <small>{subtitle}</small>
        </span>
        <Icon name="chevron-down" />
      </button>
      {backgroundJob ? <OperationStatusButton job={backgroundJob} onOpen={onOpenOperation} /> : null}
      {open ? (
        <section
          ref={dialogReference}
          class="working-copy-switcher__popover"
          data-testid="working-copy-switcher-dialog"
          role="dialog"
          aria-modal="true"
          aria-label={t("workingCopy.dialog")}
          tabIndex={-1}
        >
          <header class="working-copy-switcher__header">
            <div>
              <strong>{t("workingCopy.dialog")}</strong>
              <small>{registeredLabel}</small>
            </div>
            <IconButton
              data-dialog-initial-focus
              data-testid="working-copy-switcher-close"
              icon="close"
              label={t("workingCopy.close")}
              onClick={closeSwitcher}
            />
          </header>
          <div
            class={`working-copy-switcher__list${entries.length === 0 ? " working-copy-switcher__list--empty" : ""}`}
            role="list"
          >
            {loading && entries.length === 0 ? (
              <div class="working-copy-switcher__empty"><Spinner label={t("workingCopy.loading")} /></div>
            ) : entries.length === 0 ? (
              <div class="working-copy-switcher__empty">
                <Icon name="folder-opened" />
                <span>{t("workingCopy.empty")}</span>
              </div>
            ) : entries.map((entry) => {
              const active = entry.id === session.workingCopyId;
              const statusIcon = activityIcon(entry);
              const statusLabel = activityLabel(entry);
              const locked = actionBusy;
              const metadataUnavailable = Boolean(entry.registrationMissing);
              const destructiveDisabled = active || isWorkingCopyActivityActive(entry) || locked;
              return (
                <article
                  key={entry.id}
                  data-working-copy-id={entry.id}
                  class={`working-copy-switcher__entry${active ? " working-copy-switcher__entry--active" : ""}`}
                  role="listitem"
                >
                  {editingId === entry.id ? (
                    <div class="working-copy-switcher__entry-main working-copy-switcher__entry-main--editing">
                      <span class="working-copy-switcher__entry-state">
                        {active ? <Icon name="check" /> : null}
                      </span>
                      <div class="working-copy-switcher__entry-copy">
                        <form
                          class="working-copy-switcher__rename"
                          onSubmit={(event) => {
                            event.preventDefault();
                            const label = editingLabel.trim();
                            if (label) void updateEntry(entry, { label });
                          }}
                        >
                          <input
                            autoFocus
                            aria-label={t("workingCopy.label")}
                            value={editingLabel}
                            maxLength={120}
                            disabled={locked}
                            onInput={(event) => setEditingLabel(event.currentTarget.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                event.stopPropagation();
                                setEditingId(undefined);
                                focusEntryActions(entry.id);
                              }
                            }}
                          />
                          <IconButton
                            type="submit"
                            icon="check"
                            label={t("workingCopy.saveLabel")}
                            disabled={!editingLabel.trim() || locked}
                          />
                        </form>
                        <small>{entry.scopePath}</small>
                      </div>
                      <span class="working-copy-switcher__entry-activity" aria-hidden="true" />
                    </div>
                  ) : (
                    <button
                      type="button"
                      class="working-copy-switcher__entry-main"
                      aria-current={active ? "page" : undefined}
                      aria-disabled={active || locked || metadataUnavailable}
                      onClick={() => {
                        if (!active && !locked && !metadataUnavailable) void activate(entry);
                      }}
                      title={`${entry.scopePath}\n${entry.repositoryUrl}`}
                    >
                      <span class="working-copy-switcher__entry-state">
                        {active ? <Icon name="check" /> : null}
                      </span>
                      <span class="working-copy-switcher__entry-copy">
                        <strong>{entry.label}</strong>
                        <small>{entry.scopePath}</small>
                      </span>
                      <span
                        class={`working-copy-switcher__entry-activity working-copy-switcher__entry-activity--${entry.activity?.state ?? (entry.registrationMissing ? "warning" : "idle")}`}
                        title={statusLabel}
                      >
                        {statusIcon ? <Icon name={statusIcon} /> : null}
                        {statusLabel ? <span class="working-copy-switcher__activity-label">{statusLabel}</span> : null}
                      </span>
                      <span class="sr-only">
                        {active ? t("workingCopy.current") : ""}
                      </span>
                    </button>
                  )}
                  <div class="working-copy-switcher__entry-actions">
                    <IconButton
                      icon="ellipsis"
                      label={t("workingCopy.manage", { name: entry.label })}
                      aria-expanded={expandedActionsId === entry.id}
                      aria-controls={`working-copy-actions-${entry.id}`}
                      disabled={locked}
                      onClick={() => {
                        setConfirmForgetId(undefined);
                        setExpandedActionsId((current) => current === entry.id ? undefined : entry.id);
                      }}
                    />
                  </div>
                  {expandedActionsId === entry.id ? (
                    <div
                      id={`working-copy-actions-${entry.id}`}
                      class="working-copy-switcher__secondary-actions"
                      role="group"
                      aria-label={t("workingCopy.manage", { name: entry.label })}
                    >
                      <Button
                        compact
                        icon={entry.pinned ? "pinned" : "pin"}
                        disabled={locked || metadataUnavailable}
                        onClick={() => void updateEntry(entry, { pinned: !entry.pinned })}
                      >
                        {entry.pinned ? t("workingCopy.unpin") : t("workingCopy.pin")}
                      </Button>
                      <Button
                        compact
                        icon="edit"
                        disabled={locked || metadataUnavailable}
                        onClick={() => {
                          setEditingId(entry.id);
                          setEditingLabel(entry.label);
                          setConfirmForgetId(undefined);
                        }}
                      >
                        {t("workingCopy.rename")}
                      </Button>
                      <Button
                        compact
                        icon="link-external"
                        disabled={destructiveDisabled || metadataUnavailable}
                        onClick={() => {
                          setConfirmForgetId(undefined);
                          void adoptSelection(
                            `relink:${entry.id}`,
                            (signal) => api.relinkWorkingCopy(entry.id, signal),
                            () => focusEntryActions(entry.id),
                          );
                        }}
                      >
                        {t("workingCopy.relink")}
                      </Button>
                      <Button
                        compact
                        icon="trash"
                        tone="danger"
                        disabled={destructiveDisabled}
                        onClick={() => {
                          setExpandedActionsId(undefined);
                          setEditingId(undefined);
                          setConfirmForgetId(entry.id);
                          focusForgetConfirmation(entry.id);
                        }}
                      >
                        {t("workingCopy.forget")}
                      </Button>
                    </div>
                  ) : null}
                  {confirmForgetId === entry.id ? (
                    <div class="working-copy-switcher__confirm">
                      <span><Icon name="info" />{t("workingCopy.filesStay")}</span>
                      <Button
                        compact
                        disabled={locked}
                        onClick={() => {
                          setConfirmForgetId(undefined);
                          focusEntryActions(entry.id);
                        }}
                      >
                        {t("workingCopy.cancel")}
                      </Button>
                      <Button compact tone="danger" disabled={locked} onClick={() => void forget(entry)}>{t("workingCopy.forget")}</Button>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
          {error ? <p class="working-copy-switcher__error" role="alert"><Icon name="error" />{error}</p> : null}
          <footer class="working-copy-switcher__footer">
            <Button
              icon="folder-opened"
              data-testid="working-copy-add-existing"
              disabled={actionBusy}
              onClick={() => void adoptSelection(
                "select",
                (signal) => api.selectWorkingCopy(locale, signal),
                focusAddExisting,
              )}
            >
              {t("workingCopy.addExisting")}
            </Button>
          </footer>
        </section>
      ) : null}
    </div>
  );
}
