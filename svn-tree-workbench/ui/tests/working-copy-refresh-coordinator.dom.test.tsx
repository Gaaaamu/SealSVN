import { waitFor } from "@testing-library/preact";
import { useEffect } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import {
  useWorkingCopyRefreshCoordinator,
  type WorkingCopyRefreshCoordinatorOptions,
} from "../src/hooks/useWorkingCopyRefreshCoordinator";
import type { ConflictInventory, RefreshOverview, RepositoryStatusSnapshot, StatusSnapshot } from "../src/types";
import { createTranslator } from "../src/i18n";
import { createDeferred, renderWorkbench } from "./render-workbench";

const info = {
  scopePath: "C:\\fixture",
  workingCopyRoot: "C:\\fixture",
  repositoryRoot: "file:///C:/repository",
  repositoryUrl: "file:///C:/repository/trunk",
  repositoryUuid: "fixture-uuid",
  revision: 1,
};

function status(hash: string): StatusSnapshot {
  return { info, generatedAt: "2026-07-28T00:00:00.000Z", hash, items: [], tree: [] };
}

function repository(): RepositoryStatusSnapshot {
  return {
    info,
    generatedAt: "2026-07-28T00:00:00.000Z",
    includeExternals: true,
    hasRemoteChanges: false,
    groups: [],
  };
}

function conflicts(): ConflictInventory {
  return { generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [] };
}

function overview(
  snapshot: StatusSnapshot,
  repositoryResult: RefreshOverview["repository"],
): RefreshOverview {
  return { local: { state: "complete", snapshot }, conflicts: conflicts(), repository: repositoryResult };
}

function Probe({ options, onReady }: {
  options: WorkingCopyRefreshCoordinatorOptions;
  onReady: (coordinator: ReturnType<typeof useWorkingCopyRefreshCoordinator>) => void;
}) {
  const coordinator = useWorkingCopyRefreshCoordinator(options);
  useEffect(() => onReady(coordinator), [coordinator, onReady]);
  return <div data-refreshing={String(coordinator.refreshing)} />;
}

function options(overrides: Partial<WorkingCopyRefreshCoordinatorOptions> = {}): WorkingCopyRefreshCoordinatorOptions {
  return {
    api: {} as ApiClient,
    scopePath: "C:\\fixture",
    includeExternals: true,
    onStatusSnapshot: vi.fn(),
    onNotice: vi.fn(),
    ...overrides,
  };
}

