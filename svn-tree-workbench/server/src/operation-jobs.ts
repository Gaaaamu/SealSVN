import { randomUUID } from "node:crypto";
import { invalidateLocalStatusScans } from "./local-status-scan.js";

export type OperationJobState =
  | "queued"
  | "running"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "cancelled";

export type OperationJobEventKind = "state" | "stdout" | "stderr" | "message";
export type OperationJobErrorCode = "SVN_AUTH_REQUIRED" | "SVN_OUT_OF_DATE" | "SVN_COMMIT_CONFLICTED";
export type OperationJobActivityState = "running" | "succeeded" | "warning" | "failed" | "cancelled";

export interface OperationJobEvent {
  sequence: number;
  at: string;
  kind: OperationJobEventKind;
  state?: OperationJobState;
  activityState?: OperationJobActivityState;
  text?: string;
}

export interface OperationJobContext {
  signal: AbortSignal;
  stdout(line: string): void;
  stderr(line: string): void;
  message(text: string): void;
  report(update: Partial<OperationJobProgress> & Pick<OperationJobProgress, "phase" | "message">): void;
  /**
   * Marks the external SVN mutation as complete. A cancellation requested
   * after this point cannot undo that mutation, so the eventual result or
   * postflight failure must win over the generic cancelled terminal state.
   */
  markOperationCompleted(): void;
}

export interface OperationJobProgress {
  phase: string;
  message: string;
  processedItems: number;
  currentPath?: string;
}

export interface OperationJobDefinition<TResult> {
  sessionId: string;
  kind: string;
  /**
   * the local resource this job writes, normally the working-copy
   * root the server resolved for the approved preview.
   *
   * The guard below serializes jobs that name the same resource and lets jobs
   * on different resources run, which is exactly what the service's own
   * `withResourceWrite` mutex does. A job that cannot name its resource keeps
   * the stricter session-wide rule, so nothing becomes concurrent by accident.
   */
  resourceKey?: string;
  /** The preview that authorized this job, when the job executes a confirmed write preview. */
  planId?: string;
  /** A short user-facing noun for generic progress messages. */
  subject?: string;
  run(context: OperationJobContext): Promise<TResult>;
  resultMayBePartialOnInterruption?: boolean;
  remoteOutcomeNeedsVerificationOnInterruption?: boolean;
}

export interface OperationJobSnapshot<TResult = unknown> {
  id: string;
  sessionId: string;
  kind: string;
  /** The resource this job writes, echoed so state stays attributable per copy. */
  resourceKey?: string;
  /** The preview that authorized this job, when the job executes a confirmed write preview. */
  planId?: string;
  state: OperationJobState;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  cancellable: boolean;
  progress: OperationJobProgress;
  recentEvents: OperationJobEvent[];
  result?: TResult;
  error?: string;
  errorCode?: OperationJobErrorCode;
  resultMayBePartial: boolean;
  remoteOutcomeNeedsVerification: boolean;
}

export interface OperationJobEventTranscriptOptions {
  /**
   * Return text events whose sequence is strictly greater than this cursor.
   * The cursor is stable for the lifetime of the job.
   */
  afterSequence?: number;
  limit?: number;
}

export interface OperationJobEventTranscriptPage {
  events: OperationJobEvent[];
  requestedAfterSequence: number;
  nextAfterSequence: number;
  hasMore: boolean;
  /**
   * True when one or more events after the requested cursor were already
   * discarded by the transcript bounds.
   */
  truncated: boolean;
  droppedEventCount: number;
  droppedThroughSequence: number;
  oldestAvailableSequence: number | null;
  latestAvailableSequence: number | null;
}

export interface OperationJobManagerOptions {
  maxRecentEvents?: number;
  maxEventTextLength?: number;
  maxTranscriptEvents?: number;
  /**
   * Maximum aggregate UTF-8 bytes of retained event text. Count and byte
   * bounds are both enforced, so object overhead remains bounded as well.
   */
  maxTranscriptBytes?: number;
  maxTranscriptPageSize?: number;
  terminalTtlMs?: number;
  maxTerminalJobs?: number;
  maxTerminalTranscriptBytes?: number;
  now?: () => number;
  schedule?: (task: () => void) => void;
}

export class OperationJobNotFoundError extends Error {
  constructor() {
    super("Operation job was not found for this session.");
    this.name = "OperationJobNotFoundError";
  }
}

