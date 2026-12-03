import { fireEvent, screen, waitFor } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import { IncomingChangesView } from "../src/components/IncomingChangesView";
import type { RepositoryStatusGroup, RepositoryStatusSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

function group(kind: RepositoryStatusGroup["kind"], start: number, count: number): RepositoryStatusGroup {
  const scopePath = kind === "external" ? "C:\\fixture\\external" : "C:\\fixture";
  return {
    kind,
    scopePath,
    path: kind === "external" ? "external" : "",
    target: {
      scopePath,
      workingCopyRoot: scopePath,
      repositoryRoot: "file:///C:/repository",
      repositoryUrl: "file:///C:/repository/trunk",
      repositoryUuid: kind === "external" ? "external-uuid" : "fixture-uuid",
      revision: 1,
    },
    againstRevision: 2,
    items: Array.from({ length: count }, (_, offset) => {
      const number = String(start + offset).padStart(5, "0");
      const path = `${kind === "external" ? "external/" : ""}file-${number}.txt`;
      return {
        path,
        absolutePath: `${scopePath}\\${path.replaceAll("/", "\\")}`,
        name: `file-${number}.txt`,
        itemStatus: "normal",
        propertyStatus: "none",
        revision: 1,
        isVersioned: true,
        isDirectory: false,
        treeConflicted: false,
        repositoryItemStatus: "modified",
        repositoryPropertyStatus: "none",
        repositoryRevision: 2,
        outOfDate: true,
      };
    }),
  };
}

const snapshot: RepositoryStatusSnapshot = {
  info: {
    scopePath: "C:\\fixture",
    workingCopyRoot: "C:\\fixture",
    repositoryRoot: "file:///C:/repository",
    repositoryUrl: "file:///C:/repository/trunk",
    repositoryUuid: "fixture-uuid",
    revision: 1,
  },
  generatedAt: "2026-07-28T00:00:00.000Z",
  includeExternals: true,
  hasRemoteChanges: true,
  groups: [group("working-copy", 0, 5_000), group("external", 5_000, 5_000)],
};

describe("IncomingChangesView virtualized runtime", () => {
  it("reveals an external item's exact local path in read-only mode and reports a missing parent fallback", async () => {
    const external = group("external", 0, 1);
    const revealPath = vi.fn().mockResolvedValue({ path: external.scopePath, usedParent: true, select: false });
    const onNotice = vi.fn();
    const api = { fileIcons: vi.fn().mockResolvedValue({ icons: {} }), revealPath } as unknown as ApiClient;
    renderWorkbench(() => <IncomingChangesView api={api} snapshot={{ ...snapshot, groups: [external] }} checking={false} readOnly includeExternals onIncludeExternalsChange={vi.fn()} onCheck={vi.fn()} onCancelCheck={vi.fn()} onUpdate={vi.fn()} onNotice={onNotice} />, { api, session: {} });
    fireEvent.contextMenu(screen.getByText(external.items[0]!.path), { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole("menuitem", { name: "在文件资源管理器中定位" }));
    await waitFor(() => expect(revealPath).toHaveBeenCalledWith(external.items[0]!.absolutePath));
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(`本地条目不存在，已打开父目录：${external.scopePath}`));
  });

  it("keeps a 10,000-item result bounded, keyboard reachable, and its selection across collapse", async () => {
    const user = userEvent.setup();
    const onUpdate = vi.fn();
    const api = { fileIcons: vi.fn().mockResolvedValue({ icons: {} }) } as unknown as ApiClient;
    renderWorkbench(() => <IncomingChangesView
      api={api}
      snapshot={snapshot}
      checking={false}
      readOnly={false}
      includeExternals
      onIncludeExternalsChange={vi.fn()}
      onCheck={vi.fn()}
      onCancelCheck={vi.fn()}
      onUpdate={onUpdate}
    />, { api, session: {} });

    const grid = screen.getByTestId("incoming-changes-grid");
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 420 });
    fireEvent.scroll(grid, { target: { scrollTop: 0 } });
    const updateSelectedLabel = () => screen.getByTestId("incoming-update-selected").textContent;
    const workingCopyToggle = () => screen.getByTestId("incoming-working-copy-toggle");
    const workingCopyHeader = () => workingCopyToggle().closest(".incoming-group__header")!;
    const groupSelectedBadge = () => workingCopyHeader().querySelector<HTMLElement>(".count-badge");
    const rowCheckboxes = () => Array.from(grid.querySelectorAll<HTMLInputElement>(".incoming-row input.tree-checkbox"));
    const toggleGroup = async () => {
      const expanded = workingCopyToggle().getAttribute("aria-expanded");
      await user.click(workingCopyToggle());
      await waitFor(() => expect(workingCopyToggle().getAttribute("aria-expanded")).not.toBe(expanded));
    };
    expect(grid.getAttribute("aria-rowcount")).toBe("10002");
    expect(screen.getAllByRole("row").length).toBeLessThanOrEqual(300);
    expect(groupSelectedBadge()).toBeNull();

    await user.click(workingCopyHeader());
    await user.keyboard("{End}");
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-rowindex")).toBe("10002"));
    expect(document.activeElement?.getAttribute("aria-label")).toContain("external/file-09999.txt");

    grid.scrollTop = 0;
    fireEvent.scroll(grid);

    await user.click(rowCheckboxes()[0]!);
    await user.click(rowCheckboxes()[1]!);
    await waitFor(() => expect(updateSelectedLabel()).toMatch(/2/u));
    expect(groupSelectedBadge()!.textContent).toMatch(/2/u);
    expect(groupSelectedBadge()!.getAttribute("aria-label")).toMatch(/2/u);

    await toggleGroup();
    expect(workingCopyToggle().getAttribute("aria-expanded")).toBe("false");
    expect(updateSelectedLabel()).toMatch(/2/u);
    expect(groupSelectedBadge()!.textContent).toMatch(/2/u);

    await toggleGroup();
    expect(workingCopyToggle().getAttribute("aria-expanded")).toBe("true");
    expect(updateSelectedLabel()).toMatch(/2/u);
    expect(rowCheckboxes().slice(0, 2).every((checkbox) => checkbox.checked)).toBe(true);

    await user.click(screen.getByTestId("incoming-working-copy-select"));
    await waitFor(() => expect(updateSelectedLabel()).toMatch(/5000/u));
    expect(groupSelectedBadge()!.textContent).toMatch(/5000/u);

    await toggleGroup();
    expect(workingCopyToggle().getAttribute("aria-expanded")).toBe("false");
    expect(updateSelectedLabel()).toMatch(/5000/u);
    expect(groupSelectedBadge()!.textContent).toMatch(/5000/u);
    expect(grid.getAttribute("aria-rowcount")).toBe("5002");

    const filter = grid.parentElement!.querySelector<HTMLInputElement>(".toolbar-search input")!;
    await user.type(filter, "file-00001");
    expect(updateSelectedLabel()).toMatch(/5000/u);
    expect(groupSelectedBadge()!.textContent).toMatch(/5000/u);

    await user.type(filter, "-not-present-in-fixture");
    await waitFor(() => expect(screen.getByTestId("incoming-filter-empty")).toBeTruthy());
    await user.clear(filter);
    await waitFor(() => expect(screen.getByTestId("incoming-changes-grid").getAttribute("aria-rowcount")).toBe("5002"));
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it("keeps the search box focused when the filter removes the focused row and still moves focus for keyboard navigation", async () => {
    const user = userEvent.setup();
    const api = { fileIcons: vi.fn().mockResolvedValue({ icons: {} }) } as unknown as ApiClient;
    renderWorkbench(() => <IncomingChangesView
      api={api}
      snapshot={snapshot}
      checking={false}
      readOnly={false}
      includeExternals
      onIncludeExternalsChange={vi.fn()}
      onCheck={vi.fn()}
      onCancelCheck={vi.fn()}
      onUpdate={vi.fn()}
    />, { api, session: {} });

    const grid = screen.getByTestId("incoming-changes-grid");
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 420 });
    fireEvent.scroll(grid, { target: { scrollTop: 0 } });

    await user.click(screen.getByTestId("incoming-working-copy-toggle").closest(".incoming-group__header")!);
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toContain("file-00000.txt"));

    const filter = screen.getByTestId("incoming-filter") as HTMLInputElement;
    await user.click(filter);
    for (const character of "file-00002") {
      await user.keyboard(character);
      expect(document.activeElement).toBe(filter);
    }
    expect(filter.value).toBe("file-00002");

    const focusedRow = () => screen.getByTestId("incoming-changes-grid").querySelector<HTMLElement>(".incoming-virtual-row--focused");
    await waitFor(() => expect(focusedRow()?.getAttribute("aria-rowindex")).toBe("1"));
    expect(focusedRow()?.getAttribute("tabindex")).toBe("0");
    expect(document.activeElement).toBe(filter);

    const filteredRow = screen.getByTestId("incoming-changes-grid").querySelector<HTMLElement>(".incoming-row")!;
    await user.click(filteredRow);
    expect(document.activeElement).toBe(filteredRow);
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(document.activeElement?.classList.contains("incoming-group__header")).toBe(true));
  });

  it("keeps real focus inside the list when the focused row disappears while the list had focus", async () => {
    const user = userEvent.setup();
    const api = { fileIcons: vi.fn().mockResolvedValue({ icons: {} }) } as unknown as ApiClient;
    const view = (data: RepositoryStatusSnapshot) => <IncomingChangesView
      api={api}
      snapshot={data}
      checking={false}
      readOnly={false}
      includeExternals
      onIncludeExternalsChange={vi.fn()}
      onCheck={vi.fn()}
      onCancelCheck={vi.fn()}
      onUpdate={vi.fn()}
    />;
    const { rerender } = renderWorkbench(() => view(snapshot), { api, session: {} });

    const grid = screen.getByTestId("incoming-changes-grid");
    Object.defineProperty(grid, "clientHeight", { configurable: true, value: 420 });
    fireEvent.scroll(grid, { target: { scrollTop: 0 } });
    const removedRow = grid.querySelector<HTMLElement>(".incoming-row")!;
    await user.click(removedRow);
    expect(document.activeElement).toBe(removedRow);

    rerender(<>{view({ ...snapshot, groups: [group("external", 0, 5)] })}</>);

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("incoming-changes-grid").querySelector(".incoming-virtual-row--focused")));
    expect(document.activeElement?.classList.contains("incoming-virtual-row")).toBe(true);
  });
});
