import { render, type RenderResult } from "@testing-library/preact";
import type { ComponentChildren } from "preact";

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export interface WorkbenchTestOptions<TApi, TSession> {
  api: TApi;
  session: TSession;
  featureState?: Record<string, unknown>;
  network?: typeof fetch;
  visibility?: "visible" | "hidden";
}

const restoreCallbacks = new Set<() => void>();

export function createDeferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export function abortable<T>(signal: AbortSignal, deferred: Deferred<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    deferred.promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export function restoreWorkbenchTestEnvironment(): void {
  for (const restore of restoreCallbacks) restore();
  restoreCallbacks.clear();
}

export function renderWorkbench<TApi, TSession>(
  renderView: (options: WorkbenchTestOptions<TApi, TSession>) => ComponentChildren,
  options: WorkbenchTestOptions<TApi, TSession>,
): RenderResult {
  const previousFetch = globalThis.fetch;
  const previousVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const network = options.network ?? (async () => {
    throw new Error("Unexpected network request in a Workbench DOM test. Provide options.network explicitly.");
  });
  globalThis.fetch = network;
  if (options.visibility) {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: options.visibility });
  }
  restoreCallbacks.add(() => {
    globalThis.fetch = previousFetch;
    if (previousVisibility) Object.defineProperty(document, "visibilityState", previousVisibility);
    else Reflect.deleteProperty(document, "visibilityState");
  });
  return render(<>{renderView(options)}</>);
}