export class OperationJobConflictError extends Error {
  constructor() {
    super("Another SVN write job is already active for the same working copy.");
    this.name = "OperationJobConflictError";
  }
}

export class OperationJobUnavailableError extends Error {
  constructor() {
    super("SVN operation jobs are unavailable while the workbench is shutting down.");
    this.name = "OperationJobUnavailableError";
  }
}

interface StoredJob<TResult> extends OperationJobSnapshot<TResult> {
  controller?: AbortController;
  run?: OperationJobDefinition<TResult>["run"];
  completion?: Promise<void>;
  resolveCompletion?: () => void;
  partialOnInterruption: boolean;
  verifyRemoteOnInterruption: boolean;
  subject: string;
  operationCompleted: boolean;
  nextSequence: number;
  transcriptEvents: StoredTranscriptEvent[];
  transcriptTextBytes: number;
  transcriptDroppedEventCount: number;
  transcriptDroppedThroughSequence: number;
  finishedAtMs?: number;
}

interface StoredTranscriptEvent {
  event: OperationJobEvent;
  textBytes: number;
}

const TERMINAL_STATES = new Set<OperationJobState>(["succeeded", "failed", "cancelled"]);

/**
 * the concurrency key of one job.
 *
 * A job that names the resource it writes contends only with jobs on the same
 * resource. One that cannot name it falls back to its session, which keeps the
 * stricter guarantee rather than silently allowing two unknown writes at once.
 */
function jobResourceKey(job: Pick<OperationJobDefinition<unknown>, "sessionId" | "resourceKey">): string {
  return job.resourceKey === undefined ? `session:${job.sessionId}` : `resource:${job.resourceKey}`;
}

function isPlainObject(value: unknown): value is Record<PropertyKey, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function compactOperationJobResult(result: unknown): unknown {
  if (!isPlainObject(result) || !Object.prototype.hasOwnProperty.call(result, "output")) {
    return result;
  }
  if (typeof result.output !== "string") return result;

  const descriptors = Object.getOwnPropertyDescriptors(result);
  delete descriptors.output;
  return Object.defineProperties(Object.create(Object.getPrototypeOf(result)), descriptors);
}

/**
 * A commit that SVN refused before any revision could exist. Only commit jobs
 * qualify: the same codes from Update, Switch or Merge say nothing about a
 * repository write. Native error codes are the authority; the one text form
 * kept is SVN's own unambiguous wording for the same refusal.
 */
function knownCommitRejection(kind: string, rawMessage: string): OperationJobErrorCode | undefined {
  if (kind !== "commit") return undefined;
  // The client harvests commit items locally and aborts on a conflicted node
  // before it opens a repository transaction.
  if (/\bE155015\b|\bAborting commit: '.*' remains in (?:tree-)?conflict\b/i.test(rawMessage)) {
    return "SVN_COMMIT_CONFLICTED";
  }
  // The repository rejected the transaction as out of date: nothing was
  // written, and the next step is an Update.
  if (/\bE(?:155011|160024|160028|170004)\b|\bout of date; try updating\b/i.test(rawMessage)) {
    return "SVN_OUT_OF_DATE";
  }
  return undefined;
}

function errorDetails(error: unknown, kind: string): { message: string; errorCode?: OperationJobErrorCode } {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage
    .replace(/(password\s*[=:]\s*)[^\r\n]*/gi, "$1[redacted]")
    .replace(/(--password(?:-from-stdin)?\s+)\S+/gi, "$1[redacted]")
    .replace(/:\/\/([^:/@\s]+):([^@\s]+)@/g, "://$1:[redacted]@");
  // A native rejection code is more specific than the loose credential text
  // match below, which could otherwise fire on a path such as "authors.txt".
  const rejection = knownCommitRejection(kind, rawMessage);
  if (rejection) return { message, errorCode: rejection };
  const authenticationFailure = /auth(?:entication|orization)|E170001|E215004|\bcredentials?\s+(?:are\s+)?required\b|\brequires?\s+(?:SVN\s+)?credentials?\b/i.test(rawMessage);
  if (authenticationFailure) {
    return { message, errorCode: "SVN_AUTH_REQUIRED" };
  }
  return { message };
}

/** Failures that prove the repository was not written. */
const KNOWN_UNWRITTEN_ERROR_CODES = new Set<OperationJobErrorCode>(["SVN_OUT_OF_DATE", "SVN_COMMIT_CONFLICTED"]);

