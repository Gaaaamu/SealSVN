import type { TreeNode } from "../types.js";
import { compareNaturalCaseInsensitiveText, compareText } from "./text-sort.js";

export interface TreeRow {
  node: TreeNode;
  depth: number;
  label: string;
  checkboxPaths: string[];
}

export type SelectionState = "checked" | "mixed" | "unchecked";
export type TreeViewMode = "tree" | "flat";

export interface RowSelectionModifiers {
  additive: boolean;
  range: boolean;
}

function withFilteredStatus(node: TreeNode, status: TreeNode["status"], children: TreeNode[], descendantChangeCount: number): TreeNode {
  const filtered: TreeNode = { ...node, children, descendantChangeCount };
  if (status) filtered.status = status;
  else delete filtered.status;
  return filtered;
}

export function changedPaths(node: TreeNode): string[] {
  const own = node.status ? [node.status.path] : [];
  return own.concat(node.children.flatMap(changedPaths));
}

export function allChangedPaths(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap(changedPaths);
}

export function selectionStateForPaths(paths: readonly string[], selection: ReadonlySet<string>): SelectionState {
  const count = paths.reduce((total, itemPath) => total + Number(selection.has(itemPath)), 0);
  if (count === 0) return "unchecked";
  if (count === paths.length) return "checked";
  return "mixed";
}

export function toggleSelectionPaths(paths: readonly string[], selection: ReadonlySet<string>, checked: boolean): Set<string> {
  const next = new Set(selection);
  for (const itemPath of paths) {
    if (checked) next.add(itemPath);
    else next.delete(itemPath);
  }
  return next;
}

export function filterTree(nodes: readonly TreeNode[], queryInput: string): TreeNode[] {
  const query = queryInput.trim().toLocaleLowerCase();
  if (!query) return [...nodes];
  const visit = (node: TreeNode): TreeNode | undefined => {
    const children = node.children.map(visit).filter((child): child is TreeNode => Boolean(child));
    const statusTerms = node.status
      ? [
          node.status.itemStatus,
          node.status.propertyStatus === "normal" ? "" : `property properties ${node.status.propertyStatus}`,
          node.status.treeConflicted ? "tree conflict tree-conflicted conflicted" : "",
          node.status.lock ? `lock locked ${node.status.lock.owner}` : "",
        ]
      : [];
    const matches = [node.name, node.path, ...statusTerms]
      .join(" ")
      .toLocaleLowerCase()
      .includes(query);
    if (!matches && children.length === 0) return undefined;
    const status = matches ? node.status : undefined;
    const descendantChangeCount = Number(Boolean(status)) + children.reduce((total, child) => total + child.descendantChangeCount, 0);
    return withFilteredStatus(node, status, children, descendantChangeCount);
  };
  return nodes.map(visit).filter((node): node is TreeNode => Boolean(node));
}

export function selectTreePaths(nodes: readonly TreeNode[], selectedPaths: ReadonlySet<string>): TreeNode[] {
  const visit = (node: TreeNode): TreeNode | undefined => {
    const children = node.children.map(visit).filter((child): child is TreeNode => Boolean(child));
    const status = node.status && selectedPaths.has(node.status.path) ? node.status : undefined;
    if (!status && children.length === 0) return undefined;
    const descendantChangeCount = Number(Boolean(status)) + children.reduce((total, child) => total + child.descendantChangeCount, 0);
    return withFilteredStatus(node, status, children, descendantChangeCount);
  };
  return nodes.map(visit).filter((node): node is TreeNode => Boolean(node));
}

export function flattenTree(nodes: readonly TreeNode[], expanded: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  const visit = (node: TreeNode, depth: number) => {
    rows.push({ node, depth, label: node.name, checkboxPaths: changedPaths(node) });
    if (node.kind === "directory" && expanded.has(node.id)) {
      for (const child of node.children) visit(child, depth + 1);
    }
  };
  for (const node of nodes) visit(node, 0);
  return rows;
}

export function flattenFlatTree(nodes: readonly TreeNode[]): TreeRow[] {
  const rows: TreeRow[] = [];
  const visit = (node: TreeNode) => {
    if (node.status) {
      rows.push({
        node,
        depth: 0,
        label: node.status.path,
        checkboxPaths: [node.status.path],
      });
    }
    for (const child of node.children) visit(child);
  };
  for (const node of nodes) visit(node);
  return rows.sort((left, right) => {
    const natural = compareNaturalCaseInsensitiveText(left.label, right.label);
    return natural || compareText(left.label, right.label);
  });
}

export function rowsForView(nodes: readonly TreeNode[], expanded: ReadonlySet<string>, viewMode: TreeViewMode): TreeRow[] {
  return viewMode === "flat" ? flattenFlatTree(nodes) : flattenTree(nodes, expanded);
}

export function selectTreeRow(
  rows: readonly TreeRow[],
  selection: ReadonlySet<string>,
  targetId: string,
  anchorId: string | undefined,
  modifiers: RowSelectionModifiers,
): Set<string> {
  const selectableRows = rows.filter((row) => Boolean(row.node.status));
  const target = selectableRows.find((row) => row.node.id === targetId);
  if (!target?.node.status) return new Set(selection);
  const visiblePaths = new Set(selectableRows.map((row) => row.node.status!.path));
  const selectedIds = new Set(
    selectableRows
      .filter((row) => selection.has(row.node.status!.path))
      .map((row) => row.node.id),
  );
  const nextIds = selectVisibleIds(
    selectableRows.map((row) => row.node.id),
    selectedIds,
    targetId,
    anchorId,
    modifiers,
  );
  const nextPaths = selectableRows
    .filter((row) => nextIds.has(row.node.id))
    .map((row) => row.node.status!.path);
  const hiddenSelection = modifiers.additive
    ? [...selection].filter((itemPath) => !visiblePaths.has(itemPath))
    : [];
  return new Set([...hiddenSelection, ...nextPaths]);
}

export function selectVisibleIds(
  visibleIds: readonly string[],
  selection: ReadonlySet<string>,
  targetId: string,
  anchorId: string | undefined,
  modifiers: RowSelectionModifiers,
): Set<string> {
  const targetIndex = visibleIds.indexOf(targetId);
  if (targetIndex < 0) return new Set(selection);

  if (modifiers.range) {
    const anchorIndex = anchorId ? visibleIds.indexOf(anchorId) : -1;
    if (anchorIndex >= 0) {
      const from = Math.min(anchorIndex, targetIndex);
      const to = Math.max(anchorIndex, targetIndex);
      const rangeIds = visibleIds.slice(from, to + 1);
      return modifiers.additive ? new Set([...selection, ...rangeIds]) : new Set(rangeIds);
    }
    return modifiers.additive ? new Set([...selection, targetId]) : new Set([targetId]);
  }

  if (!modifiers.additive) return new Set([targetId]);
  const next = new Set(selection);
  if (next.has(targetId)) next.delete(targetId);
  else next.add(targetId);
  return next;
}

/**
 * Directories open on first view. Unversioned directories start collapsed,
 * as one node each, however many items they hold; they open level by level.
 */
export function defaultExpandedDirectoryIds(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((node) => {
    if (node.kind !== "directory" || node.status?.itemStatus === "unversioned") return [];
    return [node.id, ...defaultExpandedDirectoryIds(node.children)];
  });
}

export function directoryIds(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((node) =>
    node.kind === "directory" ? [node.id, ...directoryIds(node.children)] : [],
  );
}
