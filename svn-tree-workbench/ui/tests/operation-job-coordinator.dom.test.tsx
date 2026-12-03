import { waitFor } from "@testing-library/preact";
import { useEffect } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../src/api";
import {
  useOperationJobCoordinator,
  type OperationJobCoordinatorOptions,
} from "../src/hooks/useOperationJobCoordinator";
import type { OperationJobSnapshot } from "../src/types";
import { createDeferred, renderWorkbench } from "./render-workbench";

const JOB_ID = "10000000-0000-4000-8000-000000000001";

function job(state: OperationJobSnapshot["state"]): OperationJobSnapshot {
  return {
    id: JOB_ID,
    kind: "update",
    state,
    createdAt: "2026-07-28T00:00:00.000Z",
    cancellable: state === "running",
    progress: { phase: "running", message: "Working", processedItems: 1 },
    recentEvents: [],
    resultMayBePartial: false,
    remoteOutcomeNeedsVerification: false,
  };
}

function Probe({ options, onReady }: {
  options: OperationJobCoordinatorOptions;
  onReady: (coordinator: ReturnType<typeof useOperationJobCoordinator>) => void;
}) {
  const coordinator = useOperationJobCoordinator(options);
  useEffect(() => onReady(coordinator), [coordinator, onReady]);
  return <div data-job={coordinator.activeJob?.state ?? "none"} />;
}

function options(overrides: Partial<OperationJobCoordinatorOptions> = {}): OperationJobCoordinatorOptions {
  return {
    api: {} as ApiClient,
    hasWorkingCopy: true,
    hasRepositorySnapshot: false,
    foregroundDialogOpen: false,
    isConflictEditorActive: () => false,
    presentationStorageKey: () => "test:active-job",
    inlineResolveStorageKey: () => "test:inline-resolve",
    refreshAfterJob: vi.fn().mockResolvedValue({ refreshFailed: false, conflictInventory: {
      generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [],
    } }),
    checkRepository: vi.fn().mockResolvedValue(undefined),
    onConflictScanFailed: vi.fn(),
    onRepositoryStale: vi.fn(),
    onSessionInvalidated: vi.fn().mockResolvedValue(undefined),
    onRelocateCompleted: vi.fn(),
    onCommitSettled: vi.fn(),
    onCommitStarted: vi.fn(),
    onNotice: vi.fn(),
    ...overrides,
  };
}