export class OperationJobManager {
  private readonly jobs = new Map<string, StoredJob<unknown>>();
  private readonly pendingCompletions = new Set<Promise<void>>();
  private readonly maxRecentEvents: number;
  private readonly maxEventTextLength: number;
  private readonly maxTranscriptEvents: number;
  private readonly maxTranscriptBytes: number;
  private readonly maxTranscriptPageSize: number;
  private readonly terminalTtlMs: number;
  private readonly maxTerminalJobs: number;
  private readonly maxTerminalTranscriptBytes: number;
  private readonly now: () => number;
  private readonly schedule: (task: () => void) => void;
  private accepting = true;
  private shutdownPromise: Promise<void> | undefined;

  constructor(options: OperationJobManagerOptions = {}) {
    this.maxRecentEvents = Math.max(1, options.maxRecentEvents ?? 100);
    this.maxEventTextLength = Math.max(1, options.maxEventTextLength ?? 16_384);
    this.maxTranscriptEvents = Math.max(1, options.maxTranscriptEvents ?? 10_000);
    this.maxTranscriptBytes = Math.max(1, options.maxTranscriptBytes ?? 16 * 1024 * 1024);
    this.maxTranscriptPageSize = Math.max(1, options.maxTranscriptPageSize ?? 1_000);
    this.terminalTtlMs = Math.max(1, options.terminalTtlMs ?? 15 * 60_000);
    this.maxTerminalJobs = this.positiveInteger(options.maxTerminalJobs, 64);
    this.maxTerminalTranscriptBytes = Math.max(
      this.maxTranscriptBytes,
      this.positiveInteger(options.maxTerminalTranscriptBytes, 64 * 1024 * 1024),
    );
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? queueMicrotask;
  }

  create<TResult>(definition: OperationJobDefinition<TResult>): OperationJobSnapshot<TResult> {
    this.prune();
    if (!this.accepting) throw new OperationJobUnavailableError();
    const resource = jobResourceKey(definition);
    if ([...this.jobs.values()].some((job) => (
      !TERMINAL_STATES.has(job.state) && jobResourceKey(job) === resource
    ))) {
      throw new OperationJobConflictError();
    }
    const now = this.now();
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    const job: StoredJob<TResult> = {
      id: randomUUID(),
      sessionId: definition.sessionId,
      kind: definition.kind,
      ...(definition.resourceKey === undefined ? {} : { resourceKey: definition.resourceKey }),
      ...(definition.planId !== undefined ? { planId: definition.planId } : {}),
      state: "queued",
      createdAt: new Date(now).toISOString(),
      cancellable: true,
      progress: this.boundProgress({ phase: "queued", message: "Waiting to start.", processedItems: 0 }),
      recentEvents: [],
      resultMayBePartial: false,
      remoteOutcomeNeedsVerification: false,
      controller: new AbortController(),
      run: definition.run,
      completion,
      resolveCompletion,
      partialOnInterruption: definition.resultMayBePartialOnInterruption ?? false,
      verifyRemoteOnInterruption: definition.remoteOutcomeNeedsVerificationOnInterruption ?? false,
      subject: definition.subject ?? "SVN operation",
      operationCompleted: false,
      nextSequence: 1,
      transcriptEvents: [],
      transcriptTextBytes: 0,
      transcriptDroppedEventCount: 0,
      transcriptDroppedThroughSequence: 0,
    };
    this.append(job, "state", undefined, "queued");
    this.jobs.set(job.id, job as StoredJob<unknown>);
    this.pendingCompletions.add(completion);
    void completion.then(() => this.pendingCompletions.delete(completion));
    this.schedule(() => void this.execute(job));
    return this.snapshot(job);
  }

  get<TResult = unknown>(sessionId: string, jobId: string): OperationJobSnapshot<TResult> {
    this.prune();
    return this.snapshot(this.owned<TResult>(sessionId, jobId));
  }

