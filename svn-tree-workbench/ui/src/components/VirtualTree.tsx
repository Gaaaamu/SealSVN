import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TreeNode } from "../types";
import type { RepositoryLockHint } from "../lib/repository-locks";
import {
  rowsForView,
  selectTreeRow,
  selectionStateForPaths,
  toggleSelectionPaths,
  type TreeRow,
  type TreeViewMode,
} from "../lib/tree";
import { fileVisual, systemFileIconKey } from "../lib/file-visual";
import {
  observeVirtualViewport,
  readVirtualViewport,
  type VirtualViewportSnapshot,
} from "../lib/virtual-viewport";
import { planVirtualWindow } from "../lib/virtual-window";
import { documentTranslator } from "../i18n";
import { Icon, TriStateCheckbox } from "./primitives";

const ROW_HEIGHT = 26;
const OVERSCAN = 8;

const STATUS_LABEL: Record<string, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  unversioned: "?",
  missing: "!",
  replaced: "R",
  conflicted: "C",
  obstructed: "~",
};

const ROW_STATUS_CLASS: Readonly<Record<string, string>> = {
  deleted: "tree-row--status-deleted",
  missing: "tree-row--status-missing",
};

export function VirtualTree({
  nodes,
  repositoryLocks,
  expanded,
  selection,
  checkedPaths = selection,
  onExpandedChange,
  onSelectionChange,
  onCheckedChange,
  onActivateFile,
  onRowContextMenu,
  activePath,
  emptyMessage,
  selectable = true,
  systemIcons = {},
  viewMode = "tree",
  collapsedPaths,
}: {
  nodes: TreeNode[];
  repositoryLocks?: ReadonlyMap<string, RepositoryLockHint>;
  expanded: ReadonlySet<string>;
  /** Row-selection set (highlight + click/Space anchor semantics). */
  selection: ReadonlySet<string>;
  /** Checkbox set; defaults to `selection` for single-set consumers. */
  checkedPaths?: ReadonlySet<string>;
  onExpandedChange: (next: Set<string>) => void;
  onSelectionChange: (next: Set<string>) => void;
  /** Checkbox toggles; receives the row node so the caller can apply
   *  directory semantics (visible-descendant group vs flat self-only). */
  onCheckedChange?: (node: TreeNode, checked: boolean) => void;
  onActivateFile?: (node: TreeNode) => void;
  onRowContextMenu?: (node: TreeNode, position: { clientX: number; clientY: number }) => void;
  activePath?: string;
  emptyMessage: string;
  selectable?: boolean;
  systemIcons?: Readonly<Record<string, string>>;
  viewMode?: TreeViewMode;
  /** Unversioned directories shown as a single node because they hold too
   *  many items to list; their rows carry a short "not expanded" note. */
  collapsedPaths?: ReadonlySet<string>;
}) {
  const t = documentTranslator();
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(360);
  const treeReference = useRef<HTMLDivElement>(null);
  const selectionAnchor = useRef<string>();
  const pendingFocusRowId = useRef<string>();
  const rows = useMemo(() => rowsForView(nodes, expanded, viewMode), [nodes, expanded, viewMode]);
  const applyViewportSnapshot = ({ scrollTop: nextScrollTop, viewportHeight: nextViewportHeight }: VirtualViewportSnapshot) => {
    setScrollTop((current) => current === nextScrollTop ? current : nextScrollTop);
    setViewportHeight((current) => current === nextViewportHeight ? current : nextViewportHeight);
  };

  useEffect(() => {
    const element = treeReference.current;
    if (!element) return;
    return observeVirtualViewport(element, applyViewportSnapshot);
  }, [rows.length, viewMode]);

  const { scrollTop: effectiveScrollTop, start, end } = planVirtualWindow({
    scrollTop,
    viewportHeight,
    rowCount: rows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
  });
  const visible = rows.slice(start, end);

  // Keyboard focus targets the row name button (or its first focusable
  // control); rows outside the virtual window are scrolled in first and
  // focused once they mount.
  const findRowElement = (rowId: string): HTMLElement | undefined =>
    [...(treeReference.current?.querySelectorAll<HTMLElement>("[data-row-id]") ?? [])]
      .find((candidate) => candidate.getAttribute("data-row-id") === rowId);
  const focusTargetFor = (element: HTMLElement | undefined): HTMLElement | undefined =>
    element?.querySelector<HTMLElement>("button.tree-row__name")
      ?? element?.querySelector<HTMLElement>(".tree-checkbox")
      ?? element?.querySelector<HTMLElement>("button")
      ?? undefined;
  const focusRowByIndex = (rowIndex: number) => {
    const row = rows[rowIndex];
    if (!row) return;
    const focusTarget = focusTargetFor(findRowElement(row.node.id));
    if (focusTarget) {
      pendingFocusRowId.current = undefined;
      focusTarget.focus();
      return;
    }
    pendingFocusRowId.current = row.node.id;
    setScrollTop(rowIndex * ROW_HEIGHT);
  };

  useEffect(() => {
    const rowId = pendingFocusRowId.current;
    if (!rowId) return;
    const focusTarget = focusTargetFor(findRowElement(rowId));
    if (focusTarget) {
      pendingFocusRowId.current = undefined;
      focusTarget.focus();
    }
  });

  const applyCheckedChange = (row: TreeRow, checked: boolean) => {
    if (onCheckedChange) {
      onCheckedChange(row.node, checked);
    } else {
      onSelectionChange(toggleSelectionPaths(row.checkboxPaths, selection, checked));
    }
    if (row.node.status) selectionAnchor.current = row.node.id;
  };

  const onTreeKeyDown = (event: KeyboardEvent) => {
    // IME composition must never trigger selection or navigation writes.
    if (event.isComposing) return;
    const origin = event.target instanceof Element ? event.target : undefined;
    const rowElement = origin?.closest(".tree-row");
    const rowId = rowElement?.getAttribute("data-row-id");
    if (!rowId) return;
    const rowIndex = rows.findIndex((row) => row.node.id === rowId);
    if (rowIndex < 0) return;
    if (onRowContextMenu && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
      event.preventDefault();
      const box = rowElement!.getBoundingClientRect();
      onRowContextMenu(rows[rowIndex]!.node, { clientX: box.left, clientY: box.bottom });
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      focusRowByIndex(rowIndex + (event.key === "ArrowDown" ? 1 : -1));
      return;
    }
    if (event.key === " " && selectable) {
      // Native Space activation stays with the checkbox and chevron; the row
      // body (including the name button) toggles the row's checkbox instead.
      if (origin?.closest(".tree-checkbox, .tree-row__chevron")) return;
      const row = rows[rowIndex]!;
      if (!row.node.status) return;
      event.preventDefault();
      applyCheckedChange(row, selectionStateForPaths(row.checkboxPaths, checkedPaths) !== "checked");
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && selectable) {
      // Select-all is scoped to this area's visible status rows.
      event.preventDefault();
      onSelectionChange(new Set(rows.flatMap((row) => row.node.status ? [row.node.status.path] : [])));
    }
  };

  if (rows.length === 0) {
    return (
      <div
        class={`virtual-tree virtual-tree--${viewMode} virtual-tree--empty empty-state`}
        ref={treeReference}
      >
        {emptyMessage}
      </div>
    );
  }
  return (
    <div
      class={`virtual-tree virtual-tree--${viewMode}`}
      onScroll={(event) => {
        applyViewportSnapshot(readVirtualViewport(event.currentTarget));
      }}
      onKeyDown={onTreeKeyDown}
      ref={treeReference}
    >
      <div class="virtual-tree__spacer" style={{ height: `${rows.length * ROW_HEIGHT}px` }}>
        {visible.map(({ node, depth, label, checkboxPaths }, index) => {
          const top = (start + index) * ROW_HEIGHT;
          const directory = node.kind === "directory";
          const treeDirectory = viewMode === "tree" && directory;
          // Shown as one node: its own count would read as "1 item not expanded".
          const collapsed = Boolean(node.status && collapsedPaths?.has(node.status.path));
          const rowSelected = Boolean(node.status && selection.has(node.status.path));
          const active = Boolean(activePath && node.status && activePath === node.status.path);
          const status = node.status?.itemStatus;
          const repositoryLock = node.status ? repositoryLocks?.get(node.status.path) : undefined;
          const lock = repositoryLock ? repositoryLock.lock : node.status?.lock;
          const lockOwner = lock?.owner || t("tree.unknownOwner");
          const lockDescription = lock ? t(repositoryLock?.stale ? "tree.lockedByStale" : "tree.lockedBy", {
            owner: lockOwner,
            comment: lock.comment ? t("tree.lockComment", { comment: lock.comment }) : "",
          }) : undefined;
          const itemStatusVisible = Boolean(status && status !== "normal" && status !== "none");
          const rowStatusClass = status ? ROW_STATUS_CLASS[status] ?? "" : "";
          const propertyStatus = node.status?.propertyStatus;
          const propertyStatusVisible = Boolean(propertyStatus && propertyStatus !== "normal" && propertyStatus !== "none");
          const treeConflicted = Boolean(node.status?.treeConflicted);
          const conflicted = status === "conflicted" || propertyStatus === "conflicted" || treeConflicted;
          const open = treeDirectory && expanded.has(node.id);
          const visual = fileVisual(node.name, directory, open);
          const systemIcon = systemIcons[systemFileIconKey(node.name, directory, open)];
          const nameInteractive = Boolean(
            node.status && (selectable || (!directory && onActivateFile)),
          );
          return (
            <div
              key={node.id}
              data-row-id={node.id}
              class={`tree-row ${rowStatusClass} ${rowSelected ? "tree-row--selected" : ""} ${active ? "tree-row--active" : ""} ${conflicted ? "tree-row--conflicted" : ""}`}
              style={{ top: `${top}px`, paddingLeft: `${8 + depth * 18}px` }}
              onContextMenu={(event) => {
                if (!onRowContextMenu) return;
                event.preventDefault();
                onRowContextMenu(node, { clientX: event.clientX, clientY: event.clientY });
              }}
              onClick={(event) => {
                const target = event.target instanceof Element ? event.target : undefined;
                if (target?.closest(".tree-row__chevron, .tree-checkbox")) return;
                if (selectable && node.status) {
                  const anchorIsVisible = Boolean(selectionAnchor.current && rows.some((row) => row.node.id === selectionAnchor.current && row.node.status));
                  onSelectionChange(selectTreeRow(rows, selection, node.id, selectionAnchor.current, {
                    additive: event.ctrlKey || event.metaKey,
                    range: event.shiftKey,
                  }));
                  if (!event.shiftKey || !anchorIsVisible) selectionAnchor.current = node.id;
                }
                if (!directory && node.status && onActivateFile) onActivateFile(node);
              }}
              onDblClick={(event) => {
                const target = event.target instanceof Element ? event.target : undefined;
                if (target?.closest(".tree-row__chevron, .tree-checkbox")) return;
                if (treeDirectory) {
                  const next = new Set(expanded);
                  if (next.has(node.id)) next.delete(node.id);
                  else next.add(node.id);
                  onExpandedChange(next);
                }
              }}
            >
              {viewMode === "tree" ? (
                <button
                  class={`tree-row__chevron ${directory ? "" : "tree-row__chevron--hidden"}`}
                  aria-label={expanded.has(node.id) ? t("tree.collapse", { name: node.name }) : t("tree.expand", { name: node.name })}
                  aria-expanded={directory ? expanded.has(node.id) : undefined}
                  onClick={() => {
                    const next = new Set(expanded);
                    if (next.has(node.id)) next.delete(node.id);
                    else next.add(node.id);
                    onExpandedChange(next);
                  }}
                >
                  <Icon name={expanded.has(node.id) ? "chevron-down" : "chevron-right"} />
                </button>
              ) : null}
              {selectable ? (
                <TriStateCheckbox
                  state={selectionStateForPaths(checkboxPaths, checkedPaths)}
                  label={t("tree.select", { name: label })}
                  onChange={(checked) => applyCheckedChange(
                    { node, depth, label, checkboxPaths },
                    checked,
                  )}
                />
              ) : null}
              <span class={`tree-row__icon file-icon file-icon--${visual.tone}`} title={t(visual.labelKey)}>
                {systemIcon ? <img class="file-icon__system" src={systemIcon} alt="" aria-hidden="true" /> : <Icon name={visual.icon} />}
              </span>
              {nameInteractive ? (
                <button
                  class="tree-row__name"
                  title={label}
                >
                  {label}
                </button>
              ) : (
                <span class="tree-row__name" title={label}>
                  {label}
                </span>
              )}
              {collapsed ? (
                <span class="tree-row__note" title={t("tree.notExpandedTitle")}>{t("tree.notExpanded")}</span>
              ) : treeDirectory ? <span class="tree-row__count">{node.descendantChangeCount}</span> : null}
              <span class="tree-row__metadata">
                {lock ? (
                  <span class={`tree-row__lock tree-row__lock--named${repositoryLock?.stale ? " tree-row__lock--stale" : ""}`} role="img" aria-label={lockDescription} title={lockDescription}>
                    <Icon name="lock-small" />
                    <span class="tree-row__lock-owner">{repositoryLock?.stale ? t("tree.lockOwnerStale", { owner: lockOwner }) : lockOwner}</span>
                  </span>
                ) : null}
                {treeConflicted ? <span class="status-marker status-marker--tree-conflicted" title={t("tree.treeConflict")}>T</span> : null}
                {propertyStatusVisible ? (
                  <span class={`status-marker status-marker--property status-marker--property-${propertyStatus}`} title={t("tree.propertyStatus", { status: propertyStatus ?? "" })}>
                    P
                  </span>
                ) : null}
                {itemStatusVisible && status ? (
                  <span class={`status-marker status-marker--${status}`} title={t("tree.contentStatus", { status: status ?? "" })}>
                    {STATUS_LABEL[status] ?? status.slice(0, 1).toUpperCase()}
                  </span>
                ) : null}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
