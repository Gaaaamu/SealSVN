export type SupersedableRefreshResult<T> =
  | { state: "complete"; value: T }
  | { state: "failed" | "superseded" };

/**
 * Follows the newest registered refresh when an in-flight request is
 * superseded. The visited set prevents a broken registry from looping.
 */
export async function awaitLatestRefresh<T>(
  initial: Promise<SupersedableRefreshResult<T>>,
  latest: () => Promise<SupersedableRefreshResult<T>> | undefined,
): Promise<SupersedableRefreshResult<T>> {
  let request = initial;
  const visited = new Set<Promise<SupersedableRefreshResult<T>>>();
  while (!visited.has(request)) {
    visited.add(request);
    const result = await request;
    if (result.state !== "superseded") return result;
    const next = latest();
    if (!next || visited.has(next)) return result;
    request = next;
  }
  return { state: "superseded" };
}