  getEventTranscript(
    sessionId: string,
    jobId: string,
    options: OperationJobEventTranscriptOptions = {},
  ): OperationJobEventTranscriptPage {
    this.prune();
    const job = this.owned(sessionId, jobId);
    const requestedAfterSequence = this.nonNegativeInteger(options.afterSequence, 0);
    const requestedLimit = this.positiveInteger(options.limit, this.maxTranscriptPageSize);
    const limit = Math.min(requestedLimit, this.maxTranscriptPageSize);
    const matching = job.transcriptEvents.filter(({ event }) => event.sequence > requestedAfterSequence);
    const page = matching.slice(0, limit);
    const events = page.map(({ event }) => ({ ...event }));
    const nextAfterSequence = events.at(-1)?.sequence ?? requestedAfterSequence;
    const firstAvailable = job.transcriptEvents[0]?.event.sequence ?? null;
    const lastAvailable = job.transcriptEvents.at(-1)?.event.sequence ?? null;

    return {
      events,
      requestedAfterSequence,
      nextAfterSequence,
      hasMore: matching.length > page.length,
      truncated: requestedAfterSequence < job.transcriptDroppedThroughSequence,
      droppedEventCount: job.transcriptDroppedEventCount,
      droppedThroughSequence: job.transcriptDroppedThroughSequence,
      oldestAvailableSequence: firstAvailable,
      latestAvailableSequence: lastAvailable,
    };
  }

  list(sessionId: string): OperationJobSnapshot[] {
    this.prune();
    return [...this.jobs.values()]
      .filter((job) => job.sessionId === sessionId)
      .map((job) => this.snapshot(job));
  }

  hasActive(sessionId: string): boolean {
    this.prune();
    return [...this.jobs.values()].some(
      (job) => job.sessionId === sessionId && !TERMINAL_STATES.has(job.state),
    );
  }

  hasAnyActive(): boolean {
    return [...this.jobs.values()].some((job) => !TERMINAL_STATES.has(job.state));
  }

  cancel(sessionId: string, jobId: string): OperationJobSnapshot {
    this.prune();
    const job = this.owned(sessionId, jobId);
    if (job.state === "queued" || job.state === "running") {
      this.transition(job, "cancelling");
      job.progress = this.boundProgress({
        ...job.progress,
        phase: "cancelling",
        message: `Stopping ${job.subject} safely…`,
      });
      job.controller?.abort();
    }
    return this.snapshot(job);
  }