describe("useOperationJobCoordinator", () => {
  it("finishes a terminal job, loads its transcript, and hides its presentation without duplicating postflight", async () => {
    const refreshAfterJob = vi.fn().mockResolvedValue({ refreshFailed: false, conflictInventory: {
      generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [],
    } });
    const jobEvents = vi.fn().mockResolvedValue({
      events: [{ sequence: 1, at: "2026-07-28T00:00:00.000Z", stream: "stdout", text: "done" }],
      requestedAfterSequence: 0,
      nextAfterSequence: 1,
      hasMore: false,
      truncated: false,
      droppedEventCount: 0,
      droppedThroughSequence: 0,
      oldestAvailableSequence: 1,
      latestAvailableSequence: 1,
    });
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { jobEvents } as unknown as ApiClient, refreshAfterJob })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob(job("succeeded"));
    await waitFor(() => expect(refreshAfterJob).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(jobEvents).toHaveBeenCalledWith(JOB_ID, 0, 1000, expect.any(AbortSignal)));
    latest!.closeJobProgress();
    await waitFor(() => expect(latest!.jobPresentation?.visible).toBe(false));
    expect(latest!.operationEvents).toHaveLength(1);
  });

  it("keeps authentication retry owned by its job and cancels the current running job before unmount", async () => {
    const pendingPoll = createDeferred<OperationJobSnapshot>();
    const cancelJob = vi.fn().mockResolvedValue(job("cancelled"));
    const retry = vi.fn().mockResolvedValue(undefined);
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    const view = renderWorkbench(() => <Probe
      options={options({
        api: {
          job: vi.fn().mockReturnValue(pendingPoll.promise),
          cancelJob,
          jobEvents: vi.fn().mockResolvedValue({
            events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false,
            truncated: false, droppedEventCount: 0, droppedThroughSequence: 0,
            oldestAvailableSequence: null, latestAvailableSequence: null,
          }),
        } as unknown as ApiClient,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob(job("running"), { authenticationRetry: { run: retry, repositoryRoot: "file:///C:/repository" } });
    await waitFor(() => expect(latest!.prepareAuthenticationRetry(job("running"))?.repositoryRoot).toBe("file:///C:/repository"));
    await latest!.cancelPresentedOperation();
    await waitFor(() => expect(cancelJob).toHaveBeenCalledWith(JOB_ID));
    view.unmount();
    pendingPoll.resolve(job("succeeded"));
    await Promise.resolve();
    expect(retry).not.toHaveBeenCalled();
  });

  // a postflight refresh that a newer request superseded
  // verified nothing, so the job must not be presented as safely verified.
  it("does not treat a superseded postflight refresh as a verified safety state", async () => {
    const jobEvents = vi.fn().mockResolvedValue({
      events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false,
      truncated: false, droppedEventCount: 0, droppedThroughSequence: 0,
      oldestAvailableSequence: null, latestAvailableSequence: null,
    });
    const onNotice = vi.fn();
    const checkRepository = vi.fn().mockResolvedValue(undefined);
    const refreshAfterJob = vi.fn().mockResolvedValue({
      refreshFailed: false,
      outcome: "superseded",
      conflictInventory: {
        generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [],
      },
    });
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({
        api: { jobEvents } as unknown as ApiClient,
        refreshAfterJob,
        checkRepository,
        onNotice,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob(job("succeeded"));

    await waitFor(() => expect(refreshAfterJob).toHaveBeenCalled());
    // A superseded refresh is not a failure, so no refresh-failed notice.
    await waitFor(() => expect(latest!.presentedPostflightReady).toBe(false));
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining("Status could not be refreshed"), "error");
    // And the follow-up repository check does not run on an unverified state.
    expect(checkRepository).not.toHaveBeenCalled();
  });
  it("finishes a verified update postflight without waiting for the remote repository check", async () => {
    const jobEvents = vi.fn().mockResolvedValue({
      events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false,
      truncated: false, droppedEventCount: 0, droppedThroughSequence: 0,
      oldestAvailableSequence: null, latestAvailableSequence: null,
    });
    const pendingRemoteCheck = createDeferred<void>();
    const checkRepository = vi.fn().mockReturnValue(pendingRemoteCheck.promise);
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({
        api: { jobEvents } as unknown as ApiClient,
        refreshAfterJob: vi.fn().mockResolvedValue({
          refreshFailed: false,
          outcome: "verified",
          conflictInventory: {
            generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [],
          },
        }),
        checkRepository,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob(job("succeeded"));

    await waitFor(() => expect(checkRepository).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(latest!.presentedPostflightReady).toBe(true));
    pendingRemoteCheck.resolve();
  });

  // UI half: a partially verified revert states what it could and could
  // not vouch for, and no revert state may clear the commit draft.
  it("reports a partially verified revert without touching the commit draft", async () => {
    const jobEvents = vi.fn().mockResolvedValue({
      events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false,
      truncated: false, droppedEventCount: 0, droppedThroughSequence: 0,
      oldestAvailableSequence: null, latestAvailableSequence: null,
    });
    const onNotice = vi.fn();
    const onCommitSettled = vi.fn();
    const refreshAfterJob = vi.fn().mockResolvedValue({ refreshFailed: false, conflictInventory: {
      generatedAt: "2026-07-28T00:00:00.000Z", state: "complete", conflicts: [], issues: [],
    } });
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({
        api: { jobEvents } as unknown as ApiClient,
        refreshAfterJob,
        onNotice,
        onCommitSettled,
      })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob({
      ...job("succeeded"),
      kind: "revert",
      result: {
        kind: "revert",
        paths: ["clean.txt", "stuck.txt", "never-run.txt"],
        outcome: {
          planId: "preview-1",
          commandState: "succeeded",
          verificationState: "partial",
          completedTargets: ["clean.txt"],
          unresolvedTargets: ["stuck.txt", "never-run.txt"],
        },
      },
    });

    await waitFor(() => expect(refreshAfterJob).toHaveBeenCalled());
    await waitFor(() => expect(latest!.getPresentedJob()?.result?.outcome?.unresolvedTargets).toEqual(["stuck.txt", "never-run.txt"]));
    expect(onNotice).not.toHaveBeenCalled();
    // A revert is never a commit, so the commit completion hook stays silent and
    // the persisted draft is never cleared by a revert.
    expect(onCommitSettled).not.toHaveBeenCalled();
  });

  it("states that cancelling a revert does not roll back what already landed", async () => {
    const jobEvents = vi.fn().mockResolvedValue({
      events: [], requestedAfterSequence: 0, nextAfterSequence: 0, hasMore: false,
      truncated: false, droppedEventCount: 0, droppedThroughSequence: 0,
      oldestAvailableSequence: null, latestAvailableSequence: null,
    });
    const onNotice = vi.fn();
    let latest: ReturnType<typeof useOperationJobCoordinator> | undefined;
    renderWorkbench(() => <Probe
      options={options({ api: { jobEvents } as unknown as ApiClient, onNotice })}
      onReady={(coordinator) => { latest = coordinator; }}
    />, { api: {}, session: {} });

    latest!.startJob({
      ...job("cancelled"),
      kind: "revert",
      state: "cancelled",
      result: {
        kind: "revert",
        paths: ["done.txt", "pending.txt"],
        outcome: {
          planId: "preview-1",
          commandState: "cancelled",
          verificationState: "partial",
          completedTargets: ["done.txt"],
          unresolvedTargets: ["pending.txt"],
        },
      },
    });

    await waitFor(() => expect(latest!.getPresentedJob()?.result?.outcome?.commandState).toBe("cancelled"));
    expect(latest!.getPresentedJob()?.result?.outcome?.completedTargets).toEqual(["done.txt"]);
    expect(onNotice).not.toHaveBeenCalled();
  });
});
