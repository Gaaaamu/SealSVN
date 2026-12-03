export const MAX_FINALIZED_JOB_IDS = 128;

export interface JobAuthenticationRetryOwner<Retry> {
  readonly jobId: string;
  readonly retry: Retry;
}

/**
 * Keeps the small amount of UI-only state associated with Operation Jobs.
 *
 * Finalization has a separate in-flight set so its entries are never evicted
 * while postflight awaits status/conflict work. Completed ids use insertion
 * order as an LRU-style duplicate-suppression window.
 *
 * Authentication retry is intentionally a single owner slot: App presents one
 * root job at a time, and starting a newer job must make callbacks captured for
 * an older job harmless.
 */
export class JobUiLifecycleRegistry<Retry> {
  readonly #finalizing = new Set<string>();
  readonly #finalized = new Set<string>();
  #authenticationRetry: JobAuthenticationRetryOwner<Retry> | undefined;

  startJob(jobId: string, retry?: Retry): void {
    this.#authenticationRetry = retry
      ? Object.freeze({ jobId, retry })
      : undefined;
  }

  beginFinalization(jobId: string): boolean {
    if (this.#finalizing.has(jobId) || this.#finalized.has(jobId)) return false;
    this.#finalizing.add(jobId);
    return true;
  }

  completeFinalization(jobId: string): boolean {
    if (!this.#finalizing.delete(jobId)) return false;
    this.#finalized.delete(jobId);
    this.#finalized.add(jobId);
    while (this.#finalized.size > MAX_FINALIZED_JOB_IDS) {
      const oldest = this.#finalized.values().next().value;
      if (oldest === undefined) break;
      this.#finalized.delete(oldest);
    }
    return true;
  }

  peekAuthenticationRetry(jobId: string): JobAuthenticationRetryOwner<Retry> | undefined {
    return this.#authenticationRetry?.jobId === jobId
      ? this.#authenticationRetry
      : undefined;
  }

  consumeAuthenticationRetry(owner: JobAuthenticationRetryOwner<Retry>): Retry | undefined {
    if (this.#authenticationRetry !== owner) return undefined;
    this.#authenticationRetry = undefined;
    return owner.retry;
  }

  clearAuthenticationRetry(jobId: string): boolean {
    if (this.#authenticationRetry?.jobId !== jobId) return false;
    this.#authenticationRetry = undefined;
    return true;
  }

  dismissJob(jobId: string): boolean {
    return this.clearAuthenticationRetry(jobId);
  }
}