  clearSession(sessionId: string): void {
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId) continue;
      if (!TERMINAL_STATES.has(job.state)) {
        const neverStarted = job.startedAt === undefined;
        if (job.state !== "cancelling") this.transition(job, "cancelling");
        job.controller?.abort();
        if (neverStarted) this.finishInterrupted(job, "cancelled");
      }
      this.jobs.delete(job.id);
    }
  }

  /**
   * Stops accepting new jobs, cancels every queued/running job, and resolves
   * only after each underlying run has actually settled. This makes it safe
   * for the HTTP host to dispose sessions and credential leases afterwards.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.accepting = false;
    for (const job of this.jobs.values()) {
      if (TERMINAL_STATES.has(job.state)) continue;
      const neverStarted = job.startedAt === undefined;
      if (job.state !== "cancelling") this.transition(job, "cancelling");
      job.progress = this.boundProgress({
        ...job.progress,
        phase: "cancelling",
        message: `Stopping ${job.subject} safely…`,
      });
      job.controller?.abort();
      if (neverStarted) this.finishInterrupted(job, "cancelled");
    }
    const pending = [...this.pendingCompletions];
    this.shutdownPromise = Promise.all(pending).then(() => undefined);
    return this.shutdownPromise;
  }

  /**
   * Re-enables a fully settled manager when the same local server instance is
   * started again after close().
   */
  resume(): void {
    if (this.pendingCompletions.size > 0) {
      throw new Error("SVN operation jobs cannot resume before shutdown has settled.");
    }
    this.accepting = true;
    this.shutdownPromise = undefined;
  }

  private async execute<TResult>(job: StoredJob<TResult>): Promise<void> {
    if (TERMINAL_STATES.has(job.state)) return;
    if (job.state === "cancelling") {
      this.finishInterrupted(job, "cancelled");
      return;
    }
    const run = job.run;
    const controller = job.controller;
    delete job.run;
    if (!run || !controller) {
      job.error = this.boundOutwardText("SVN operation job runtime was unavailable.");
      this.finish(job, "failed");
      return;
    }
    this.transition(job, "running");
    job.progress = this.boundProgress({
      phase: "starting",
      message: `Starting ${job.subject}.`,
      processedItems: 0,
    });
    job.startedAt = new Date(this.now()).toISOString();
    const context: OperationJobContext = {
      signal: controller.signal,
      stdout: (line) => {
        this.settleRunningActivity(job, "succeeded");
        job.progress = this.boundProgress({
          ...job.progress,
          message: line,
          currentPath: line,
          processedItems: job.progress.processedItems + 1,
        });
        this.append(job, "stdout", line, undefined, "running");
      },
      stderr: (line) => {
        job.progress = this.boundProgress({ ...job.progress, message: line });
        this.append(job, "stderr", line, undefined, "warning");
      },
      message: (text) => {
        job.progress = this.boundProgress({ ...job.progress, message: text });
        this.append(job, "message", text);
      },
      report: (update) => {
        job.progress = this.boundProgress({
          ...job.progress,
          ...update,
          phase: this.boundOutwardText(update.phase),
        });
        this.append(job, "message", update.message);
      },
      markOperationCompleted: () => {
        job.operationCompleted = true;
        job.cancellable = false;
      },
    };
    // A job may change the working copy: status scans started before it, or
    // while it runs, must not be shared with requests made after it.
    invalidateLocalStatusScans();
    try {
      const result = await run(context);
      if (controller.signal.aborted && !job.operationCompleted) {
        this.finishInterrupted(job, "cancelled");
        return;
      }
      job.result = compactOperationJobResult(result) as TResult;
      this.finish(job, "succeeded");
    } catch (error) {
      const details = errorDetails(error, job.kind);
      if (controller.signal.aborted && !job.operationCompleted) {
        this.finishInterrupted(job, "cancelled", details.message);
        return;
      }
      job.error = this.boundOutwardText(details.message);
      if (details.errorCode !== undefined) job.errorCode = details.errorCode;
      if (details.errorCode === undefined || !KNOWN_UNWRITTEN_ERROR_CODES.has(details.errorCode)) this.applyInterruptionFlags(job);
      this.finish(job, "failed");
    }
  }

  private finishInterrupted(job: StoredJob<unknown>, state: "cancelled", error?: string): void {
    if (error) job.error = this.boundOutwardText(error);
    this.applyInterruptionFlags(job);
    this.finish(job, state);
  }

  private applyInterruptionFlags(job: StoredJob<unknown>): void {
    job.resultMayBePartial = job.partialOnInterruption;
    job.remoteOutcomeNeedsVerification = job.verifyRemoteOnInterruption;
  }

  private finish(job: StoredJob<unknown>, state: "succeeded" | "failed" | "cancelled"): void {
    if (TERMINAL_STATES.has(job.state)) return;
    invalidateLocalStatusScans();
    job.cancellable = false;
    job.finishedAtMs = this.now();
    job.finishedAt = new Date(job.finishedAtMs).toISOString();
    this.settleTerminalActivity(job, state);
    job.progress = this.boundProgress({
      ...job.progress,
      phase: state,
      message: state === "succeeded"
        ? `${job.subject} completed.`
        : state === "cancelled"
          ? `${job.subject} was cancelled${job.partialOnInterruption ? "; the working copy may be partially changed." : "."}`
          : job.error ?? `${job.subject} failed.`,
    });
    this.transition(job, state);
    job.resolveCompletion?.();
    delete job.run;
    delete job.controller;
    delete job.completion;
    delete job.resolveCompletion;
    this.prune(job.finishedAtMs);
  }

  private transition(job: StoredJob<unknown>, state: OperationJobState): void {
    job.state = state;
    this.append(job, "state", undefined, state);
  }

  private settleRunningActivity(
    job: StoredJob<unknown>,
    state: Extract<OperationJobActivityState, "succeeded" | "failed" | "cancelled">,
  ): void {
    for (let index = job.recentEvents.length - 1; index >= 0; index -= 1) {
      const activity = job.recentEvents[index];
      if (activity?.activityState !== "running") continue;
      activity.activityState = state;
      return;
    }
  }

  private settleTerminalActivity(
    job: StoredJob<unknown>,
    state: Extract<OperationJobActivityState, "succeeded" | "failed" | "cancelled">,
  ): void {
    if (state !== "failed") {
      this.settleRunningActivity(job, state);
      return;
    }

    for (let index = job.recentEvents.length - 1; index >= 0; index -= 1) {
      const activity = job.recentEvents[index];
      if (activity?.activityState !== "running" && activity?.activityState !== "warning") continue;
      activity.activityState = "failed";
      this.settleRunningActivity(job, "succeeded");
      return;
    }
  }

  private append(
    job: StoredJob<unknown>,
    kind: OperationJobEventKind,
    text?: string,
    state?: OperationJobState,
    activityState?: OperationJobActivityState,
  ): void {
    const event: OperationJobEvent = { sequence: job.nextSequence++, at: new Date(this.now()).toISOString(), kind };
    if (text !== undefined) {
      event.text = this.boundOutwardText(text);
    }
    if (state !== undefined) event.state = state;
    if (activityState !== undefined) event.activityState = activityState;
    job.recentEvents.push(event);
    if (job.recentEvents.length > this.maxRecentEvents) {
      job.recentEvents.splice(0, job.recentEvents.length - this.maxRecentEvents);
    }
    if (event.text !== undefined) {
      const stored = { event, textBytes: Buffer.byteLength(event.text, "utf8") };
      job.transcriptEvents.push(stored);
      job.transcriptTextBytes += stored.textBytes;
      while (
        job.transcriptEvents.length > this.maxTranscriptEvents
        || job.transcriptTextBytes > this.maxTranscriptBytes
      ) {
        const dropped = job.transcriptEvents.shift();
        if (!dropped) break;
        job.transcriptTextBytes -= dropped.textBytes;
        job.transcriptDroppedEventCount += 1;
        job.transcriptDroppedThroughSequence = dropped.event.sequence;
      }
    }
  }

  private nonNegativeInteger(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.floor(value));
  }

  private positiveInteger(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.floor(value));
  }

  private boundOutwardText(text: string): string {
    return text.length > this.maxEventTextLength
      ? `${text.slice(0, this.maxEventTextLength - 1)}…`
      : text;
  }

  private boundProgress(progress: OperationJobProgress): OperationJobProgress {
    const bounded: OperationJobProgress = {
      phase: progress.phase,
      message: this.boundOutwardText(progress.message),
      processedItems: progress.processedItems,
    };
    if (progress.currentPath !== undefined) {
      bounded.currentPath = this.boundOutwardText(progress.currentPath);
    }
    return bounded;
  }

  private owned<TResult>(sessionId: string, jobId: string): StoredJob<TResult> {
    const job = this.jobs.get(jobId);
    if (!job || job.sessionId !== sessionId) throw new OperationJobNotFoundError();
    return job as StoredJob<TResult>;
  }

  private snapshot<TResult>(job: StoredJob<TResult>): OperationJobSnapshot<TResult> {
    const snapshot: OperationJobSnapshot<TResult> = {
      id: job.id,
      sessionId: job.sessionId,
      kind: job.kind,
      state: job.state,
      createdAt: job.createdAt,
      cancellable: job.cancellable,
      progress: { ...job.progress },
      recentEvents: job.recentEvents.map((event) => ({ ...event })),
      resultMayBePartial: job.resultMayBePartial,
      remoteOutcomeNeedsVerification: job.remoteOutcomeNeedsVerification,
    };
    if (job.startedAt !== undefined) snapshot.startedAt = job.startedAt;
    if (job.resourceKey !== undefined) snapshot.resourceKey = job.resourceKey;
    if (job.planId !== undefined) snapshot.planId = job.planId;
    if (job.finishedAt !== undefined) snapshot.finishedAt = job.finishedAt;
    if (job.result !== undefined) snapshot.result = job.result;
    if (job.error !== undefined) snapshot.error = job.error;
    if (job.errorCode !== undefined) snapshot.errorCode = job.errorCode;
    return snapshot;
  }

  private prune(referenceTime = this.now()): void {
    const cutoff = referenceTime - this.terminalTtlMs;
    for (const [id, job] of this.jobs) {
      if (
        TERMINAL_STATES.has(job.state)
        && job.finishedAtMs !== undefined
        && job.finishedAtMs <= cutoff
      ) {
        this.jobs.delete(id);
      }
    }

    const terminalJobs = [...this.jobs.entries()]
      .map(([id, job], insertionIndex) => ({ id, job, insertionIndex }))
      .filter(({ job }) => TERMINAL_STATES.has(job.state) && job.finishedAtMs !== undefined)
      .sort((left, right) => (
        left.job.finishedAtMs! - right.job.finishedAtMs!
        || left.insertionIndex - right.insertionIndex
      ));
    let terminalCount = terminalJobs.length;
    let terminalTranscriptBytes = terminalJobs.reduce(
      (total, { job }) => total + job.transcriptTextBytes,
      0,
    );
    for (const { id, job } of terminalJobs) {
      if (
        terminalCount <= this.maxTerminalJobs
        && terminalTranscriptBytes <= this.maxTerminalTranscriptBytes
      ) {
        break;
      }
      if (terminalCount <= 1) break;
      this.jobs.delete(id);
      terminalCount -= 1;
      terminalTranscriptBytes -= job.transcriptTextBytes;
    }
  }
}