describe("useWorkingCopyRefreshCoordinator", () => {
  it("publishes a complete refresh and turns a remote failure into a stale partial result", async () => {
    const onStatusSnapshot = vi.fn();
    const onNotice = vi.fn();
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({
        api: {
          refreshOverview: vi.fn().mockResolvedValue(overview(status("first"), {
            state: "failed",
            issues: [{
              component: "repository",
              ownerKind: "working-copy",
              ownerPath: ".",
              stage: "status",
              message: "offline",
            }],
          })),
        } as unknown as ApiClient,
        onStatusSnapshot,
        onNotice,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    await latest!.refreshStatus();
    await waitFor(() => expect(onStatusSnapshot).toHaveBeenCalledWith(status("first")));
    // The remote half failed; the local half still published, and the notice
    // names the remote problem in the active locale rather than a bare string.
    expect(onNotice).toHaveBeenCalledWith(
      createTranslator("zh-CN")("refresh.remoteFailedDetail", { detail: "offline" }),
      "error",
      { reason: "repository-check:true", scope: info.scopePath },
    );
    // No earlier remote snapshot exists, so there is nothing to call stale.
    expect(latest!.repositoryStale).toBe(false);
    expect(latest!.repositorySnapshot).toBeUndefined();
  });

  it("keeps the last remote snapshot and marks it stale when the repository goes offline", async () => {
    const onStatusSnapshot = vi.fn();
    const onNotice = vi.fn();
    const refreshOverview = vi.fn()
      .mockResolvedValueOnce(overview(status("online"), { state: "complete", snapshot: repository(), issues: [] }))
      .mockResolvedValueOnce(overview(status("offline"), {
        state: "failed",
        issues: [{ component: "repository", ownerKind: "working-copy", ownerPath: ".", stage: "status", message: "offline" }],
      }));
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { refreshOverview } as unknown as ApiClient, onStatusSnapshot, onNotice })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    await latest!.refreshStatus();
    await waitFor(() => expect(latest!.repositorySnapshot).toBeDefined());
    expect(latest!.repositoryStale).toBe(false);

    onStatusSnapshot.mockClear();
    await latest!.refreshStatus();

    // The local half of the second refresh still published, and losing contact
    // with the repository did not erase what it last told us: the snapshot is
    // kept but flagged stale.
    await waitFor(() => expect(latest!.repositoryStale).toBe(true));
    await waitFor(() => expect(onStatusSnapshot).toHaveBeenCalledWith(status("offline")));
    expect(latest!.repositorySnapshot).toEqual(repository());
  });
  it("shows conflicts and frees Refresh as soon as the local results are in, while Incoming is still checked", async () => {
    const remote = createDeferred<RefreshOverview>();
    const found: ConflictInventory = {
      ...conflicts(),
      conflicts: [{ path: "src/main.txt", itemStatus: "conflicted", propertyStatus: "none", treeConflicted: false, owner: { kind: "working-copy", path: ".", scopePath: info.scopePath, workingCopyRoot: info.workingCopyRoot } }],
    } as ConflictInventory;
    const refreshOverview = vi.fn((_includeExternals: boolean, _signal: AbortSignal, onLocal: (snapshot: StatusSnapshot) => void, onConflicts: (inventory: ConflictInventory) => void) => {
      onLocal(status("local"));
      onConflicts(found);
      return remote.promise;
    });
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { refreshOverview } as unknown as ApiClient })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    const pending = latest!.refreshStatus();
    await waitFor(() => expect(latest!.conflictedPaths).toEqual(["src/main.txt"]));
    expect(latest!.refreshing).toBe(false);
    expect(latest!.repositoryCheckState.state).toBe("checking");

    remote.resolve({ local: { state: "complete", snapshot: status("local") }, conflicts: found, repository: { state: "complete", snapshot: repository(), issues: [] } });
    await pending;
    await waitFor(() => expect(latest!.repositoryCheckState.state).toBe("complete"));
    expect(latest!.conflictedPaths).toEqual(["src/main.txt"]);
  });

  it("leaves Incoming retryable, not checking forever, when a job's refresh replaces it", async () => {
    const refreshOverview = vi.fn((_includeExternals: boolean, signal: AbortSignal, onLocal: (snapshot: StatusSnapshot) => void, onConflicts: (inventory: ConflictInventory) => void) => {
      onLocal(status("local"));
      onConflicts(conflicts());
      return new Promise<RefreshOverview>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const api = {
      refreshOverview,
      status: vi.fn().mockResolvedValue(status("after job")),
      conflicts: vi.fn().mockResolvedValue(conflicts()),
    } as unknown as ApiClient;
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    const refresh = latest!.refreshStatus();
    await waitFor(() => expect(latest!.repositoryCheckState.state).toBe("checking"));
    await waitFor(() => expect(latest!.refreshing).toBe(false));

    await latest!.refreshAfterJob();
    await refresh;
    await waitFor(() => expect(latest!.repositoryCheckState.state).toBe("cancelled"));
  });

  it("reports the working-copy scan, then the conflict check, while a refresh runs", async () => {
    const scanned = createDeferred<void>();
    const checked = createDeferred<void>();
    const remote = createDeferred<RefreshOverview>();
    const refreshOverview = vi.fn(async (_includeExternals: boolean, _signal: AbortSignal, onLocal: (snapshot: StatusSnapshot) => void, onConflicts: (inventory: ConflictInventory) => void) => {
      await scanned.promise;
      onLocal(status("local"));
      await checked.promise;
      onConflicts(conflicts());
      return remote.promise;
    });
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { refreshOverview } as unknown as ApiClient })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    const pending = latest!.refreshStatus();
    await waitFor(() => expect(latest!.refreshProgress?.phase).toBe("local"));
    const startedAt = latest!.refreshProgress!.startedAt;
    scanned.resolve();
    await waitFor(() => expect(latest!.refreshProgress?.phase).toBe("conflicts"));
    expect(latest!.refreshProgress!.startedAt).toBe(startedAt);
    checked.resolve();
    // The remote check that is still running has its own indicator.
    await waitFor(() => expect(latest!.refreshProgress).toBeUndefined());
    expect(latest!.refreshing).toBe(false);

    remote.resolve(overview(status("local"), { state: "complete", snapshot: repository(), issues: [] }));
    await pending;
  });

  it("keeps counting from the first request when a new one joins a scan in progress", async () => {
    const refreshOverview = vi.fn((_includeExternals: boolean, signal: AbortSignal) => new Promise<RefreshOverview>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { refreshOverview } as unknown as ApiClient })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    void latest!.refreshStatus();
    await waitFor(() => expect(latest!.refreshProgress).toEqual({ phase: "local", startedAt: 1_000 }));
    now.mockReturnValue(9_000);
    void latest!.refreshStatus();
    await waitFor(() => expect(refreshOverview).toHaveBeenCalledTimes(2));
    expect(latest!.refreshProgress).toEqual({ phase: "local", startedAt: 1_000 });
    now.mockRestore();
  });

  it("frees Refresh when the scope changes while a refresh runs", async () => {
    const refreshOverview = vi.fn((_includeExternals: boolean, signal: AbortSignal) => new Promise<RefreshOverview>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const initialOptions = options({ api: { refreshOverview } as unknown as ApiClient });
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    const view = renderWorkbench(() => <Probe
      options={initialOptions}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    const refresh = latest!.refreshStatus();
    await waitFor(() => expect(latest!.refreshing).toBe(true));
    // The same tree as the first render, so the hook keeps its state.
    view.rerender(<><Probe
      options={options({ ...initialOptions, scopePath: "C:\\other" })}
      onReady={(coordinator) => { latest = coordinator; }}
    /></>);
    await refresh;
    // The ended refresh can no longer clear this itself.
    await waitFor(() => expect(latest!.refreshing).toBe(false));
  });

  it("suppresses a late old-working-copy response after scope switch and unmount", async () => {
    const lateOverview = createDeferred<RefreshOverview>();
    const onStatusSnapshot = vi.fn();
    let latest: ReturnType<typeof useWorkingCopyRefreshCoordinator> | undefined;
    const initialOptions = options({
      api: {
        refreshOverview: vi.fn().mockReturnValue(lateOverview.promise),
      } as unknown as ApiClient,
      onStatusSnapshot,
    });
    const view = renderWorkbench(() => <Probe
      options={initialOptions}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    void latest!.refreshStatus();
    await waitFor(() => expect((initialOptions.api as unknown as { refreshOverview: ReturnType<typeof vi.fn> }).refreshOverview).toHaveBeenCalledTimes(1));
    view.rerender(<Probe
      options={options({ ...initialOptions, scopePath: "C:\\other" })}
      onReady={(coordinator) => { latest = coordinator; }}
    />);
    view.unmount();
    lateOverview.resolve(overview(status("late"), { state: "complete", snapshot: repository(), issues: [] }));
    await Promise.resolve();
    expect(onStatusSnapshot).not.toHaveBeenCalled();
  });
});
