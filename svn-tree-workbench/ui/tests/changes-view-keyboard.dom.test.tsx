import { fireEvent, screen, waitFor, within } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import { ChangesView } from "../src/components/ChangesView";
import type { StatusItem, StatusSnapshot, TreeNode } from "../src/types";
import { renderWorkbench } from "./render-workbench";

function status(path: string, itemStatus = "modified", isVersioned = true): StatusItem {
  return {
    path,
    absolutePath: `D:\\fixture\\${path}`,
    name: path.split("/").at(-1) ?? path,
    itemStatus,
    propertyStatus: "none",
    isVersioned,
    isDirectory: false,
    treeConflicted: false,
  };
}

function fileNode(item: StatusItem): TreeNode {
  return {
    id: item.path,
    name: item.name,
    path: item.path,
    kind: "file",
    status: item,
    children: [],
    descendantChangeCount: 1,
  };
}

const fileA = status("Group/a.txt");
const fileB = status("Group/b.txt");
const fileC = status("Group/c.txt");
const topFile = status("top.txt");
const groupNode: TreeNode = {
  id: "Group",
  name: "Group",
  path: "Group",
  kind: "directory",
  children: [fileNode(fileA), fileNode(fileB), fileNode(fileC)],
  descendantChangeCount: 3,
};

const snapshot: StatusSnapshot = {
  info: {
    scopePath: "D:\\fixture",
    workingCopyRoot: "D:\\fixture",
    repositoryRoot: "https://example.test/svn/repo",
    repositoryUrl: "https://example.test/svn/repo/trunk",
    repositoryUuid: "11111111-1111-4111-8111-111111111111",
    revision: 1,
  },
  generatedAt: "2026-09-01T00:00:00.000Z",
  hash: "status-hash-1",
  items: [fileA, fileB, fileC, topFile],
  tree: [groupNode, fileNode(topFile)],
};

