/**
 * Builds the directory tree the Changes view shows from a flat list of status
 * items. The server and the UI share this one implementation: `/api/status`
 * and Refresh send only the items, and the UI builds the tree from them, so a
 * large working copy does not send every item a second time inside the tree.
 * Tree nodes keep a reference to their item instead of a copy.
 */
export interface StatusTreeItem {
  path: string;
  isDirectory: boolean;
}

export interface StatusTreeNode<Item extends StatusTreeItem> {
  id: string;
  name: string;
  path: string;
  kind: "directory" | "file";
  status?: Item;
  children: StatusTreeNode<Item>[];
  descendantChangeCount: number;
}

const naturalCaseInsensitiveCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function directoryNode<Item extends StatusTreeItem>(name: string, relativePath: string): StatusTreeNode<Item> {
  return {
    id: `directory:${relativePath || "."}`,
    name,
    path: relativePath,
    kind: "directory",
    children: [],
    descendantChangeCount: 0,
  };
}

function sortAndCount<Item extends StatusTreeItem>(node: StatusTreeNode<Item>): number {
  node.children.sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return naturalCaseInsensitiveCollator.compare(left.name, right.name);
  });
  let count = node.status ? 1 : 0;
  for (const child of node.children) count += sortAndCount(child);
  node.descendantChangeCount = count;
  return count;
}

export function buildStatusTree<Item extends StatusTreeItem>(items: readonly Item[]): StatusTreeNode<Item>[] {
  const root = directoryNode<Item>(".", "");
  const directories = new Map<string, StatusTreeNode<Item>>([["", root]]);

  for (const item of items) {
    const segments = item.path.replaceAll("\\", "/").split("/").filter(Boolean);
    let parent = root;
    let currentPath = "";
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!;
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;
      const isLeaf = index === segments.length - 1;
      if (isLeaf && !item.isDirectory) {
        parent.children.push({
          id: `file:${currentPath}`,
          name: segment,
          path: currentPath,
          kind: "file",
          status: item,
          children: [],
          descendantChangeCount: 1,
        });
        continue;
      }
      let directory = directories.get(currentPath);
      if (!directory) {
        directory = directoryNode<Item>(segment, currentPath);
        directories.set(currentPath, directory);
        parent.children.push(directory);
      }
      if (isLeaf) directory.status = item;
      parent = directory;
    }
  }
  sortAndCount(root);
  return root.children;
}
