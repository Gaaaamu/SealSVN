export interface DynamicOwnerQueueOptions<T> {
  initial: readonly T[];
  concurrency: number;
  maxItems: number;
  key: (item: T) => string;
  signal?: AbortSignal;
  worker: (item: T, enqueue: (next: T) => void) => Promise<void>;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

/**
 * A discovery-safe queue: workers may append verified owners while other
 * workers run, but no owner key starts twice and cancellation stops launches.
 */
export async function runDynamicOwnerQueue<T>({
  initial,
  concurrency,
  maxItems,
  key,
  signal,
  worker,
}: DynamicOwnerQueueOptions<T>): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new Error("Dynamic owner queue concurrency must be a positive safe integer.");
  }
  if (!Number.isSafeInteger(maxItems) || maxItems <= 0) {
    throw new Error("Dynamic owner queue maximum must be a positive safe integer.");
  }
  const queued: T[] = [];
  const known = new Set<string>();
  let nextIndex = 0;
  let firstFailure: unknown;
  const enqueue = (next: T) => {
    throwIfAborted(signal);
    const nextKey = key(next);
    if (known.has(nextKey)) return;
    if (known.size >= maxItems) {
      throw new Error(`Dynamic owner queue exceeded the safety limit (${maxItems} owners).`);
    }
    known.add(nextKey);
    queued.push(next);
  };
  for (const item of initial) enqueue(item);

  const consume = async () => {
    for (;;) {
      throwIfAborted(signal);
      if (firstFailure !== undefined) return;
      const index = nextIndex;
      if (index >= queued.length) return;
      nextIndex += 1;
      try {
        await worker(queued[index]!, enqueue);
      } catch (error) {
        if (firstFailure === undefined) firstFailure = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queued.length) }, () => consume()));
  if (firstFailure !== undefined) throw firstFailure;
}
