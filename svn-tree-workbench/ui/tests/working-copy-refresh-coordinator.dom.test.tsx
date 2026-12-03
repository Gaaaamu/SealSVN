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
