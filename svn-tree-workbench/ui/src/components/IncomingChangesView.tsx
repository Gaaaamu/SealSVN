import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ApiClient } from "../api";
import type { RepositoryCheckState, RepositoryStatusGroup, RepositoryStatusItem, RepositoryStatusSnapshot, TreeNode } from "../types";
import { incomingFeedback } from "../lib/incoming-feedback";
import { fileVisual, systemFileIconKey } from "../lib/file-visual";
import { planIncomingRows, projectIncomingRows } from "../lib/incoming-rows";
import { selectVisibleIds, selectionStateForPaths, toggleSelectionPaths } from "../lib/tree";
import { useSystemFileIcons } from "../lib/system-file-icons";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { observeVirtualViewport, readVirtualViewport, type VirtualViewportSnapshot } from "../lib/virtual-viewport";
import { planVirtualWindow, scrollTopForVirtualIndex } from "../lib/virtual-window";
import { CANCEL_ACTION_ICON } from "../lib/operation-feedback";
import { Button, ContextMenu, Icon, IconButton, ToolbarSearch, TriStateCheckbox } from "./primitives";
import { revealLocalPath } from "../lib/file-explorer";

const INCOMING_ROW_HEIGHT = 42;
const INCOMING_OVERSCAN = 12;

interface IncomingRow {
  id: string;
  groupId: string;
  searchText: string;
  item: RepositoryStatusItem;
}

/** "." is SVN's name for the scope itself; screen readers get a word instead. */
function groupDisplayName(group: RepositoryStatusGroup, t: ReturnType<typeof documentTranslator>): string {
  return group.path === "." || group.path === "" ? t("incoming.workingCopy") : group.path;
}

function groupId(group: RepositoryStatusGroup, index: number): string {
  return `${index}:${group.target.repositoryUuid}:${group.scopePath}`;
}

function incomingStatus(item: RepositoryStatusItem): string {
  if (!item.outOfDate) return "Local only";
  if (item.repositoryItemStatus !== "none" && item.repositoryItemStatus !== "normal") return item.repositoryItemStatus;
  return `properties ${item.repositoryPropertyStatus}`;
}

const REPOSITORY_STATUS_KEYS: Readonly<Record<string, MessageKey>> = {
  added: "incoming.status.added",
  deleted: "incoming.status.deleted",
  modified: "incoming.status.modified",
  replaced: "incoming.status.replaced",
  conflicted: "incoming.status.conflicted",
  obstructed: "incoming.status.obstructed",
  missing: "incoming.status.missing",
  external: "incoming.status.external",
};

function repositoryStatusLabel(status: string, t: ReturnType<typeof documentTranslator>): string {
  const key = REPOSITORY_STATUS_KEYS[status];
  return key ? t(key) : status;
}

function hasLocalCollision(item: RepositoryStatusItem): boolean {
  return !["normal", "none"].includes(item.itemStatus) || !["normal", "none"].includes(item.propertyStatus) || item.treeConflicted;
}

