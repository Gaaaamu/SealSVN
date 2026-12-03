import { useEffect } from "preact/hooks";

/** Runs an asynchronous lifecycle with an owned abort signal and deterministic disposal. */
export function useAbortableEffect(
  run: (signal: AbortSignal) => void,
  dependencies: readonly unknown[],
): void {
  useEffect(() => {
    const controller = new AbortController();
    run(controller.signal);
    return () => controller.abort();
  }, dependencies);
}
