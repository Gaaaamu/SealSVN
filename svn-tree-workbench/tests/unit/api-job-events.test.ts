import { afterEach, describe, expect, it, vi } from "vitest";

interface JobEventClient {
  jobEvents(
    jobId: string,
    afterSequence?: number,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

async function loadApiClient(): Promise<new (token: string) => JobEventClient> {
  // Keep the UI module out of the root NodeNext typecheck graph; Vitest loads the
  // real TypeScript module through its Vite transform using the UI's resolution.
  const apiModulePath: string = "../../ui/src/api.js";
  const module = await import(apiModulePath) as {
    ApiClient: new (token: string) => JobEventClient;
  };
  return module.ApiClient;
}

describe("ApiClient job event transcript", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests cursor pages with encoded job ids, authentication, cancellation, and returned pages", async () => {
    const page = {
      events: [{
        sequence: 18,
        at: "2026-07-27T12:00:00.000Z",
        kind: "stdout",
        text: "Updated path",
      }],
      requestedAfterSequence: 17,
      nextAfterSequence: 18,
      hasMore: false,
      truncated: false,
      droppedEventCount: 0,
      droppedThroughSequence: 0,
      oldestAvailableSequence: 18,
      latestAvailableSequence: 18,
    };
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => (
      Promise.resolve(new Response(JSON.stringify(page), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))
    ));
    vi.stubGlobal("fetch", fetchMock);
    const ApiClient = await loadApiClient();
    const client = new ApiClient("session-token");
    const controller = new AbortController();

    await expect(client.jobEvents("job /中文")).resolves.toEqual(page);
    await expect(client.jobEvents("job /中文", 17, 23, controller.signal)).resolves.toEqual(page);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [defaultUrl, defaultInit] = fetchMock.mock.calls[0]!;
    expect(defaultUrl).toBe(
      "/api/jobs/job%20%2F%E4%B8%AD%E6%96%87/events?afterSequence=0&limit=1000",
    );
    expect(defaultInit).toMatchObject({
      headers: { Authorization: "Bearer session-token" },
    });

    const [customUrl, customInit] = fetchMock.mock.calls[1]!;
    expect(customUrl).toBe(
      "/api/jobs/job%20%2F%E4%B8%AD%E6%96%87/events?afterSequence=17&limit=23",
    );
    expect(customInit).toMatchObject({
      signal: controller.signal,
      headers: { Authorization: "Bearer session-token" },
    });
  });
});
