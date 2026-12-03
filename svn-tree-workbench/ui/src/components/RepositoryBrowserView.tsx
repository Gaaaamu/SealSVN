import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiClient, isAuthRequired } from "../api";
import { parseNonNegativeSafeInteger } from "../lib/numeric-input";
import { documentTranslator } from "../i18n";
import type { RepositoryEntry, RepositoryFilePreview, RepositoryListing } from "../types";
import { Button, Icon, IconButton, Spinner } from "./primitives";

function displayBytes(value: number | undefined): string {
  if (value === undefined) return "—";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function displayDate(value: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function validRevision(value: string): boolean {
  return value.trim().toUpperCase() === "HEAD"
    || parseNonNegativeSafeInteger(value) !== undefined;
}

function breadcrumbPaths(path: string, rootLabel: string): { label: string; path: string }[] {
  const items = [{ label: rootLabel, path: "/" }];
  if (path === "/") return items;
  let current = "";
  for (const segment of path.split("/").filter(Boolean)) {
    current += `/${segment}`;
    items.push({ label: segment, path: current });
  }
  return items;
}

function RepositoryPreview({ preview, selected, loading, onPreview }: {
  preview?: RepositoryFilePreview;
  selected?: RepositoryEntry;
  loading: boolean;
  onPreview: () => void;
}) {
  const t = documentTranslator();
  return (
    <aside class="repository-preview">
      <header class="repository-preview__header">
        <div><span>{t("repositoryBrowser.filePreview")}</span>{selected ? <small title={selected.path}>{selected.path}</small> : null}</div>
        <Button compact icon="open-preview" disabled={!selected || selected.kind !== "file" || loading} onClick={onPreview}>{loading ? t("repositoryBrowser.loading") : t("repositoryBrowser.preview")}</Button>
      </header>
      {!selected ? (
        <div class="repository-preview__empty"><Icon name="file" /><span>{t("repositoryBrowser.selectFile")}</span></div>
      ) : selected.kind === "dir" ? (
        <div class="repository-preview__empty"><Icon name="folder" /><span>{t("repositoryBrowser.openDirectory")}</span></div>
      ) : loading ? (
        <div class="repository-preview__empty"><Spinner label={t("repositoryBrowser.readingFile")} /></div>
      ) : !preview ? (
        <div class="repository-preview__empty"><Icon name="open-preview" /><span>{t("repositoryBrowser.fetchedOnDemand")}</span></div>
      ) : preview.text !== undefined && !preview.binary && !preview.tooLarge ? (
        <>
          <dl class="repository-preview__metadata">
            <div><dt>{t("repositoryBrowser.revision")}</dt><dd>r{preview.revision}</dd></div>
            <div><dt>{t("repositoryBrowser.size")}</dt><dd>{displayBytes(preview.size)}</dd></div>
            <div><dt>{t("repositoryBrowser.encoding")}</dt><dd>{preview.encoding ?? t("repositoryBrowser.text")}</dd></div>
            <div><dt>{t("repositoryBrowser.lineEndings")}</dt><dd>{preview.eol ?? t("repositoryBrowser.unknown")}</dd></div>
          </dl>
          <pre class="repository-preview__content" tabIndex={0}>{preview.text}</pre>
        </>
      ) : (
        <div class="repository-preview__unsupported">
          <Icon name={preview.binary ? "file-binary" : "files"} />
          <strong>{preview.binary ? t("repositoryBrowser.binaryFile") : preview.tooLarge ? t("repositoryBrowser.previewLimit") : t("repositoryBrowser.previewUnavailable")}</strong>
          <span>{preview.mimeType ?? preview.contentKind}</span>
          <dl>
            <div><dt>{t("repositoryBrowser.path")}</dt><dd>{preview.path}</dd></div>
            <div><dt>{t("repositoryBrowser.revision")}</dt><dd>r{preview.revision}</dd></div>
            <div><dt>{t("repositoryBrowser.size")}</dt><dd>{displayBytes(preview.size)}</dd></div>
            {preview.sha256 ? <div><dt>SHA-256</dt><dd>{preview.sha256}</dd></div> : null}
          </dl>
        </div>
      )}
    </aside>
  );
}

export function RepositoryBrowserView({
  api,
  repositoryRoot,
  onNotice,
  onAuthenticationRequired,
}: {
  api: ApiClient;
  repositoryRoot: string;
  onNotice: (message: string, tone?: "success" | "error") => void;
  onAuthenticationRequired: (retry: () => Promise<void>, repositoryRoot?: string) => void;
}) {
  const t = documentTranslator();
  const [listing, setListing] = useState<RepositoryListing>();
  const [selectedPath, setSelectedPath] = useState<string>();
  const [preview, setPreview] = useState<RepositoryFilePreview>();
  const [revision, setRevision] = useState("HEAD");
  const [revisionDraft, setRevisionDraft] = useState("HEAD");
  const [pegRevision, setPegRevision] = useState("");
  const [pegRevisionDraft, setPegRevisionDraft] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [failedRequest, setFailedRequest] = useState<{ path: string; revision: string; pegRevision: string }>();
  const listController = useRef<AbortController>();
  const previewController = useRef<AbortController>();
  const entriesReference = useRef<HTMLDivElement>(null);
  const listStateReference = useRef<HTMLDivElement>(null);
  const focusListingAfterLoad = useRef(false);

  const selected = useMemo(() => listing?.entries.find((entry) => entry.path === selectedPath), [listing?.entries, selectedPath]);
  const breadcrumbs = useMemo(() => breadcrumbPaths(listing?.path ?? "/", t("repositoryBrowser.root")), [listing?.path, t]);
  const pinnedRevision = listing ? String(listing.revision) : revision;
  const pinnedPegRevision = listing ? String(listing.pegRevision) : pegRevision;

  const loadDirectory = useCallback(async (path: string, requestedRevision: string, requestedPegRevision: string) => {
    listController.current?.abort();
    previewController.current?.abort();
    const controller = new AbortController();
    listController.current = controller;
    setLoading(true);
    setError(undefined);
    setFailedRequest(undefined);
    setSelectedPath(undefined);
    setPreview(undefined);
    try {
      const next = await api.repositoryList({ path, revision: requestedRevision, ...(requestedPegRevision ? { pegRevision: requestedPegRevision } : {}) }, controller.signal);
      if (controller.signal.aborted) return;
      setListing(next);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (isAuthRequired(caught)) {
        onAuthenticationRequired(async () => { await loadDirectory(path, requestedRevision, requestedPegRevision); }, repositoryRoot);
      } else {
        setError(caught instanceof Error ? caught.message : documentTranslator()("repositoryBrowser.browseError"));
        setFailedRequest({ path, revision: requestedRevision, pegRevision: requestedPegRevision });
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [api, onAuthenticationRequired, repositoryRoot]);

  useEffect(() => {
    void loadDirectory("/", "HEAD", "");
    return () => {
      listController.current?.abort();
      previewController.current?.abort();
    };
  }, [loadDirectory]);

  useEffect(() => {
    if (loading || !focusListingAfterLoad.current) return;
    focusListingAfterLoad.current = false;
    requestAnimationFrame(() => {
      const target = entriesReference.current?.querySelector<HTMLButtonElement>("button") ?? listStateReference.current;
      target?.focus();
    });
  }, [error, listing, loading]);

  const navigate = (path: string, remember = true) => {
    if (remember && listing && path !== listing.path) setHistory((current) => [...current, listing.path]);
    focusListingAfterLoad.current = true;
    void loadDirectory(path, pinnedRevision, pinnedPegRevision);
  };

  const goBack = () => {
    const target = history.at(-1);
    if (!target) return;
    setHistory((current) => current.slice(0, -1));
    focusListingAfterLoad.current = true;
    void loadDirectory(target, pinnedRevision, pinnedPegRevision);
  };

  const applyRevision = () => {
    const nextRevision = revisionDraft.trim().toUpperCase();
    const nextPeg = pegRevisionDraft.trim().toUpperCase();
    if (!validRevision(nextRevision)) {
      onNotice(t("repositoryBrowser.revisionInvalid"), "error");
      return;
    }
    if (nextPeg && !validRevision(nextPeg)) {
      onNotice(t("repositoryBrowser.pegInvalid"), "error");
      return;
    }
    setRevision(nextRevision);
    setPegRevision(nextPeg);
    setHistory([]);
    focusListingAfterLoad.current = true;
    void loadDirectory(listing?.path ?? "/", nextRevision, nextPeg);
  };

  const selectEntry = (entry: RepositoryEntry) => {
    previewController.current?.abort();
    previewController.current = undefined;
    setPreviewLoading(false);
    setSelectedPath(entry.path);
    setPreview(undefined);
  };

  const loadPreview = useCallback(async () => {
    if (!selected || selected.kind !== "file") return;
    previewController.current?.abort();
    const controller = new AbortController();
    previewController.current = controller;
    setPreviewLoading(true);
    setPreview(undefined);
    try {
      const next = await api.repositoryFile({ path: selected.path, revision: pinnedRevision, ...(pinnedPegRevision ? { pegRevision: pinnedPegRevision } : {}) }, controller.signal);
      if (!controller.signal.aborted) setPreview(next);
    } catch (caught) {
      if (controller.signal.aborted) return;
      if (isAuthRequired(caught)) {
        onAuthenticationRequired(async () => { await loadPreview(); }, repositoryRoot);
      } else {
        onNotice(caught instanceof Error ? caught.message : documentTranslator()("repositoryBrowser.previewError"), "error");
      }
    } finally {
      if (!controller.signal.aborted) setPreviewLoading(false);
    }
  }, [api, onAuthenticationRequired, onNotice, pinnedPegRevision, pinnedRevision, repositoryRoot, selected]);

  return (
    <div class="repository-browser">
      <header class="panel-header">
        <div class="panel-header__title"><span>{t("repositoryBrowser.title")}</span><span class="panel-header__path" title={listing?.resolvedUrl ?? repositoryRoot}>{listing?.resolvedUrl ?? repositoryRoot}</span></div>
        {listing ? <span class="repository-browser__pinned">{t("repositoryBrowser.pinned", { revision: listing.revision })}</span> : null}
      </header>
      <div class="panel-commandbar repository-browser__commandbar">
        <IconButton icon="arrow-left" label={t("repositoryBrowser.back")} disabled={!history.length || loading} onClick={goBack} />
        <IconButton icon="arrow-up" label={t("repositoryBrowser.up")} disabled={!listing?.parentPath || loading} onClick={() => listing?.parentPath && navigate(listing.parentPath)} />
        <IconButton icon="refresh" label={t("repositoryBrowser.refresh")} disabled={loading} onClick={() => void loadDirectory(listing?.path ?? "/", pinnedRevision, pinnedPegRevision)} />
        <nav class="repository-breadcrumbs" aria-label={t("repositoryBrowser.pathNav")}>
          {breadcrumbs.map((item, index) => (
            <span key={item.path}><button type="button" disabled={loading || item.path === listing?.path} onClick={() => navigate(item.path)}>{item.label}</button>{index < breadcrumbs.length - 1 ? <Icon name="chevron-right" /> : null}</span>
          ))}
        </nav>
        <span class="commandbar-spacer" />
        <label class="repository-revision"><span>{t("repositoryBrowser.revision")}</span><input aria-label={t("repositoryBrowser.revisionInput")} value={revisionDraft} onInput={(event) => setRevisionDraft(event.currentTarget.value)} onKeyDown={(event) => event.key === "Enter" && applyRevision()} /></label>
        <label class="repository-peg"><span>{t("repositoryBrowser.peg")}</span><input aria-label={t("repositoryBrowser.pegInput")} value={pegRevisionDraft} placeholder={t("repositoryBrowser.same")} onInput={(event) => setPegRevisionDraft(event.currentTarget.value)} onKeyDown={(event) => event.key === "Enter" && applyRevision()} /></label>
        <Button compact icon="go-to-file" disabled={loading} onClick={applyRevision}>{t("repositoryBrowser.go")}</Button>
      </div>

      <div class="repository-browser__main">
        <section class="repository-list-panel">
          <div class="repository-columns" aria-hidden="true"><span>{t("repositoryBrowser.name")}</span><span>{t("repositoryBrowser.revision")}</span><span>{t("repositoryBrowser.author")}</span><span>{t("repositoryBrowser.modified")}</span><span>{t("repositoryBrowser.size")}</span></div>
          {loading ? <div class="repository-list-state"><Spinner label={t("repositoryBrowser.loadingDirectory")} /></div> : error ? (
            <div ref={listStateReference} class="repository-list-state error-state" role="alert" tabIndex={-1}><span>{error}</span><Button compact icon="refresh" onClick={() => {
              const retry = failedRequest ?? { path: listing?.path ?? "/", revision: pinnedRevision, pegRevision: pinnedPegRevision };
              void loadDirectory(retry.path, retry.revision, retry.pegRevision);
            }}>{t("repositoryBrowser.tryAgain")}</Button></div>
          ) : listing?.entries.length ? (
            <div ref={entriesReference} class="repository-entries" aria-label={t("repositoryBrowser.entriesIn", { path: listing.path })}>
              {listing.entries.map((entry) => (
                <button
                  type="button"
                  aria-pressed={entry.path === selectedPath}
                  class={entry.path === selectedPath ? "repository-row repository-row--selected" : "repository-row"}
                  key={entry.path}
                  onClick={() => selectEntry(entry)}
                  onDblClick={() => entry.kind === "dir" && navigate(entry.path)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && entry.kind === "dir") {
                      event.preventDefault();
                      navigate(entry.path);
                    }
                  }}
                >
                  <span class="repository-row__name"><Icon name={entry.kind === "dir" ? "folder" : "file"} /><span title={entry.name}>{entry.name}</span>{entry.lock ? <Icon name="lock-small" /> : null}</span>
                  <span>r{entry.lastChangedRevision}</span>
                  <span title={entry.author}>{entry.author || "—"}</span>
                  <span title={entry.date}>{displayDate(entry.date)}</span>
                  <span>{entry.kind === "dir" ? "—" : displayBytes(entry.size)}</span>
                </button>
              ))}
            </div>
          ) : (
            <div ref={listStateReference} class="repository-list-state" role="status" tabIndex={-1}><span>{t("repositoryBrowser.empty")}</span></div>
          )}
        </section>
        <RepositoryPreview preview={preview} selected={selected} loading={previewLoading} onPreview={() => void loadPreview()} />
      </div>
    </div>
  );
}
