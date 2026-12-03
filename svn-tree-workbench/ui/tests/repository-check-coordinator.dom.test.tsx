import { waitFor } from "@testing-library/preact";
import { useEffect } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import { ApiError, type ApiClient } from "../src/api";
import {
  useRepositoryCheckCoordinator,
  type RepositoryCheckCoordinatorOptions,
} from "../src/hooks/useRepositoryCheckCoordinator";
import type { RepositoryStatusSnapshot } from "../src/types";
import { createDeferred, renderWorkbench } from "./render-workbench";

function snapshot(revision: number): RepositoryStatusSnapshot {
  return {
    info: {
      scopePath: "C:\\fixture",
      workingCopyRoot: "C:\\fixture",
      repositoryRoot: "file:///C:/repository",
      repositoryUrl: "file:///C:/repository/trunk",
      repositoryUuid: "fixture-uuid",
      revision,
    },
    generatedAt: "2026-07-28T00:00:00.000Z",
    includeExternals: true,
    hasRemoteChanges: false,
    groups: [],
  };
}

function Probe({ options, onReady }: {
  options: RepositoryCheckCoordinatorOptions;
  onReady: (coordinator: ReturnType<typeof useRepositoryCheckCoordinator>) => void;
}) {
  const coordinator = useRepositoryCheckCoordinator(options);
  useEffect(() => onReady(coordinator), [coordinator, onReady]);
  return <div data-checking={String(coordinator.checkingRepository)} />;
}

function options(overrides: Partial<RepositoryCheckCoordinatorOptions> = {}): RepositoryCheckCoordinatorOptions {
  let repositoryGeneration = 0;
  return {
    api: {} as ApiClient,
    scopePath: "C:\\fixture",
    includeExternals: true,
    navigateToIncoming: vi.fn().mockResolvedValue(true),
    onSnapshot: vi.fn(),
    onStaleChange: vi.fn(),
    beginRepositorySnapshotGeneration: () => {
      repositoryGeneration += 1;
      return repositoryGeneration;
    },
    getRepositorySnapshotGeneration: () => repositoryGeneration,
    onAuthenticationRequired: vi.fn().mockReturnValue(false),
    onNotice: vi.fn(),
    ...overrides,
  };
}

describe("useRepositoryCheckCoordinator", () => {
  it("publishes only the newest request and aborts the superseded request", async () => {
    const first = createDeferred<RepositoryStatusSnapshot>();
    const second = createDeferred<RepositoryStatusSnapshot>();
    const repositoryStatus = vi.fn()
      .mockImplementationOnce((_includeExternals: boolean, signal: AbortSignal) => {
        signal.addEventListener("abort", () => first.reject(new DOMException("Aborted", "AbortError")), { once: true });
        return first.promise;
      })
      .mockReturnValueOnce(second.promise);
    const onSnapshot = vi.fn();
    let latest: ReturnType<typeof useRepositoryCheckCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { repositoryStatus } as unknown as ApiClient, onSnapshot })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    void latest!.checkRepository(false);
    await waitFor(() => expect(repositoryStatus).toHaveBeenCalledTimes(1));
    void latest!.checkRepository(false);
    await waitFor(() => expect(repositoryStatus).toHaveBeenCalledTimes(2));
    second.resolve(snapshot(2));
    await waitFor(() => expect(onSnapshot).toHaveBeenCalledWith(snapshot(2)));
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });

  it("retries only a current authentication request and aborts on unmount", async () => {
    const pending = createDeferred<RepositoryStatusSnapshot>();
    const repositoryStatus = vi.fn()
      .mockRejectedValueOnce(new ApiError("Credentials required", 401, "SVN_AUTH_REQUIRED"))
      .mockImplementationOnce((_includeExternals: boolean, signal: AbortSignal) => {
        signal.addEventListener("abort", () => pending.reject(new DOMException("Aborted", "AbortError")), { once: true });
        return pending.promise;
      });
    let retry: (() => Promise<void>) | undefined;
    const onAuthenticationRequired = vi.fn((_error: unknown, nextRetry: () => Promise<void>) => {
      retry = nextRetry;
      return true;
    });
    const onSnapshot = vi.fn();
    let latest: ReturnType<typeof useRepositoryCheckCoordinator> | undefined;
    const view = renderWorkbench(() => <Probe
      options={options({
        api: { repositoryStatus } as unknown as ApiClient,
        onAuthenticationRequired,
        onSnapshot,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    void latest!.checkRepository(false);
    await waitFor(() => expect(onAuthenticationRequired).toHaveBeenCalledTimes(1));
    void retry!();
    await waitFor(() => expect(repositoryStatus).toHaveBeenCalledTimes(2));
    view.unmount();
    await waitFor(() => expect(repositoryStatus.mock.calls[1]?.[1].aborted).toBe(true));
    expect(onSnapshot).not.toHaveBeenCalled();
  });
});
