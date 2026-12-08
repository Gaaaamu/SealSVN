import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatusPending } from "../src/components/StatusPending";
import { WorkspaceSidebar } from "../src/components/WorkspaceSidebar";
import type { RefreshProgress } from "../src/hooks/useWorkingCopyRefreshCoordinator";
import { setDocumentLocale } from "../src/i18n";
import type { StatusSnapshot } from "../src/types";

const START = new Date("2026-12-08T09:00:00.000Z").getTime();
const containers: HTMLElement[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  setDocumentLocale("en-US");
});

afterEach(() => {
  for (const container of containers.splice(0)) {
    render(null, container);
    container.remove();
  }
  vi.useRealTimers();
});

function snapshot(): StatusSnapshot {
  return { info: {} as StatusSnapshot["info"], generatedAt: "2026-12-08T09:00:00.000Z", hash: "h", tree: [], items: [] } as StatusSnapshot;
}

function mount(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  containers.push(container);
  return container;
}

async function renderSidebar(container: HTMLElement, refreshProgress?: RefreshProgress) {
  await act(async () => {
    render(
      <WorkspaceSidebar
        snapshot={snapshot()}
        refreshProgress={refreshProgress}
        conflictScanning={false}
        conflictScanFailed={false}
        repositoryChecking={false}
        repositoryStale={false}
        view="conflicts"
        changeFilters={new Set()}
        changeKindFilters={new Set()}
        onViewChange={() => undefined}
        onToggleChangeFilter={() => undefined}
        onToggleChangeKindFilter={() => undefined}
        onToggleAllChangeFilters={() => undefined}
      />,
      container,
    );
  });
}

async function advance(milliseconds: number) {
  await act(async () => { vi.advanceTimersByTime(milliseconds); });
}

const activity = (container: HTMLElement) => container.querySelector(".sidebar__activity");

describe("what a running Refresh shows", () => {
  it("names the step and the time spent, from whichever view is open", async () => {
    const container = mount();
    await renderSidebar(container, { phase: "local", startedAt: START });

    // A refresh that ends within a second shows nothing.
    expect(activity(container)).toBeNull();
    const localChanges = container.querySelector('[aria-label="Local Changes, 0"]');
    expect(localChanges?.getAttribute("aria-busy")).toBe("true");

    await advance(1_000);
    expect(activity(container)?.querySelector('[role="status"]')?.textContent).toBe("Scanning working copy");
    expect(activity(container)?.querySelector('[role="timer"]')?.textContent).toBe("1s elapsed");

    await advance(64_000);
    expect(activity(container)?.querySelector('[role="timer"]')?.textContent).toBe("1m 5s elapsed");

    await renderSidebar(container, { phase: "conflicts", startedAt: START });
    expect(activity(container)?.querySelector('[role="status"]')?.textContent).toBe("Checking for conflicts");
    expect(localChanges?.hasAttribute("aria-busy")).toBe(false);

    await renderSidebar(container, undefined);
    expect(activity(container)).toBeNull();
  });

  it("counts minutes and seconds in Chinese", async () => {
    setDocumentLocale("zh-CN");
    const container = mount();
    await renderSidebar(container, { phase: "local", startedAt: START - 98_000 });

    expect(activity(container)?.querySelector('[role="status"]')?.textContent).toBe("正在扫描工作副本");
    expect(activity(container)?.querySelector('[role="timer"]')?.textContent).toBe("已用 1 分 38 秒");
  });
});

describe("the first status read of a working copy", () => {
  it("shows how long it has taken, and no standing advice", async () => {
    const container = mount();
    await act(async () => {
      render(<StatusPending status={{ state: "loading", startedAt: START }} onRetry={() => undefined} />, container);
    });
    expect(container.querySelector('[role="timer"]')?.classList.contains("status-pending__detail--pending")).toBe(true);

    await advance(2_000);
    expect(container.querySelector('[role="timer"]')?.textContent).toBe("2s elapsed");

    await advance(120_000);
    expect(container.querySelector('[role="timer"]')?.textContent).toBe("2m 2s elapsed");
    expect(container.querySelectorAll("p")).toHaveLength(0);
  });
});
