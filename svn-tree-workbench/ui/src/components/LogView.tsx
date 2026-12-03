import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { isAuthRequired, type ApiClient } from "../api";
import type { FileDiff, LogEntry, RevisionDetail } from "../types";
import {
  beginLogListRequest,
  createLogListRequestGate,
  finishLogListRequest,
  invalidateLogListRequests,
  logListRequestIsCurrent,
} from "../lib/log-list-request-gate";
import { directoryIds } from "../lib/tree";
import { useSystemFileIcons } from "../lib/system-file-icons";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { Button, Icon, IconButton, Spinner } from "./primitives";
import { VirtualTree } from "./VirtualTree";
import { DiffPanel } from "./DiffPanel";

function formatDate(value: string): string {
  if (!value) return documentTranslator()("log.unknownDate");
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(value));
}

interface LogViewProps {
  api: ApiClient;
  refreshKey: number;
  currentRevision?: number;
  revisionDiffVisible: boolean;
  onRevisionDiffVisibleChange: (visible: boolean) => void;
  onAuthRequired: (retry: () => Promise<void>) => void;
}

interface LogPageError {
  message: string;
  fromRevision: number;
}

function requestErrorMessage(error: unknown, fallback: MessageKey): string {
  return error instanceof Error ? error.message : documentTranslator()(fallback);
}