function renderChangesView(customSnapshot: StatusSnapshot = snapshot) {
  const onOperation = vi.fn();
  const onDiffVisibleChange = vi.fn();
  const api = {
    fileIcons: vi.fn().mockResolvedValue({ icons: {} }),
    commitList: vi.fn().mockResolvedValue({ revision: 0, paths: [], message: "" }),
    commitMessageBuffers: vi.fn().mockResolvedValue([]),
    saveCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
    removeCommitMessageBuffer: vi.fn().mockResolvedValue({ conflict: false }),
    changeCommitList: vi.fn().mockResolvedValue({ revision: 0, paths: [], message: "", added: [], removed: [], skipped: [] }),
  } as unknown as ApiClient;
  const view = (nextSnapshot: StatusSnapshot) => (
    <ChangesView
      api={api}
      snapshot={nextSnapshot}
      refreshing={false}
      readOnly={false}
      changeFilters={new Set(["modified", "added", "deleted", "unversioned", "conflicted", "locked", "blocked"])}
      changeKindFilters={new Set(["files", "directories"])}
      diffVisible={false}
      onDiffVisibleChange={onDiffVisibleChange}
      onRefresh={vi.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      onNotice={vi.fn()}
      onOperation={onOperation}
      onAcquireWriteIntent={(key, existing) => existing ?? Object.freeze({ key })}
      onReleaseWriteIntent={vi.fn()}
      onJobStarted={vi.fn()}
      onAuthRequired={vi.fn()}
      storageScopeId="keyboard-fixture-scope"
      commitCompletionKey={0}
    />
  );
  const rendered = renderWorkbench(() => view(customSnapshot), { api, session: {} });
  const workingPanel = screen.getByText("工作副本变更").closest("section");
  if (!workingPanel) throw new Error("ChangesView working panel was not rendered.");
  const rerenderWith = (nextSnapshot: StatusSnapshot) => rendered.rerender(<>{view(nextSnapshot)}</>);
  return { onOperation, onDiffVisibleChange, workingPanel, rerenderWith };
}

function rowNameButton(panel: HTMLElement, name: string): HTMLButtonElement {
  const button = within(panel).getByRole("button", { name }) as HTMLButtonElement;
  if (!button.classList.contains("tree-row__name")) {
    throw new Error(`${name} did not resolve to the row name button.`);
  }
  return button;
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("ChangesView keyboard row interaction", () => {
  it("moves row focus with arrow keys in tree mode", () => {
    const { workingPanel } = renderChangesView();
    const first = rowNameButton(workingPanel, "a.txt");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "b.txt"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "c.txt"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "b.txt"));
  });

  it("moves row focus with arrow keys in flat mode", async () => {
    const user = userEvent.setup();
    const { workingPanel } = renderChangesView();
    await user.click(within(screen.getByTestId("changes-rest-area")).getByRole("button", { name: "平铺视图" }));
    const first = rowNameButton(workingPanel, "Group/a.txt");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "Group/b.txt"));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "Group/a.txt"));
  });

  it("toggles the focused row checkbox with Space in both modes", async () => {
    const user = userEvent.setup();
    const { workingPanel } = renderChangesView();
    const checkbox = () => within(workingPanel).getByRole("checkbox", { name: "选择 a.txt" }) as HTMLInputElement;

    const nameButton = rowNameButton(workingPanel, "a.txt");
    nameButton.focus();
    fireEvent.keyDown(nameButton, { key: " " });
    expect(checkbox().checked).toBe(true);
    fireEvent.keyDown(nameButton, { key: " " });
    expect(checkbox().checked).toBe(false);

    await user.click(within(screen.getByTestId("changes-rest-area")).getByRole("button", { name: "平铺视图" }));
    const flatName = rowNameButton(workingPanel, "Group/a.txt");
    flatName.focus();
    fireEvent.keyDown(flatName, { key: " " });
    expect((within(workingPanel).getByRole("checkbox", { name: "选择 Group/a.txt" }) as HTMLInputElement).checked).toBe(true);
  });

  it("ignores row key actions during IME composition", () => {
    const { workingPanel } = renderChangesView();
    const nameButton = rowNameButton(workingPanel, "a.txt");
    nameButton.focus();
    fireEvent.keyDown(nameButton, { key: " ", isComposing: true });
    expect((within(workingPanel).getByRole("checkbox", { name: "选择 a.txt" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.keyDown(nameButton, { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).toBe(nameButton);
  });

  it("keeps focus on the same file row across a snapshot refresh", () => {
    const { workingPanel, rerenderWith } = renderChangesView();
    const focused = rowNameButton(workingPanel, "b.txt");
    focused.focus();
    expect(document.activeElement).toBe(focused);

    rerenderWith({ ...snapshot, hash: "status-hash-2", generatedAt: "2026-09-01T00:01:00.000Z" });
    expect(document.activeElement).toBe(rowNameButton(workingPanel, "b.txt"));
    expect((document.activeElement as HTMLElement).textContent).toBe("b.txt");
  });

  it("updates the diff target from row selection without toggling diff visibility", async () => {
    const user = userEvent.setup();
    const { workingPanel, onDiffVisibleChange } = renderChangesView();
    await user.click(rowNameButton(workingPanel, "a.txt"));
    await user.click(rowNameButton(workingPanel, "b.txt"));
    expect(onDiffVisibleChange).not.toHaveBeenCalled();
  });
});

describe("ChangesView row context menu target snapshot", () => {
  it("freezes an unchecked row as the action target when the menu opens", async () => {
    const user = userEvent.setup();
    const { workingPanel, onOperation } = renderChangesView();

    fireEvent.contextMenu(rowNameButton(workingPanel, "b.txt"));
    const menu = await screen.findByRole("menu");

    // Changing the row selection after the menu opened must not retarget it.
    await user.click(rowNameButton(workingPanel, "c.txt"));
    await user.click(within(menu).getByRole("menuitem", { name: /还原/ }));

    expect(onOperation).toHaveBeenCalledWith("revert", ["Group/b.txt"]);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("freezes the whole existing selection when right-clicking a selected row", async () => {
    const user = userEvent.setup();
    const { workingPanel, onOperation } = renderChangesView();

    // Row selection (not the commit checkboxes) is the context-menu target set.
    await user.click(rowNameButton(workingPanel, "a.txt"));
    await user.keyboard("{Control>}");
    await user.click(rowNameButton(workingPanel, "b.txt"));
    await user.keyboard("{/Control}");
    fireEvent.contextMenu(rowNameButton(workingPanel, "b.txt"));
    const menu = await screen.findByRole("menu");

    await user.click(rowNameButton(workingPanel, "c.txt"));
    await user.click(within(menu).getByRole("menuitem", { name: /还原/ }));

    expect(onOperation).toHaveBeenCalledWith("revert", ["Group/a.txt", "Group/b.txt"]);
  });
});
