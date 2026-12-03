import { afterEach, describe, expect, it, vi } from "vitest";

interface LogClient {
  log(limit?: number, startRevision?: number, signal?: AbortSignal): Promise<unknown>;
}

async function loadApiClient(): Promise<new (token: string) => LogClient> {
  const apiModulePath: string = "../../ui/src/api.js";
  const module = await import(apiModulePath) as {
    ApiClient: new (token: string) => LogClient;
  };
  return module.ApiClient;
}

describe("ApiClient revision log", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes cursor, authentication, and cancellation to fetch", async () => {
    const page = { entries: [], nextRevision: undefined };
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(
      new Response(JSON.stringify(page), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ));
    vi.stubGlobal("fetch", fetchMock);
    const ApiClient = await loadApiClient();
    const client = new ApiClient("session-token");
    const controller = new AbortController();

    await expect(client.log()).resolves.toEqual(page);
    await expect(client.log(23, 17, controller.signal)).resolves.toEqual(page);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]).toEqual([
      "/api/log?limit=100",
      expect.objectContaining({
        headers: { Authorization: "Bearer session-token" },
      }),
    ]);
    expect(fetchMock.mock.calls[1]).toEqual([
      "/api/log?limit=23&startRevision=17",
      expect.objectContaining({
        signal: controller.signal,
        headers: { Authorization: "Bearer session-token" },
      }),
    ]);
  });
});