export function LogView({ api, refreshKey, currentRevision, revisionDiffVisible, onRevisionDiffVisibleChange, onAuthRequired }: LogViewProps) {
  const t = documentTranslator();
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [nextRevision, setNextRevision] = useState<number>();
  const [selectedRevision, setSelectedRevision] = useState<number>();
  const [detail, setDetail] = useState<RevisionDetail>();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [initialError, setInitialError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<LogPageError>();
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string>();
  const [detailRequestAttempt, setDetailRequestAttempt] = useState(0);
  const [revisionDiff, setRevisionDiff] = useState<FileDiff>();
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string>();
  const detailRequestId = useRef(0);
  const diffRequestId = useRef(0);
  const listRequestGate = useRef(createLogListRequestGate());
  const selectedDetail = detail?.revision === selectedRevision ? detail : undefined;
  const systemIcons = useSystemFileIcons(api, selectedDetail?.tree ?? []);

  const loadInitial = useCallback(async function requestInitialLog(): Promise<void> {
    const ticket = beginLogListRequest(listRequestGate.current, "initial");
    if (!ticket) return;
    setLoading(true);
    setLoadingMore(false);
    setInitialError(undefined);
    setPageError(undefined);
    try {
      const page = await api.log(100, undefined, ticket.controller.signal);
      if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
      setEntries(page.entries);
      setNextRevision(page.nextRevision);
      if (page.entries[0]) {
        setSelectedRevision((current) => (
          current !== undefined && page.entries.some((entry) => entry.revision === current)
            ? current
            : page.entries[0]!.revision
        ));
      } else {
        setSelectedRevision(undefined);
        setDetail(undefined);
        setExpanded(new Set());
      }
    } catch (error) {
      if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
      if (isAuthRequired(error)) {
        onAuthRequired(async () => {
          if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
          await requestInitialLog();
        });
      } else {
        setInitialError(requestErrorMessage(error, "log.loadError"));
      }
    } finally {
      if (logListRequestIsCurrent(listRequestGate.current, ticket)) setLoading(false);
      finishLogListRequest(listRequestGate.current, ticket);
    }
  }, [api, onAuthRequired]);

  useEffect(() => {
    void loadInitial();
    return () => invalidateLogListRequests(listRequestGate.current);
  }, [loadInitial, refreshKey]);
  useEffect(() => {
    const requestId = detailRequestId.current + 1;
    detailRequestId.current = requestId;
    setDetail(undefined);
    setDetailError(undefined);
    setDetailLoading(selectedRevision !== undefined);
    if (selectedRevision === undefined) {
      setExpanded(new Set());
      return;
    }
    const revision = selectedRevision;
    const controller = new AbortController();
    const requestIsCurrent = (): boolean =>
      !controller.signal.aborted && detailRequestId.current === requestId;
    const loadDetail = async (): Promise<void> => {
      if (!requestIsCurrent()) return;
      setDetailLoading(true);
      setDetailError(undefined);
      try {
        const value = await api.revision(revision, controller.signal);
        if (requestIsCurrent()) {
          setDetail(value);
          setExpanded(new Set(directoryIds(value.tree)));
        }
      } catch (error) {
        if (requestIsCurrent()) {
          if (isAuthRequired(error)) {
            onAuthRequired(async () => {
              if (!requestIsCurrent()) return;
              await loadDetail();
            });
          } else {
            setDetailError(requestErrorMessage(error, "log.revisionError"));
          }
        }
      } finally {
        if (requestIsCurrent()) setDetailLoading(false);
      }
    };
    void loadDetail();
    return () => controller.abort();
  }, [api, detailRequestAttempt, onAuthRequired, selectedRevision]);

  useEffect(() => {
    const requestId = diffRequestId.current + 1;
    diffRequestId.current = requestId;
    if (!revisionDiffVisible || selectedRevision === undefined) {
      setRevisionDiff(undefined);
      setDiffError(undefined);
      setDiffLoading(false);
      return;
    }
    const controller = new AbortController();
    setRevisionDiff(undefined);
    setDiffError(undefined);
    const loadRevisionDiff = async (): Promise<void> => {
      setDiffLoading(true);
      try {
        const nextDiff = await api.revisionDiff(selectedRevision, controller.signal);
        if (!controller.signal.aborted && diffRequestId.current === requestId) setRevisionDiff(nextDiff);
      } catch (error) {
        if (!controller.signal.aborted && diffRequestId.current === requestId) {
          if (isAuthRequired(error)) {
            onAuthRequired(loadRevisionDiff);
          } else {
            setDiffError(requestErrorMessage(error, "log.diffError"));
          }
        }
      } finally {
        if (!controller.signal.aborted && diffRequestId.current === requestId) setDiffLoading(false);
      }
    };
    void loadRevisionDiff();
    return () => controller.abort();
  }, [api, revisionDiffVisible, selectedRevision]);

  const filteredEntries = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    if (!normalized) return entries;
    return entries.filter((entry) =>
      [entry.revision, entry.author, entry.message, ...entry.changedPaths.map((changed) => changed.path)]
        .join(" ")
        .toLocaleLowerCase()
        .includes(normalized),
    );
  }, [entries, query]);

  const loadMore = useCallback(async function requestLogPage(fromRevision: number): Promise<void> {
    const ticket = beginLogListRequest(listRequestGate.current, "page");
    if (!ticket) return;
    setLoadingMore(true);
    setPageError(undefined);
    try {
      const page = await api.log(100, fromRevision, ticket.controller.signal);
      if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
      setEntries((current) => current.concat(page.entries));
      setNextRevision(page.nextRevision);
    } catch (error) {
      if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
      if (isAuthRequired(error)) {
        onAuthRequired(async () => {
          if (!logListRequestIsCurrent(listRequestGate.current, ticket)) return;
          await requestLogPage(fromRevision);
        });
      } else {
        setPageError({
          message: requestErrorMessage(error, "log.olderError"),
          fromRevision,
        });
      }
    } finally {
      if (logListRequestIsCurrent(listRequestGate.current, ticket)) setLoadingMore(false);
      finishLogListRequest(listRequestGate.current, ticket);
    }
  }, [api, onAuthRequired]);

  return (
    <div class={`log-layout ${revisionDiffVisible ? "log-layout--with-diff" : ""}`}>
      <div class="log-workspace">
        <section class="log-list-panel">
          <header class="panel-header">
            <div class="panel-header__title"><span>{t("log.title")}</span><span class="count-badge">{entries.length}</span></div>
            <div class="panel-header__actions">
              <label class="toolbar-search toolbar-search--wide">
                <Icon name="search" />
                <input aria-label={t("log.search")} value={query} onInput={(event) => setQuery(event.currentTarget.value)} placeholder={t("log.searchPlaceholder")} />
                {query ? <IconButton icon="close" label={t("log.clearSearch")} onClick={() => setQuery("")} /> : null}
              </label>
              <IconButton icon="refresh" label={t("log.refresh")} onClick={() => void loadInitial()} />
            </div>
          </header>
          <div class="log-columns" aria-hidden="true">
            <span>{t("log.revisionMessage")}</span><span>{t("log.author")}</span><span>{t("log.date")}</span><span>{t("log.paths")}</span>
          </div>
          <div class="log-list" role="group" aria-label={t("log.revisions")}>
            {loading ? <Spinner label={t("log.loading")} /> : null}
            {!loading && initialError ? (
              <div class="error-state" role="alert">
                <span>{t("log.loadFailed", { error: initialError })}</span>
                <Button compact icon="refresh" onClick={() => void loadInitial()}>{t("log.tryAgain")}</Button>
              </div>
            ) : null}
            {!loading && !initialError && entries.length === 0 ? <div class="empty-state">{t("log.empty")}</div> : null}
            {!loading && !initialError && entries.length > 0 && filteredEntries.length === 0 ? <div class="empty-state">{t("log.noMatch")}</div> : null}
            {!loading && !initialError ? filteredEntries.map((entry) => {
              const currentWorkingCopyRevision = entry.revision === currentRevision;
              return (
              <button
                type="button"
                class={`log-row ${selectedRevision === entry.revision ? "log-row--active" : ""}${currentWorkingCopyRevision ? " log-row--working-copy-revision" : ""}`}
                aria-pressed={selectedRevision === entry.revision}
                key={entry.revision}
                title={currentWorkingCopyRevision ? t("log.currentRevision") : undefined}
                onClick={() => setSelectedRevision(entry.revision)}
              >
                <span class="log-row__message"><strong>r{entry.revision}</strong><span title={entry.message}>{entry.message || t("log.noMessage")}</span></span>
                <span>{entry.author || "—"}</span>
                <span>{formatDate(entry.date)}</span>
                <span class="log-row__paths">{entry.changedPaths.length}</span>
              </button>
              );
            }) : null}
            {!loading && !initialError && pageError ? (
              <div class="error-state" role="alert">
                <span>{t("log.olderFailed", { error: pageError.message })}</span>
                <Button compact icon="refresh" disabled={loadingMore} onClick={() => void loadMore(pageError.fromRevision)}>{t("log.tryAgain")}</Button>
              </div>
            ) : !loading && !initialError && nextRevision !== undefined ? (
              <Button compact icon="history" disabled={loadingMore} onClick={() => void loadMore(nextRevision)}>
                {loadingMore ? t("log.loadingMore") : t("log.loadOlder")}
              </Button>
            ) : null}
          </div>
        </section>
        <section class="revision-panel">
          <header class="panel-header">
            <div class="panel-header__title">
              <span>{selectedRevision !== undefined ? t("log.revisionTitle", { revision: selectedRevision }) : t("log.details")}</span>
            </div>
            <Button compact icon="diff" pressed={revisionDiffVisible} disabled={selectedRevision === undefined} onClick={() => onRevisionDiffVisibleChange(!revisionDiffVisible)}>
              {revisionDiffVisible ? t("log.hideDiff") : t("log.showDiff")}
            </Button>
          </header>
          {selectedRevision === undefined ? (
            <div class="empty-state">{t("log.selectRevision")}</div>
          ) : detailError ? (
            <div class="error-state" role="alert">
              <span>{t("log.revisionLoadFailed", { revision: selectedRevision, error: detailError })}</span>
              <Button
                compact
                icon="refresh"
                onClick={() => {
                  setDetailLoading(true);
                  setDetailError(undefined);
                  setDetailRequestAttempt((current) => current + 1);
                }}
              >
                {t("log.tryAgain")}
              </Button>
            </div>
          ) : detailLoading || !selectedDetail ? <Spinner label={t("log.loadingDetails")} /> : (
            <>
              <div class="revision-summary">
                <div><span>{t("log.author")}</span><strong>{selectedDetail.author || "—"}</strong></div>
                <div><span>{t("log.date")}</span><strong>{formatDate(selectedDetail.date)}</strong></div>
                <p>{selectedDetail.message || t("log.noCommitMessage")}</p>
              </div>
              <div class="revision-paths-title"><span>{t("log.changedPaths")}</span><span>{selectedDetail.changedPaths.length}</span></div>
              <VirtualTree
                nodes={selectedDetail.tree}
                expanded={expanded}
                selection={new Set()}
                onExpandedChange={setExpanded}
                onSelectionChange={() => undefined}
                emptyMessage={t("log.noChangedPaths")}
                selectable={false}
                systemIcons={systemIcons}
              />
            </>
          )}
        </section>
      </div>
      {revisionDiffVisible ? (
        <DiffPanel
          diff={revisionDiff}
          path={selectedRevision !== undefined ? `r${selectedRevision}` : undefined}
          loading={diffLoading}
          error={diffError}
          emptyMessage={t("log.selectRevisionDiff")}
          onClose={() => onRevisionDiffVisibleChange(false)}
        />
      ) : null}
    </div>
  );
}