export function IncomingChangesView({
  api,
  snapshot,
  checking,
  checkState = { state: "unchecked" },
  stale = false,
  readOnly,
  includeExternals,
  onIncludeExternalsChange,
  onCheck,
  onCancelCheck,
  onUpdate,
  onNotice,
}: {
  api: ApiClient;
  snapshot?: RepositoryStatusSnapshot;
  checking: boolean;
  checkState?: RepositoryCheckState;
  stale?: boolean;
  readOnly: boolean;
  includeExternals: boolean;
  onIncludeExternalsChange: (value: boolean) => void;
  onCheck: () => void;
  onCancelCheck: () => void;
  onUpdate: (paths: string[]) => void;
  onNotice?: (message: string, tone?: "success" | "error") => void;
}) {
  const t = documentTranslator();
  const feedback = incomingFeedback(snapshot, checkState, checking, stale, includeExternals);
  const incompleteCount = new Set(checkState.issues?.map((issue) => issue.ownerPath)).size;
  const [query, setQuery] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string }>();
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(360);
  const [focusedRowId, setFocusedRowId] = useState<string>();
  const selectionAnchor = useRef<string>();
  const listReference = useRef<HTMLDivElement>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const pendingScrollAnchor = useRef<string>();
  const keyboardFocusRequest = useRef(false);
  const listHadFocus = useRef(false);
  const groups = useMemo(() => (snapshot?.groups ?? []).map((group, index) => ({ group, id: groupId(group, index) })), [snapshot]);
  const rows = useMemo(() => groups.flatMap(({ group, id }) => group.items.filter((item) => item.outOfDate).map((item) => ({
    id: `${id}:${item.absolutePath}`,
    groupId: id,
    searchText: [item.path, item.name, incomingStatus(item), item.itemStatus]
      .join(" ")
      .toLocaleLowerCase(),
    item,
  }))), [groups]);
  const rowPlan = useMemo(() => planIncomingRows(rows, query, collapsed), [rows, query, collapsed]);
  const projectedRows = useMemo(
    () => projectIncomingRows(groups, rowPlan, collapsed),
    [collapsed, groups, rowPlan],
  );
  const selectableIds = useMemo(() => rowPlan.visibleRows.map((row) => row.id), [rowPlan]);
  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const groupSelectionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (!selection.has(row.id)) continue;
      counts.set(row.groupId, (counts.get(row.groupId) ?? 0) + 1);
    }
    return counts;
  }, [rows, selection]);
  const iconNodes = useMemo<TreeNode[]>(() => rows.map((row) => ({
    id: row.id,
    name: row.item.name,
    path: row.item.path,
    kind: row.item.isDirectory ? "directory" : "file",
    status: row.item,
    children: [],
    descendantChangeCount: 1,
  })), [rows]);
  const systemIcons = useSystemFileIcons(api, iconNodes);
  const { scrollTop: effectiveScrollTop, start, end } = planVirtualWindow({
    scrollTop,
    viewportHeight,
    rowCount: projectedRows.length,
    rowHeight: INCOMING_ROW_HEIGHT,
    overscan: INCOMING_OVERSCAN,
  });
  const visibleRows = projectedRows.slice(start, end);

  const applyViewportSnapshot = ({ scrollTop: nextScrollTop, viewportHeight: nextViewportHeight }: VirtualViewportSnapshot) => {
    setScrollTop((current) => current === nextScrollTop ? current : nextScrollTop);
    setViewportHeight((current) => current === nextViewportHeight ? current : nextViewportHeight);
  };

  const captureScrollAnchor = () => {
    const anchor = projectedRows[Math.floor(effectiveScrollTop / INCOMING_ROW_HEIGHT)];
    pendingScrollAnchor.current = anchor?.id;
  };

  useEffect(() => {
    const element = listReference.current;
    if (!element) return;
    return observeVirtualViewport(element, applyViewportSnapshot);
  }, [projectedRows.length]);

  useEffect(() => {
    const currentRows = new Set(rows.map((row) => row.id));
    setSelection((current) => {
      const next = new Set([...current].filter((id) => currentRows.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [rows]);

  useEffect(() => {
    if (!projectedRows.length) {
      setFocusedRowId(undefined);
      return;
    }
    if (!focusedRowId || !projectedRows.some((row) => row.id === focusedRowId)) {
      setFocusedRowId(projectedRows[0]!.id);
    }
  }, [focusedRowId, projectedRows]);

  useEffect(() => {
    const anchorId = pendingScrollAnchor.current;
    pendingScrollAnchor.current = undefined;
    if (!anchorId) return;
    const index = projectedRows.findIndex((row) => row.id === anchorId);
    const element = listReference.current;
    if (index < 0 || !element) return;
    const nextScrollTop = scrollTopForVirtualIndex(index, projectedRows.length, INCOMING_ROW_HEIGHT, element.clientHeight);
    element.scrollTop = nextScrollTop;
    applyViewportSnapshot(readVirtualViewport(element));
  }, [projectedRows]);

  useEffect(() => {
    if (!focusedRowId) return;
    const requested = keyboardFocusRequest.current;
    keyboardFocusRequest.current = false;
    queueMicrotask(() => {
      const list = listReference.current;
      const target = rowElements.current.get(focusedRowId);
      if (!list || !target) return;
      const active = document.activeElement;
      const focusTargetGone = !active || !active.isConnected || active === document.body || active === document.documentElement;
      if (!focusTargetGone) listHadFocus.current = list.contains(active);
      if (!requested && !(focusTargetGone && listHadFocus.current)) return;
      target.focus();
    });
  }, [focusedRowId, start, end]);

  const updateSelected = () => {
    const paths = [...selection]
      .map((id) => rowById.get(id)?.item.path)
      .filter((itemPath): itemPath is string => Boolean(itemPath));
    onUpdate([...new Set(paths)]);
  };

  const focusProjectedIndex = (index: number) => {
    const target = projectedRows[index];
    const element = listReference.current;
    if (!target || !element) return;
    const nextScrollTop = scrollTopForVirtualIndex(index, projectedRows.length, INCOMING_ROW_HEIGHT, element.clientHeight);
    if (element.scrollTop !== nextScrollTop) element.scrollTop = nextScrollTop;
    applyViewportSnapshot(readVirtualViewport(element));
    keyboardFocusRequest.current = true;
    setFocusedRowId(target.id);
  };

  const toggleGroup = (id: string) => {
    captureScrollAnchor();
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectIncomingRow = (row: IncomingRow, event: MouseEvent) => {
    const anchorVisible = Boolean(selectionAnchor.current && selectableIds.includes(selectionAnchor.current));
    setSelection(selectVisibleIds(selectableIds, selection, row.id, selectionAnchor.current, {
      additive: event.ctrlKey || event.metaKey,
      range: event.shiftKey,
    }));
    if (!event.shiftKey || !anchorVisible) selectionAnchor.current = row.id;
  };

  return (
    <div class="incoming-layout">
      <section class="tree-panel incoming-panel" aria-busy={checking}>
        <header class="panel-header">
          <div class="panel-header__title">
            <span>{t("incoming.title")}</span>
            {snapshot ? <span class="count-badge">{rows.length}</span> : null}
            {snapshot ? <small>{new Date(snapshot.generatedAt).toLocaleString()}</small> : null}
          </div>
          <div class="panel-header__actions">
            <ToolbarSearch value={query} onChange={(value) => {
              captureScrollAnchor();
              setQuery(value);
            }} placeholder={t("incoming.filter")} inputTestId="incoming-filter" />
          </div>
        </header>
        <div class="panel-commandbar incoming-commandbar">
          <Button data-testid="incoming-update-selected" compact icon="cloud-download" disabled={readOnly || selection.size === 0} onClick={updateSelected}>
            {selection.size ? t("incoming.updateSelectedCount", { count: selection.size }) : t("incoming.updateSelected")}
          </Button>
          <Button compact icon="cloud-download" disabled={readOnly || !snapshot} onClick={() => onUpdate([])}>{t("incoming.updateScope")}</Button>
          <span class="commandbar-spacer" />
          <label class="incoming-externals-toggle">
            <input type="checkbox" checked={includeExternals} disabled={checking} onChange={(event) => onIncludeExternalsChange(event.currentTarget.checked)} />
            <span>{t("incoming.checkExternals")}</span>
          </label>
          {checking ? (
            <IconButton icon={CANCEL_ACTION_ICON} label={t("incoming.cancelCheck")} className="incoming-check-control incoming-check-control--running" onClick={onCancelCheck} />
          ) : (
            <Button compact icon="repository-check" onClick={onCheck}>{t("incoming.checkRepository")}</Button>
          )}
        </div>
        <div class="incoming-check-summary" role="status" aria-live="polite" data-testid="incoming-check-summary">
          {!feedback.confirmed ? <span>{t(feedback.key, { count: incompleteCount })}</span> : null}
          <small>{t(snapshot && snapshot.includeExternals !== includeExternals ? "incoming.coverageNeedsRecheck" : snapshot?.includeExternals ? "incoming.coverageExternals" : "incoming.coverageScope")}</small>
          {feedback.retry ? <Button compact icon="refresh" onClick={onCheck}>{t("conflict.action.tryAgain")}</Button> : null}
        </div>
        {checkState.issues?.length ? <details class="task-details"><summary>{t("feedback.detailsCount", { count: checkState.issues.length })}</summary><ul>{checkState.issues.map((issue) => <li key={`${issue.ownerPath}:${issue.message}`}><span>{issue.ownerPath}</span><p>{issue.message}</p></li>)}</ul></details> : null}
        {!snapshot ? (
          <div class="empty-state incoming-empty incoming-empty--unchecked" data-testid="incoming-unchecked-empty">
            <Icon name="cloud-download" />
          </div>
        ) : rows.length === 0 ? (
          feedback.confirmed ? <div class="empty-state incoming-empty" data-testid="incoming-up-to-date-empty"><Icon name="cloud-download" /><strong>{t("incoming.upToDate")}</strong></div> : <div class="empty-state incoming-empty" data-testid="incoming-unconfirmed-empty"><Icon name="cloud-download" /></div>
        ) : rowPlan.rowsByGroup.size === 0 ? (
          <div class="empty-state incoming-empty incoming-empty--unchecked" data-testid="incoming-filter-empty">
            <Icon name="search" />
            <strong>{t("incoming.noMatchingChanges")}</strong>
          </div>
        ) : (
          <div
            class="incoming-virtual-list"
            data-testid="incoming-changes-grid"
            ref={listReference}
            role="grid"
            aria-label={t("incoming.grid")}
            aria-rowcount={projectedRows.length}
            onScroll={(event) => applyViewportSnapshot(readVirtualViewport(event.currentTarget))}
            onKeyDown={(event) => {
              if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) return;
              const currentIndex = Math.max(projectedRows.findIndex((row) => row.id === focusedRowId), 0);
              const pageSize = Math.max(Math.floor(viewportHeight / INCOMING_ROW_HEIGHT), 1);
              const requestedIndex = event.key === "ArrowDown" ? currentIndex + 1
                : event.key === "ArrowUp" ? currentIndex - 1
                  : event.key === "Home" ? 0
                    : event.key === "End" ? projectedRows.length - 1
                      : event.key === "PageDown" ? currentIndex + pageSize
                        : event.key === "PageUp" ? currentIndex - pageSize
                          : undefined;
              if (requestedIndex === undefined) return;
              event.preventDefault();
              focusProjectedIndex(Math.min(Math.max(requestedIndex, 0), projectedRows.length - 1));
            }}
          >
            <div class="incoming-virtual-list__spacer" style={{ height: `${projectedRows.length * INCOMING_ROW_HEIGHT}px` }}>
              {visibleRows.map((projected, visibleIndex) => {
                const index = start + visibleIndex;
                const focused = projected.id === focusedRowId;
                const style = { top: `${index * INCOMING_ROW_HEIGHT}px` };
                if (projected.kind === "group") {
                  const group = projected.group as RepositoryStatusGroup;
                  const groupRows = projected.rows as readonly IncomingRow[];
                  const groupVisibleIds = groupRows.map((row) => row.id);
                  const groupSelectedCount = groupSelectionCounts.get(projected.groupId) ?? 0;
                  const groupSelectedLabel = groupSelectedCount > 0 ? t("incoming.groupSelectedCount", { count: groupSelectedCount }) : undefined;
                  const isCollapsed = projected.collapsed;
                  return (
                    <div
                      key={projected.id}
                      ref={(element) => { if (element) rowElements.current.set(projected.id, element); else rowElements.current.delete(projected.id); }}
                      class={`incoming-group__header incoming-virtual-row${focused ? " incoming-virtual-row--focused" : ""}`}
                      style={style}
                      role="row"
                      aria-rowindex={index + 1}
                      aria-label={group.kind === "external" ? t("incoming.externalGroup", { path: group.path }) : t("incoming.workingCopyGroup", { path: group.path })}
                      tabIndex={focused ? 0 : -1}
                      onFocus={() => { listHadFocus.current = true; setFocusedRowId(projected.id); }}
                    >
                      <button data-testid={group.kind === "working-copy" ? "incoming-working-copy-toggle" : undefined} class="incoming-group__toggle" aria-label={isCollapsed ? t("incoming.expand", { path: groupDisplayName(group, t) }) : t("incoming.collapse", { path: groupDisplayName(group, t) })} aria-expanded={!isCollapsed} onClick={() => toggleGroup(projected.groupId)}><Icon name={isCollapsed ? "chevron-right" : "chevron-down"} /></button>
                      <TriStateCheckbox state={selectionStateForPaths(groupVisibleIds, selection)} label={t("incoming.selectGroup", { path: groupDisplayName(group, t) })} testId={group.kind === "working-copy" ? "incoming-working-copy-select" : undefined} onChange={(checked) => setSelection(toggleSelectionPaths(groupVisibleIds, selection, checked))} />
                      <Icon name={group.kind === "external" ? "extensions" : "working-copy"} />
                      <span><strong>{group.kind === "external" ? t("incoming.externalGroup", { path: group.path }) : t("incoming.workingCopy")}</strong><small title={group.target.repositoryUrl}>{group.target.repositoryUrl}</small></span>
                      <span class="incoming-group__revision">r{group.target.revision} → r{group.againstRevision ?? "?"} {groupSelectedLabel ? <span class="count-badge" aria-label={groupSelectedLabel} title={groupSelectedLabel}>{groupSelectedLabel}</span> : null}</span>
                    </div>
                  );
                }
                const row = projected.row;
                const group = projected.group as RepositoryStatusGroup;
                const selected = selection.has(row.id);
                const visual = fileVisual(row.item.name, row.item.isDirectory, false);
                const systemIcon = systemIcons[systemFileIconKey(row.item.name, row.item.isDirectory, false)];
                return (
                  <div
                    key={row.id}
                    ref={(element) => { if (element) rowElements.current.set(row.id, element); else rowElements.current.delete(row.id); }}
                    class={`incoming-row incoming-virtual-row${selected ? " incoming-row--selected" : ""}${focused ? " incoming-virtual-row--focused" : ""}`}
                    style={style}
                    role="row"
                    aria-rowindex={index + 1}
                    aria-label={group.kind === "external" ? t("incoming.rowExternal", { group: group.path, path: row.item.path }) : t("incoming.rowWorkingCopy", { path: row.item.path })}
                    aria-selected={selected}
                    tabIndex={focused ? 0 : -1}
                    onFocus={() => { listHadFocus.current = true; setFocusedRowId(row.id); }}
                    onClick={(event) => selectIncomingRow(row, event)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (!selection.has(row.id)) setSelection(new Set([row.id]));
                      setContextMenu({ x: event.clientX, y: event.clientY, path: row.item.absolutePath });
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                      event.preventDefault();
                      event.stopPropagation();
                      const box = event.currentTarget.getBoundingClientRect();
                      setContextMenu({ x: box.left, y: box.bottom, path: row.item.absolutePath });
                    }}
                  >
                    <input class="tree-checkbox" type="checkbox" checked={selected} aria-label={t("incoming.selectRow", { path: row.item.path })} onClick={(event) => event.stopPropagation()} onChange={(event) => {
                      setSelection(toggleSelectionPaths([row.id], selection, event.currentTarget.checked));
                      selectionAnchor.current = row.id;
                    }} />
                    <span class={`tree-row__icon file-icon file-icon--${visual.tone}`} title={t(visual.labelKey)}>{systemIcon ? <img class="file-icon__system" src={systemIcon} alt="" aria-hidden="true" /> : <Icon name={visual.icon} />}</span>
                    <span class="incoming-row__path" title={row.item.path}>{row.item.path}</span>
                    {hasLocalCollision(row.item) ? <span class="incoming-row__collision" title={t("incoming.localCollision")}><Icon name="warning" />{t("incoming.local")}</span> : null}
                    <span class={`incoming-row__status incoming-row__status--${row.item.repositoryItemStatus}`}>{!row.item.outOfDate ? t("incoming.statusLocalOnly") : row.item.repositoryItemStatus !== "none" && row.item.repositoryItemStatus !== "normal" ? repositoryStatusLabel(row.item.repositoryItemStatus, t) : t("incoming.statusProperties", { status: repositoryStatusLabel(row.item.repositoryPropertyStatus, t) })}</span>
                    <span class="incoming-row__revision">{row.item.revision === undefined ? "—" : `r${row.item.revision}`} → {(row.item.repositoryRevision ?? group.againstRevision) === undefined ? "—" : `r${row.item.repositoryRevision ?? group.againstRevision}`}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
      {contextMenu ? <ContextMenu x={contextMenu.x} y={contextMenu.y} label={t("explorer.reveal")} onClose={() => setContextMenu(undefined)} items={[
        { id: "reveal-local-path", label: t("explorer.reveal"), icon: "folder-opened", onSelect: () => void revealLocalPath(api, contextMenu.path, onNotice ?? (() => undefined)) },
      ]} /> : null}
    </div>
  );
}
