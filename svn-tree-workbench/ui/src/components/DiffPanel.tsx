import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FileDiff } from "../types";
import {
  DIFF_ROW_HEIGHT,
  beginDiffCopyRequest,
  copyRawDiff,
  createDiffCopyRequestGate,
  diffCopyRequestIsCurrent,
  diffRenderWindow,
  diffTableMinWidth,
  matchingDiffLineIndexes,
  shouldNavigateDiffSearch,
  stepDiffMatch,
  syncDiffCopyRequestContext,
} from "../lib/diff-view";
import {
  observeVirtualViewport,
  readVirtualViewport,
  type VirtualViewportSnapshot,
} from "../lib/virtual-viewport";
import { documentTranslator } from "../i18n";
import { formatByteSize } from "../lib/format-bytes";
import { Icon, IconButton, Spinner, ToolbarSearch } from "./primitives";

function formatBytes(size: number | undefined, unknownSize: string): string {
  return size === undefined ? unknownSize : formatByteSize(size);
}

export function DiffPanel({
  diff,
  path,
  loading,
  error,
  emptyMessage,
  placement = "side",
  onClose,
}: {
  diff?: FileDiff;
  path?: string;
  loading: boolean;
  error?: string;
  emptyMessage?: string;
  placement?: "side" | "working-copy";
  onClose: () => void;
}) {
  const t = documentTranslator();
  const displayedEmptyMessage = emptyMessage ?? t("diff.empty");
  const visiblePath = diff?.path ?? path;
  const [viewport, setViewport] = useState<VirtualViewportSnapshot>({
    scrollTop: 0,
    viewportHeight: 360,
  });
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState<number>();
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const contentReference = useRef<HTMLDivElement>(null);
  const findToolbarReference = useRef<HTMLDivElement>(null);
  const copyResetTimer = useRef<number>();
  const textLines = !loading && !error && diff && !diff.binary ? diff.lines : [];
  const copyContext = useMemo(
    () => ({ path: diff?.path, raw: diff?.raw }),
    [diff?.path, diff?.raw],
  );
  const copyRequestGate = useRef(createDiffCopyRequestGate(copyContext));
  syncDiffCopyRequestContext(copyRequestGate.current, copyContext);
  const renderWindow = diffRenderWindow(textLines.length, viewport);
  const visibleLines = textLines.slice(renderWindow.start, renderWindow.end);
  const matches = useMemo(
    () => matchingDiffLineIndexes(textLines, query),
    [query, textLines],
  );
  const matchSet = useMemo(() => new Set(matches), [matches]);
  const tableMinWidth = useMemo(() => diffTableMinWidth(textLines), [textLines]);

  const applyViewportSnapshot = (snapshot: VirtualViewportSnapshot) => {
    setViewport((current) => (
      current.scrollTop === snapshot.scrollTop
      && current.viewportHeight === snapshot.viewportHeight
        ? current
        : snapshot
    ));
  };

  useEffect(() => {
    const element = contentReference.current;
    if (!element) return;
    return observeVirtualViewport(element, applyViewportSnapshot);
  }, [renderWindow.virtualized, textLines.length]);

  useEffect(() => {
    if (contentReference.current) contentReference.current.scrollTop = 0;
    if (copyResetTimer.current !== undefined) {
      window.clearTimeout(copyResetTimer.current);
      copyResetTimer.current = undefined;
    }
    setViewport((current) => ({ ...current, scrollTop: 0 }));
    setQuery("");
    setActiveMatch(undefined);
    setCopyState("idle");
  }, [diff?.path, diff?.raw]);

  useEffect(() => () => {
    if (copyResetTimer.current !== undefined) window.clearTimeout(copyResetTimer.current);
    syncDiffCopyRequestContext(copyRequestGate.current, {});
  }, []);

  const navigateMatch = (direction: -1 | 1) => {
    const next = stepDiffMatch(matches, activeMatch, direction);
    setActiveMatch(next);
    const element = contentReference.current;
    if (next === undefined || !element) return;
    const targetTop = next * DIFF_ROW_HEIGHT;
    const centeredTop = Math.max(targetTop - Math.floor(element.clientHeight / 2), 0);
    element.scrollTop = centeredTop;
    applyViewportSnapshot(readVirtualViewport(element));
  };

  const copyFullDiff = async () => {
    if (!diff) return;
    const ticket = beginDiffCopyRequest(copyRequestGate.current, copyContext);
    if (copyResetTimer.current !== undefined) window.clearTimeout(copyResetTimer.current);
    let outcome: "copied" | "failed";
    try {
      await copyRawDiff(diff.raw, navigator.clipboard);
      outcome = "copied";
    } catch {
      outcome = "failed";
    }
    if (!diffCopyRequestIsCurrent(copyRequestGate.current, ticket, copyContext)) return;
    setCopyState(outcome);
    copyResetTimer.current = window.setTimeout(() => setCopyState("idle"), 2_000);
  };

  const renderLine = (line: FileDiff["lines"][number], absoluteIndex: number) => (
    <div
      class={`diff-line diff-line--${line.type}${matchSet.has(absoluteIndex) ? " diff-line--match" : ""}${activeMatch === absoluteIndex ? " diff-line--active-match" : ""}`}
      role="row"
      aria-rowindex={absoluteIndex + 2}
      key={`${absoluteIndex}:${line.text}`}
      style={renderWindow.virtualized ? { top: `${absoluteIndex * DIFF_ROW_HEIGHT}px` } : undefined}
    >
      <span class="diff-line__number" role="cell" aria-colindex={1}>
        {line.oldLine ?? ""}
      </span>
      <span class="diff-line__number" role="cell" aria-colindex={2}>
        {line.newLine ?? ""}
      </span>
      <span class="diff-line__prefix" role="cell" aria-colindex={3}>
        {line.type === "add" ? "+" : line.type === "remove" ? "−" : " "}
      </span>
      <code class="diff-line__text" role="cell" aria-colindex={4}>
        {line.text || " "}
      </code>
    </div>
  );

  return (
    <aside
      class={`diff-panel diff-panel--${placement}`}
      aria-label={t("diff.viewer")}
      onKeyDown={(event) => {
        if (
          !renderWindow.virtualized
          || !(event.ctrlKey || event.metaKey)
          || event.key.toLowerCase() !== "f"
        ) return;
        event.preventDefault();
        findToolbarReference.current?.querySelector<HTMLInputElement>("input")?.focus();
      }}
    >
      <header class="panel-header diff-panel__header">
        <div class="panel-header__title">
          <span>{t("diff.title")}</span>
          {visiblePath ? <span class="panel-header__path" title={visiblePath}>{visiblePath}</span> : null}
        </div>
        <div class="panel-header__actions">
          {renderWindow.virtualized && diff && !diff.binary ? (
            <IconButton
              icon={copyState === "copied" ? "check" : copyState === "failed" ? "error" : "copy"}
              // a failed copy names the reason it failed. The
              // clipboard API is absent outside a secure context and refuses
              // without permission, so "Copy failed" alone leaves the user with
              // nothing to act on.
              label={copyState === "copied"
                ? t("diff.fullCopied")
                : copyState === "failed"
                  ? t("diff.copyFailedReason")
                  : t("diff.copy")}
              className="diff-panel__copy"
              onClick={() => void copyFullDiff()}
            />
          ) : null}
          <IconButton icon="close" label={t("diff.close")} onClick={onClose} />
        </div>
      </header>
      {renderWindow.virtualized ? (
        <div
          class="diff-panel__find"
          ref={findToolbarReference}
          onKeyDown={(event) => {
            if (shouldNavigateDiffSearch(
              event,
              findToolbarReference.current?.querySelector("input") ?? null,
            )) {
              event.preventDefault();
              navigateMatch(event.shiftKey ? -1 : 1);
            }
          }}
        >
          <ToolbarSearch
            value={query}
            onChange={(value) => {
              setQuery(value);
              setActiveMatch(undefined);
            }}
            placeholder={t("diff.find")}
            clearLabel={t("diff.clearSearch")}
          />
          <span class="diff-panel__find-count" aria-live="polite">
            {query
              ? t("diff.matchCount", { current: activeMatch === undefined ? 0 : matches.indexOf(activeMatch) + 1, total: matches.length.toLocaleString() })
              : t("diff.lineCount", { count: textLines.length.toLocaleString() })}
          </span>
          <IconButton icon="chevron-up" label={t("diff.previousMatch")} disabled={!matches.length} onClick={() => navigateMatch(-1)} />
          <IconButton icon="chevron-down" label={t("diff.nextMatch")} disabled={!matches.length} onClick={() => navigateMatch(1)} />
        </div>
      ) : null}
      <div
        class="diff-panel__content"
        ref={contentReference}
        tabIndex={renderWindow.virtualized ? 0 : undefined}
        onScroll={(event) => applyViewportSnapshot(readVirtualViewport(event.currentTarget))}
      >
        {loading ? <Spinner label={t("diff.loading")} /> : null}
        {error ? <div class="error-state">{error}</div> : null}
        {!loading && !error && !diff ? <div class="empty-state">{displayedEmptyMessage}</div> : null}
        {!loading && !error && diff?.binary ? (
          <div class="binary-state">
            <span class="binary-state__icon"><Icon name="file-binary" /></span>
            <strong>{t("diff.binaryFile")}</strong>
            <span>{t("diff.binaryExplanation")}</span>
            <span>{formatBytes(diff.size, t("diff.unknownSize"))}</span>
          </div>
        ) : null}
        {!loading && !error && diff && !diff.binary && diff.lines.length === 0 ? (
          <div class="empty-state">{t("diff.noText")}</div>
        ) : null}
        {!loading && !error && diff && !diff.binary && diff.lines.length > 0 ? (
          <div
            class={`diff-table${renderWindow.virtualized ? " diff-table--virtual" : ""}`}
            role="table"
            aria-label={t("diff.forPath", { path: diff.path })}
            aria-rowcount={diff.lines.length + 1}
            aria-colcount={4}
            style={renderWindow.virtualized ? { minWidth: `${tableMinWidth}px` } : undefined}
          >
            <div class="sr-only" role="rowgroup">
              <div role="row" aria-rowindex={1}>
                <span role="columnheader" aria-colindex={1}>{t("diff.oldLine")}</span>
                <span role="columnheader" aria-colindex={2}>{t("diff.newLine")}</span>
                <span role="columnheader" aria-colindex={3}>{t("diff.changeMarker")}</span>
                <span role="columnheader" aria-colindex={4}>{t("diff.content")}</span>
              </div>
            </div>
            <div
              class={renderWindow.virtualized ? "diff-table__spacer" : undefined}
              role="rowgroup"
              style={renderWindow.virtualized
                ? { height: `${renderWindow.totalHeight}px` }
                : undefined}
            >
              {renderWindow.virtualized
                ? visibleLines.map((line, index) => (
                    renderLine(line, renderWindow.start + index)
                  ))
                : diff.lines.map((line, index) => renderLine(line, index))}
            </div>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
