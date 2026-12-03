import path from "node:path";
import { buildStatusTree } from "../../shared/status-tree.js";
import type { StatusItem, TreeNode } from "./types.js";

export function buildDirectoryTree(items: readonly StatusItem[]): TreeNode[] {
  return buildStatusTree(items);
}

export function buildChangedPathsTree(paths: readonly { path: string; action: string; kind: string }[]): TreeNode[] {
  const statusItems: StatusItem[] = paths.map((changed) => {
    const normalized = changed.path.replace(/^\/+/, "").replaceAll("\\", "/");
    return {
      path: normalized,
      absolutePath: normalized,
      name: path.posix.basename(normalized),
      itemStatus: changed.action,
      propertyStatus: "none",
      isVersioned: true,
      isDirectory: changed.kind === "dir",
      treeConflicted: false,
    };
  });
  return buildDirectoryTree(statusItems);
}
