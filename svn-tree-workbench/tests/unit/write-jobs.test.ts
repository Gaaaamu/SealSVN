import { describe, expect, it, vi } from "vitest";
import {
  compactOperationJobResult,
  OperationJobConflictError,
  OperationJobManager,
  OperationJobNotFoundError,
  OperationJobUnavailableError,
  type OperationJobContext,
  type OperationJobSnapshot,
} from "../../server/src/operation-jobs.js";

async function waitForJob(
  manager: OperationJobManager,
  sessionId: string,
  jobId: string,
  predicate: (job: OperationJobSnapshot) => boolean,
): Promise<OperationJobSnapshot> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const snapshot = manager.get(sessionId, jobId);
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error("Timed out waiting for operation job state.");
}

async function completeJob(
  manager: OperationJobManager,
  sessionId: string,
  kind: string,
  eventText?: string,
): Promise<OperationJobSnapshot> {
  const created = manager.create({
    sessionId,
    kind,
    async run(context) {
      if (eventText !== undefined) context.message(eventText);
      return { kind };
    },
  });
  return waitForJob(manager, sessionId, created.id, (job) => job.state === "succeeded");
}

describe("operation jobs", () => {
  it("compacts only own string output fields on plain operation results", () => {
    const result = {
      kind: "update",
      output: "redundant command output",
      paths: ["C:\\working-copy"],
      revision: 12,
    };
    expect(compactOperationJobResult(result)).toEqual({
      kind: "update",
      paths: ["C:\\working-copy"],
      revision: 12,
    });

    const nullPrototypeResult = Object.assign(Object.create(null) as Record<string, unknown>, {
      output: "redundant command output",
      revision: 13,
    });
    const compactedNullPrototype = compactOperationJobResult(nullPrototypeResult) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compactedNullPrototype)).toBeNull();
    expect(compactedNullPrototype).toEqual({ revision: 13 });

    const withoutOutput = { kind: "status" };
    const nonStringOutput = { output: 42 };
    const arrayResult = [{ output: "array entry" }];
    const nullResult = null;
    class ResultInstance {
      output = "instance output";
    }
    const instanceResult = new ResultInstance();
    for (const unchanged of [withoutOutput, nonStringOutput, arrayResult, nullResult, instanceResult]) {
      expect(compactOperationJobResult(unchanged)).toBe(unchanged);
    }
  });

  it("runs asynchronously, reports native events without inventing a percentage, and bounds history", async () => {
    const manager = new OperationJobManager({ maxRecentEvents: 4, maxEventTextLength: 8 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        context.message("starting-long-message");
        context.stdout("Updating '.':");
        context.stdout("U file.txt");
        context.stderr("warning");
        return { revision: 12 };
      },
    });

    expect(created.state).toBe("queued");
    const finished = await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");

    expect(finished.result).toEqual({ revision: 12 });
    expect(finished.cancellable).toBe(false);
    expect(finished.recentEvents).toHaveLength(4);
    expect(finished.recentEvents.at(-1)).toMatchObject({ kind: "state", state: "succeeded" });
    expect(finished.recentEvents.some((event) => event.text?.endsWith("…"))).toBe(true);
    expect(finished.recentEvents.filter((event) => event.kind === "stdout")).toEqual([
      expect.objectContaining({ kind: "stdout", activityState: "succeeded" }),
      expect.objectContaining({ kind: "stdout", activityState: "succeeded" }),
    ]);
    expect(finished.recentEvents.find((event) => event.kind === "stderr")).toMatchObject({
      activityState: "warning",
    });
    expect(finished).not.toHaveProperty("percent");
    expect(finished.progress).toMatchObject({ phase: "succeeded", processedItems: 2 });
  });

  it("bounds every live outward progress text independently from the eventual result", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let liveContext: OperationJobContext | undefined;
    const output = "complete-result-output-".repeat(20);
    const manager = new OperationJobManager({
      maxEventTextLength: 8,
      maxRecentEvents: 20,
    });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      subject: "subject-that-is-longer-than-the-outward-limit",
      async run(context) {
        liveContext = context;
        await gate;
        return { kind: "update", output };
      },
    });
    const running = await waitForJob(
      manager,
      "session-a",
      created.id,
      (job) => job.state === "running" && liveContext !== undefined,
    );
    expect(running.progress.message).toHaveLength(8);
    expect(running.progress.message.endsWith("…")).toBe(true);

    liveContext!.stdout("stdout-that-is-too-long");
    expect(manager.get("session-a", created.id).progress).toMatchObject({
      message: "stdout-…",
      currentPath: "stdout-…",
    });

    liveContext!.stderr("stderr-that-is-too-long");
    expect(manager.get("session-a", created.id).progress.message).toBe("stderr-…");

    liveContext!.message("message-that-is-too-long");
    expect(manager.get("session-a", created.id).progress.message).toBe("message…");

    liveContext!.report({
      phase: "phase-that-is-too-long",
      message: "report-that-is-too-long",
      currentPath: "path-that-is-too-long",
      processedItems: 99,
    });
    const snapshot = manager.get("session-a", created.id);
    const listed = manager.list("session-a")[0]!;
    for (const publicJob of [snapshot, listed]) {
      expect(publicJob.state).toBe("running");
      expect(publicJob.progress).toMatchObject({
        phase: "phase-t…",
        message: "report-…",
        currentPath: "path-th…",
        processedItems: 99,
      });
      expect(publicJob.progress.phase.length).toBeLessThanOrEqual(8);
      expect(publicJob.progress.message.length).toBeLessThanOrEqual(8);
      expect(publicJob.progress.currentPath!.length).toBeLessThanOrEqual(8);
    }
    expect(snapshot.recentEvents.at(-1)).toMatchObject({
      kind: "message",
      text: "report-…",
    });

    release();
    const finished = await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");
    expect(finished.result).toEqual({ kind: "update" });
  });

  it("does not retain redundant output in terminal get or list results", async () => {
    const outputMarker = "SHOULD_NOT_RETAIN_OPERATION_OUTPUT";
    const output = `${outputMarker}: command detail\n`.repeat(10_000);
    const retainedResult = {
      kind: "switch",
      paths: ["C:\\working-copy"],
      revision: 27,
      info: { repositoryUrl: "file:///repository/branch" },
      workbenchWarning: "Reopen the working copy.",
      attachmentUncertain: true,
      sessionInvalidated: true,
      customField: { preserved: true },
    };
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "switch",
      async run(context) {
        context.message("Switch transcript remains available.");
        return { ...retainedResult, output };
      },
    });

    const finished = await waitForJob(
      manager,
      "session-a",
      created.id,
      (job) => job.state === "succeeded",
    );
    const listed = manager.list("session-a").find((job) => job.id === created.id);

    expect(finished.result).toEqual(retainedResult);
    expect(finished.result).not.toHaveProperty("output");
    expect(listed?.result).toEqual(retainedResult);
    expect(listed?.result).not.toHaveProperty("output");
    expect(JSON.stringify({ finished, listed })).not.toContain(outputMarker);
    expect(manager.getEventTranscript("session-a", created.id).events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "message",
        text: "Switch transcript remains available.",
      }),
    ]));
  });

  it("persists activity transitions in snapshots without sharing mutable events", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      async run(context) {
        context.stdout("Sending first.txt");
        context.stdout("Sending second.txt");
        context.stderr("Repository warning");
        await gate;
        return { revision: 12 };
      },
    });

    const running = await waitForJob(
      manager,
      "session-a",
      created.id,
      (job) => job.recentEvents.some((event) => event.text === "Repository warning"),
    );
    const output = running.recentEvents.filter((event) => event.kind === "stdout");
    expect(output).toEqual([
      expect.objectContaining({ text: "Sending first.txt", activityState: "succeeded" }),
      expect.objectContaining({ text: "Sending second.txt", activityState: "running" }),
    ]);
    expect(running.recentEvents.find((event) => event.kind === "stderr")).toMatchObject({
      text: "Repository warning",
      activityState: "warning",
    });

    output[0]!.activityState = "failed";
    expect(manager.get("session-a", created.id).recentEvents.find((event) => event.text === "Sending first.txt"))
      .toMatchObject({ activityState: "succeeded" });

    release();
    const finished = await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");
    expect(finished.recentEvents.filter((event) => event.kind === "stdout")).toEqual([
      expect.objectContaining({ text: "Sending first.txt", activityState: "succeeded" }),
      expect.objectContaining({ text: "Sending second.txt", activityState: "succeeded" }),
    ]);
  });

  it("retains more than 100 text events independently from recent diagnostics", async () => {
    const manager = new OperationJobManager({ maxRecentEvents: 10 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        for (let index = 0; index < 250; index += 1) {
          context.stdout(`U path-${String(index).padStart(3, "0")}.txt`);
        }
      },
    });

    await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");
    const snapshot = manager.get("session-a", created.id);
    const transcript = manager.getEventTranscript("session-a", created.id);

    expect(snapshot.recentEvents).toHaveLength(10);
    expect(transcript.events).toHaveLength(250);
    expect(transcript.events[0]).toMatchObject({ kind: "stdout", text: "U path-000.txt" });
    expect(transcript.events.at(-1)).toMatchObject({ kind: "stdout", text: "U path-249.txt" });
    expect(transcript.truncated).toBe(false);
    expect(transcript.hasMore).toBe(false);
  });

  it("paginates text events in deterministic sequence order without duplicates", async () => {
    const manager = new OperationJobManager({ maxTranscriptPageSize: 137 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      async run(context) {
        for (let index = 0; index < 1_205; index += 1) {
          context.stdout(`Sending path-${index}.txt`);
        }
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");

    const events = [];
    let afterSequence = 0;
    let hasMore = true;
    while (hasMore) {
      const page = manager.getEventTranscript("session-a", created.id, {
        afterSequence,
        limit: 10_000,
      });
      events.push(...page.events);
      expect(page.nextAfterSequence).toBeGreaterThanOrEqual(afterSequence);
      afterSequence = page.nextAfterSequence;
      hasMore = page.hasMore;
    }

    expect(events).toHaveLength(1_205);
    expect(new Set(events.map((event) => event.sequence)).size).toBe(events.length);
    expect(events.map((event) => event.sequence)).toEqual(
      [...events].map((event) => event.sequence).sort((left, right) => left - right),
    );
    expect(events.map((event) => event.text)).toEqual(
      Array.from({ length: 1_205 }, (_, index) => `Sending path-${index}.txt`),
    );
  });

  it("reports explicit count truncation metadata", async () => {
    const manager = new OperationJobManager({
      maxTranscriptEvents: 3,
      maxTranscriptBytes: 1_024,
    });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        for (let index = 0; index < 6; index += 1) context.stdout(`U file-${index}.txt`);
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");

    const page = manager.getEventTranscript("session-a", created.id, { afterSequence: 0 });
    expect(page.events.map((event) => event.text)).toEqual([
      "U file-3.txt",
      "U file-4.txt",
      "U file-5.txt",
    ]);
    expect(page).toMatchObject({
      truncated: true,
      droppedEventCount: 3,
      droppedThroughSequence: 5,
      oldestAvailableSequence: 6,
      latestAvailableSequence: 8,
    });

    const resumed = manager.getEventTranscript("session-a", created.id, {
      afterSequence: page.droppedThroughSequence,
    });
    expect(resumed.truncated).toBe(false);
    expect(resumed.events).toEqual(page.events);
  });

  it("bounds transcript text by UTF-8 bytes and exposes discarded rows", async () => {
    const manager = new OperationJobManager({
      maxTranscriptEvents: 100,
      maxTranscriptBytes: 8,
      maxEventTextLength: 100,
    });
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      async run(context) {
        context.stdout("😀");
        context.stdout("😀");
        context.stdout("ok");
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");

    const page = manager.getEventTranscript("session-a", created.id);
    expect(page.events.map((event) => event.text)).toEqual(["😀", "ok"]);
    expect(page.truncated).toBe(true);
    expect(page.droppedEventCount).toBe(1);
    expect(page.droppedThroughSequence).toBe(3);
  });

  it("marks the active output failed when a job terminates with an error", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        context.stdout("U failing.txt");
        throw new Error("Update stopped.");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.recentEvents.find((event) => event.text === "U failing.txt")).toMatchObject({
      activityState: "failed",
    });
  });

  it("marks a stderr-only diagnostic failed when a job terminates with an error", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        context.stderr("svn: E170013: Unable to connect");
        throw new Error("Update stopped.");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.recentEvents.find((event) => event.text === "svn: E170013: Unable to connect")).toMatchObject({
      activityState: "failed",
    });
  });

  it("keeps completed output successful and marks the later stderr diagnostic failed", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        context.stdout("U completed.txt");
        context.stderr("svn: E155004: Working copy locked");
        throw new Error("Update stopped.");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.recentEvents.find((event) => event.text === "U completed.txt")).toMatchObject({
      activityState: "succeeded",
    });
    expect(failed.recentEvents.find((event) => event.text === "svn: E155004: Working copy locked")).toMatchObject({
      activityState: "failed",
    });
  });

  it("enforces session ownership for lookup and cancellation", () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "owner",
      kind: "status-remote",
      async run() { return undefined; },
    });

    expect(() => manager.get("another-session", created.id)).toThrow(OperationJobNotFoundError);
    expect(() => manager.cancel("another-session", created.id)).toThrow(OperationJobNotFoundError);
    expect(manager.list("another-session")).toEqual([]);
  });

  it("allows only one active write job per session", async () => {
    const manager = new OperationJobManager();
    const first = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });

    expect(() => manager.create({ sessionId: "session-a", kind: "commit", async run() {} }))
      .toThrow(OperationJobConflictError);

    manager.cancel("session-a", first.id);
    await waitForJob(manager, "session-a", first.id, (job) => job.state === "cancelled");
  });

  it("serializes writes that name the same resource and lets independent resources run", async () => {
    // the server's own write mutex is scoped to the working-copy root
    // it resolved, so two jobs on different roots never contend. The job layer
    // has to agree, or an unrelated copy would be refused by a global lock.
    const manager = new OperationJobManager();
    const releases: Array<() => void> = [];
    const hold = (resourceKey: string, kind: string) => manager.create({
      sessionId: "session-a",
      kind,
      resourceKey,
      async run(context) {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const first = hold("C:/work/alpha", "update");
    expect(first.resourceKey).toBe("C:/work/alpha");
    // Same copy: still exactly one write at a time.
    expect(() => hold("C:/work/alpha", "commit")).toThrow(OperationJobConflictError);
    // A different copy is unrelated work and starts immediately.
    const second = hold("C:/work/beta", "commit");
    expect(second.resourceKey).toBe("C:/work/beta");
    expect(manager.list("session-a")).toHaveLength(2);

    manager.cancel("session-a", first.id);
    manager.cancel("session-a", second.id);
    await waitForJob(manager, "session-a", first.id, (job) => job.state === "cancelled");
    await waitForJob(manager, "session-a", second.id, (job) => job.state === "cancelled");
  });

  it("keeps the session itself exclusive when a job names no resource", async () => {
    // A job that cannot name the resource it writes keeps the stricter rule:
    // the session is the fallback key, so nothing becomes concurrent by
    // accident when the caller forgets to declare one.
    const manager = new OperationJobManager();
    const hold = (kind: string) => manager.create({
      sessionId: "session-a",
      kind,
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const first = hold("update");
    expect(first.resourceKey).toBeUndefined();
    expect(() => hold("commit")).toThrow(OperationJobConflictError);
    // A different session is unaffected by the fallback.
    expect(manager.create({ sessionId: "session-b", kind: "update", async run() {} }).sessionId).toBe("session-b");

    manager.cancel("session-a", first.id);
    await waitForJob(manager, "session-a", first.id, (job) => job.state === "cancelled");
  });

  it("reports the declared resource on list and snapshot so state stays per copy", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      resourceKey: "C:/work/alpha",
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    expect(manager.get("session-a", created.id).resourceKey).toBe("C:/work/alpha");
    expect(manager.list("session-a").map((job) => job.resourceKey)).toEqual(["C:/work/alpha"]);

    manager.cancel("session-a", created.id);
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "cancelled");
  });

  it("stays cancelling until aborted work settles and exposes interruption uncertainty", async () => {
    const manager = new OperationJobManager();
    let cleanupFinished = false;
    const created = manager.create({
      sessionId: "session-a",
      kind: "remote-write",
      resultMayBePartialOnInterruption: true,
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            setTimeout(() => {
              cleanupFinished = true;
              resolve();
            }, 20);
          }, { once: true });
        });
        return undefined;
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "running");

    const cancelling = manager.cancel("session-a", created.id);
    expect(cancelling.state).toBe("cancelling");
    expect(cleanupFinished).toBe(false);

    const cancelled = await waitForJob(manager, "session-a", created.id, (job) => job.state === "cancelled");
    expect(cleanupFinished).toBe(true);
    expect(cancelled.resultMayBePartial).toBe(true);
    expect(cancelled.remoteOutcomeNeedsVerification).toBe(true);
    expect(cancelled.cancellable).toBe(false);
  });

  it("preserves a completed SVN result when cancellation arrives during postflight", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      resultMayBePartialOnInterruption: true,
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        context.markOperationCompleted();
        context.stderr("SVN completed, but working-copy identity verification did not.");
        return {
          kind: "update",
          sessionInvalidated: true,
        };
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "running");

    manager.cancel("session-a", created.id);
    const completed = await waitForJob(
      manager,
      "session-a",
      created.id,
      (job) => job.state === "succeeded",
    );

    expect(completed.result).toEqual({
      kind: "update",
      sessionInvalidated: true,
    });
    expect(completed.resultMayBePartial).toBe(false);
    expect(completed.recentEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "stderr",
        activityState: "warning",
      }),
    ]));
  });

  it("marks the active output cancelled when cancellation settles", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        context.stdout("U interrupted.txt");
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      },
    });
    await waitForJob(
      manager,
      "session-a",
      created.id,
      (job) => job.recentEvents.some((event) => event.text === "U interrupted.txt"),
    );

    manager.cancel("session-a", created.id);
    const cancelled = await waitForJob(manager, "session-a", created.id, (job) => job.state === "cancelled");
    expect(cancelled.recentEvents.find((event) => event.text === "U interrupted.txt")).toMatchObject({
      activityState: "cancelled",
    });
  });

  it("expires terminal jobs after the configured TTL", async () => {
    let now = 1_000;
    const manager = new OperationJobManager({ terminalTtlMs: 50, now: () => now });
    const created = manager.create({ sessionId: "session-a", kind: "update", async run() { return "done"; } });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "succeeded");

    now += 51;
    expect(() => manager.get("session-a", created.id)).toThrow(OperationJobNotFoundError);
    expect(() => manager.getEventTranscript("session-a", created.id)).toThrow(OperationJobNotFoundError);
    expect(manager.list("session-a")).toEqual([]);
  });

  it("evicts the globally oldest terminal job when the count budget is exceeded", async () => {
    let now = 1_000;
    const manager = new OperationJobManager({
      maxTerminalJobs: 2,
      terminalTtlMs: 60_000,
      now: () => now,
    });
    const oldest = await completeJob(manager, "session-a", "update", "oldest transcript");
    now += 1;
    const middle = await completeJob(manager, "session-b", "switch", "middle transcript");
    now += 1;
    const newest = await completeJob(manager, "session-c", "commit", "newest transcript");

    expect(() => manager.get("session-a", oldest.id)).toThrow(OperationJobNotFoundError);
    expect(() => manager.getEventTranscript("session-a", oldest.id)).toThrow(OperationJobNotFoundError);
    expect(manager.list("session-a")).toEqual([]);
    expect(manager.list("session-b").map((job) => job.id)).toEqual([middle.id]);
    expect(manager.list("session-c").map((job) => job.id)).toEqual([newest.id]);
    expect(manager.get("session-c", newest.id).state).toBe("succeeded");
  });

  it("uses map insertion order as the stable tie-breaker for terminal eviction", async () => {
    const manager = new OperationJobManager({
      maxTerminalJobs: 2,
      terminalTtlMs: 60_000,
      now: () => 1_000,
    });
    const first = await completeJob(manager, "session-a", "update");
    const second = await completeJob(manager, "session-b", "switch");
    const third = await completeJob(manager, "session-c", "commit");

    expect(() => manager.get("session-a", first.id)).toThrow(OperationJobNotFoundError);
    expect(manager.get("session-b", second.id).state).toBe("succeeded");
    expect(manager.get("session-c", third.id).state).toBe("succeeded");
  });

  it("bounds aggregate terminal transcript bytes while retaining the newest terminal job", async () => {
    const manager = new OperationJobManager({
      maxTerminalJobs: 10,
      maxTranscriptBytes: 64,
      maxTerminalTranscriptBytes: 1,
    });
    const oldest = await completeJob(manager, "session-a", "update", "a".repeat(40));
    const newest = await completeJob(manager, "session-b", "switch", "b".repeat(40));

    expect(() => manager.get("session-a", oldest.id)).toThrow(OperationJobNotFoundError);
    expect(manager.get("session-b", newest.id).state).toBe("succeeded");
    expect(manager.getEventTranscript("session-b", newest.id).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "message", text: "b".repeat(40) }),
    ]));
  });

  it("never evicts an active job and releases its runtime references after it finishes", async () => {
    let now = 1_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new OperationJobManager({
      maxTerminalJobs: 0,
      terminalTtlMs: 60_000,
      now: () => now,
    });
    const oldest = await completeJob(manager, "session-old", "update");
    now += 1;
    const active = manager.create({
      sessionId: "session-active",
      kind: "switch",
      async run() {
        await gate;
        return { kind: "switch" };
      },
    });
    await waitForJob(manager, "session-active", active.id, (job) => job.state === "running");
    const storedJobs = (
      manager as unknown as { jobs: Map<string, Record<string, unknown>> }
    ).jobs;
    expect(storedJobs.get(active.id)).not.toHaveProperty("run");
    expect(storedJobs.get(active.id)?.controller).toBeInstanceOf(AbortController);

    now += 1;
    const newestTerminal = await completeJob(manager, "session-new", "commit");
    expect(() => manager.get("session-old", oldest.id)).toThrow(OperationJobNotFoundError);
    expect(manager.get("session-active", active.id).state).toBe("running");
    expect(manager.get("session-new", newestTerminal.id).state).toBe("succeeded");

    now += 1;
    release();
    const finishedActive = await waitForJob(
      manager,
      "session-active",
      active.id,
      (job) => job.state === "succeeded",
    );
    expect(finishedActive.state).toBe("succeeded");
    expect(() => manager.get("session-new", newestTerminal.id)).toThrow(OperationJobNotFoundError);
    expect(storedJobs.get(active.id)).not.toHaveProperty("run");
    expect(storedJobs.get(active.id)).not.toHaveProperty("controller");
    expect(storedJobs.get(active.id)).not.toHaveProperty("completion");
    expect(storedJobs.get(active.id)).not.toHaveProperty("resolveCompletion");
  });

  it("classifies authentication failures without exposing password-like values", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "switch",
      async run() {
        throw new Error("svn: E170001: Authentication failed; password=not-a-real-secret");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBe("SVN_AUTH_REQUIRED");
    expect(failed.error).toContain("password=[redacted]");
    expect(failed.error).not.toContain("not-a-real-secret");
  });

  it("bounds retained ordinary errors consistently across get, list, and terminal progress", async () => {
    const tailMarker = "ORDINARY_ERROR_TAIL_MUST_NOT_ESCAPE";
    const manager = new OperationJobManager({ maxEventTextLength: 48 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run() {
        throw new Error(`Ordinary SVN failure ${"detail ".repeat(50)}${tailMarker}`);
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    const listed = manager.list("session-a").find((job) => job.id === created.id);

    expect(failed.error).toHaveLength(48);
    expect(failed.error?.endsWith("…")).toBe(true);
    expect(failed.progress.message).toBe(failed.error);
    expect(listed?.error).toBe(failed.error);
    expect(listed?.progress.message).toBe(failed.error);
    expect(JSON.stringify({ failed, listed })).not.toContain(tailMarker);
  });

  it("classifies a full authentication error before bounding and redacts its secret", async () => {
    const fakeSecret = "fake-secret-that-must-not-escape";
    const tailMarker = "AUTHENTICATION_ERROR_TAIL_MUST_NOT_ESCAPE";
    const manager = new OperationJobManager({ maxEventTextLength: 48 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "switch",
      async run() {
        throw new Error(
          `password=${fakeSecret}\n${"repository detail ".repeat(50)}Authentication failed ${tailMarker}`,
        );
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    const listed = manager.list("session-a").find((job) => job.id === created.id);
    const serialized = JSON.stringify({ failed, listed });

    expect(failed.errorCode).toBe("SVN_AUTH_REQUIRED");
    expect(failed.error).toHaveLength(48);
    expect(failed.error).toContain("password=[redacted]");
    expect(failed.error?.endsWith("…")).toBe(true);
    expect(failed.progress.message).toBe(failed.error);
    expect(listed?.errorCode).toBe("SVN_AUTH_REQUIRED");
    expect(serialized).not.toContain(fakeSecret);
    expect(serialized).not.toContain(tailMarker);
  });

  it("bounds an error retained from an interrupted run", async () => {
    const tailMarker = "INTERRUPTED_ERROR_TAIL_MUST_NOT_ESCAPE";
    const manager = new OperationJobManager({ maxEventTextLength: 40 });
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      resultMayBePartialOnInterruption: true,
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error(`Interrupted SVN failure ${"detail ".repeat(50)}${tailMarker}`);
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "running");

    manager.cancel("session-a", created.id);
    const cancelled = await waitForJob(manager, "session-a", created.id, (job) => job.state === "cancelled");
    const listed = manager.list("session-a").find((job) => job.id === created.id);

    expect(cancelled.error).toHaveLength(40);
    expect(cancelled.error?.endsWith("…")).toBe(true);
    expect(cancelled.progress.message.length).toBeLessThanOrEqual(40);
    expect(cancelled.resultMayBePartial).toBe(true);
    expect(listed?.error).toBe(cancelled.error);
    expect(listed?.progress.message).toBe(cancelled.progress.message);
    expect(JSON.stringify({ cancelled, listed })).not.toContain(tailMarker);
  });

  it("redacts the complete password field even when a defensive error contains spaces", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "checkout",
      async run() {
        throw new Error("password=fake phrase with spaces\nSVN authentication failed");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBe("SVN_AUTH_REQUIRED");
    expect(failed.error).toContain("password=[redacted]");
    expect(failed.error).not.toContain("fake phrase");
    expect(failed.error).not.toContain("with spaces");
  });

  it("treats an out-of-date commit rejection as a known failure instead of an unverified outcome", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      resultMayBePartialOnInterruption: true,
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error("svn: E155011: Commit failed (details follow):\nsvn: E155011: File 'C:\\wc\\src\\main.c' is out of date\nsvn: E160028: File '/trunk/src/main.c' is out of date");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBe("SVN_OUT_OF_DATE");
    expect(failed.remoteOutcomeNeedsVerification).toBe(false);
    expect(failed.resultMayBePartial).toBe(false);
  });

  it.each([
    ["text", "svn: E155015: Commit failed (details follow):\nsvn: E155015: Aborting commit: 'C:\\wc\\a.txt' remains in conflict"],
    ["tree", "Aborting commit: 'C:\\wc\\dir' remains in tree-conflict"],
  ])("treats a commit aborted on a %s conflict as known unwritten", async (_label, failure) => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      resultMayBePartialOnInterruption: true,
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error(failure);
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBe("SVN_COMMIT_CONFLICTED");
    expect(failed.remoteOutcomeNeedsVerification).toBe(false);
    expect(failed.resultMayBePartial).toBe(false);
  });

  it("prefers a native conflict rejection over a credential-looking path", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error("svn: E155015: Aborting commit: 'C:\\wc\\authorization.txt' remains in conflict");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBe("SVN_COMMIT_CONFLICTED");
  });

  it.each([
    ["update", "svn: E155011: File 'C:\\wc\\a.txt' is out of date"],
    ["update", "svn: E155015: Aborting commit: 'C:\\wc\\a.txt' remains in conflict"],
    ["branch", "svn: E160024: resource out of date; try updating"],
  ])("does not classify a %s failure as a known commit rejection", async (kind, failure) => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind,
      resultMayBePartialOnInterruption: true,
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error(failure);
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBeUndefined();
    expect(failed.remoteOutcomeNeedsVerification).toBe(true);
    expect(failed.resultMayBePartial).toBe(true);
  });

  it("does not trust a bare 'is out of date' sentence without a native code", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error("post-commit hook: mirror is out of date");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBeUndefined();
    expect(failed.remoteOutcomeNeedsVerification).toBe(true);
  });

  it("keeps an unknown commit failure flagged for remote verification", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "commit",
      remoteOutcomeNeedsVerificationOnInterruption: true,
      async run() {
        throw new Error("svn: E175012: Connection timed out");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBeUndefined();
    expect(failed.remoteOutcomeNeedsVerification).toBe(true);
  });

  it("does not misclassify credential-scope safety rejections as authentication failures", async () => {
    const manager = new OperationJobManager();
    const created = manager.create({
      sessionId: "session-a",
      kind: "switch",
      async run() {
        throw new Error("Session credentials are scoped to one repository; clear credentials or ignore Externals.");
      },
    });

    const failed = await waitForJob(manager, "session-a", created.id, (job) => job.state === "failed");
    expect(failed.errorCode).toBeUndefined();
    expect(failed.error).toContain("scoped to one repository");
  });

  it("stops accepting work and waits for aborted runs to finish during shutdown", async () => {
    const manager = new OperationJobManager();
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        observedSignal = context.signal;
        await cleanup;
        return { revision: 2 };
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "running");

    let shutdownSettled = false;
    const shutdown = manager.shutdown();
    void shutdown.then(() => {
      shutdownSettled = true;
    });

    expect(manager.shutdown()).toBe(shutdown);
    expect(observedSignal?.aborted).toBe(true);
    expect(shutdownSettled).toBe(false);
    expect(() => manager.create({
      sessionId: "session-b",
      kind: "status",
      async run() {
        return undefined;
      },
    })).toThrow(OperationJobUnavailableError);

    releaseCleanup();
    await shutdown;

    expect(shutdownSettled).toBe(true);
    expect(manager.get("session-a", created.id).state).toBe("cancelled");

    manager.resume();
    const restarted = manager.create({
      sessionId: "session-b",
      kind: "status",
      async run() {
        return { ok: true };
      },
    });
    await expect(
      waitForJob(manager, "session-b", restarted.id, (job) => job.state === "succeeded"),
    ).resolves.toMatchObject({ result: { ok: true } });
  });

  it("settles queued jobs during shutdown even before their scheduler callback runs", async () => {
    let scheduled: (() => void) | undefined;
    const manager = new OperationJobManager({
      schedule(task) {
        scheduled = task;
      },
    });
    const run = vi.fn(async () => undefined);
    const created = manager.create({ sessionId: "session-a", kind: "update", run });
    expect(manager.cancel("session-a", created.id).state).toBe("cancelling");

    await manager.shutdown();

    expect(manager.get("session-a", created.id)).toMatchObject({
      state: "cancelled",
      cancellable: false,
    });
    expect(run).not.toHaveBeenCalled();
    scheduled?.();
    expect(run).not.toHaveBeenCalled();
  });

  it("aborts and hides jobs when their session is cleared", async () => {
    const manager = new OperationJobManager();
    let aborted = false;
    const created = manager.create({
      sessionId: "session-a",
      kind: "update",
      async run(context) {
        await new Promise<void>((resolve) => {
          context.signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          }, { once: true });
        });
      },
    });
    await waitForJob(manager, "session-a", created.id, (job) => job.state === "running");

    manager.clearSession("session-a");

    expect(aborted).toBe(true);
    expect(manager.list("session-a")).toEqual([]);
    expect(() => manager.get("session-a", created.id)).toThrow(OperationJobNotFoundError);
    expect(() => manager.getEventTranscript("session-a", created.id)).toThrow(OperationJobNotFoundError);
  });
});
