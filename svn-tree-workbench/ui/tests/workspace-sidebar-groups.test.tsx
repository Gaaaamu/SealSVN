import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import { setDocumentLocale } from "../src/i18n";
import type { StatusSnapshot } from "../src/types";

const containers: HTMLElement[] = [];

afterEach(() => {
  for (const container of containers.splice(0)) container.remove();
});

/**
 * the daily loop comes first, repository-level work second.
 *
 * These are the exact labels the two groups introduce, in the order they render.
 */
const PRIMARY_LABELS = ["Local Changes", "Incoming Changes", "Conflict Editor", "Revision Log"];
const SECONDARY_LABELS = ["Repository Browser", "Repository Tools"];

function snapshot(itemCount = 3): StatusSnapshot {
  return {
    info: {} as StatusSnapshot["info"],
    generatedAt: "2026-09-10T00:00:00.000Z",
    hash: "hash-1",
    tree: [],
    items: Array.from({ length: itemCount }, (_unused, index) => ({
      path: `file-${index}.txt`,
      absolutePath: `C:/wc/file-${index}.txt`,
      name: `file-${index}.txt`,
      itemStatus: "modified",
      propertyStatus: "none",
      isVersioned: true,
      isDirectory: false,
      treeConflicted: false,
    })),
  } as StatusSnapshot;
}

async function renderSidebar(): Promise<{ container: HTMLElement; onViewChange: ReturnType<typeof vi.fn> }> {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  const onViewChange = vi.fn();
  await act(async () => {
    render(
      <WorkspaceSidebar
        snapshot={snapshot()}
        conflictScanning={false}
        conflictScanFailed={false}
        repositoryChecking={false}
        repositoryStale={false}
        view="changes"
        changeFilters={new Set()}
        changeKindFilters={new Set()}
        onViewChange={onViewChange}
        onToggleChangeFilter={() => undefined}
        onToggleChangeKindFilter={() => undefined}
        onToggleAllChangeFilters={() => undefined}
      />,
      container,
    );
  });
  return { container, onViewChange };
}

function labels(container: HTMLElement): string[] {
  return [...container.querySelectorAll(".nav-item .nav-item__label")].map((node) => node.textContent ?? "");
}

describe("sidebar primary and secondary navigation", () => {
  it("lists the four daily views first, then the repository group", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderSidebar();

    const rendered = labels(container);
    // Every capability is still reachable; grouping moved nothing out of scope.
    expect(rendered).toEqual([...PRIMARY_LABELS, ...SECONDARY_LABELS]);
    // The daily loop precedes the repository-level work.
    const secondaryStart = rendered.indexOf(SECONDARY_LABELS[0]!);
    for (const label of PRIMARY_LABELS) expect(rendered.indexOf(label)).toBeLessThan(secondaryStart);
  });

  it("introduces the second group with its own named region", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderSidebar();

    expect(container.querySelector(".sidebar__subsection")?.textContent).toBe("Repository");
    const regions = [...container.querySelectorAll("nav")].map((node) => node.getAttribute("aria-label"));
    // Two regions, each with the name it is introduced by.
    expect(regions).toEqual(["Workbench views", "Repository"]);
  });

  it("keeps the working-copy identity out of the sidebar", async () => {
    setDocumentLocale("en-US");
    const { container } = await renderSidebar();

    // The active Working Copy identity belongs to the one scope control at the
    // top; repeating a path or a repository URL here would be a second identity
    // for the same thing.
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/[A-Za-z]:\\/u);
    expect(text).not.toMatch(/svn:\/\//u);
    expect(text).not.toMatch(/file:\/\//u);
  });

  it("still navigates to the secondary views", async () => {
    setDocumentLocale("en-US");
    const { container, onViewChange } = await renderSidebar();

    await act(async () => {
      container.querySelector('[aria-label="Repository Tools"]')!.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      );
    });
    expect(onViewChange).toHaveBeenCalledWith("tools");
  });

  it("renders the group heading in the active locale", async () => {
    setDocumentLocale("zh-CN");
    const { container } = await renderSidebar();

    expect(container.querySelector(".sidebar__subsection")?.textContent).toBe("仓库");
    expect(labels(container)).toEqual([
      "本地变更", "待更新变更", "冲突编辑器", "修订日志", "仓库浏览器", "仓库工具",
    ]);
    setDocumentLocale("en-US");
  });
});
