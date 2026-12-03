import { afterEach, describe, expect, it, vi } from "vitest";

interface StatusClient {
  status(signal?: AbortSignal): Promise<{ items: unknown[]; tree: Array<{ path: string; status?: unknown; children: unknown[] }> }>;
  refreshOverview(includeExternals: boolean, signal?: AbortSignal, onLocal?: (snapshot: unknown) => void): Promise<{
    local: { snapshot: { tree: unknown[] } };
    repository: { state: string };
  }>;
}

async function loadApiClient(): Promise<new (token: string) => StatusClient> {
  const apiModulePath: string = "../../ui/src/api.js";
  const module = await import(apiModulePath) as {
    ApiClient: new (token: string) => StatusClient;
  };
  return module.ApiClient;
}

const item = { path: "src/a.txt", itemStatus: "modified", isDirectory: false };
const payload = { info: {}, generatedAt: "now", hash: "hash", items: [item] };

describe("ApiClient working-copy status", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes cancellation and authentication to fetch", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const ApiClient = await loadApiClient();
    const controller = new AbortController();

    await expect(new ApiClient("session-token").status(controller.signal)).resolves.toMatchObject(payload);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/status",
      expect.objectContaining({
        signal: controller.signal,
        headers: { Authorization: "Bearer session-token" },
      }),
    );
  });

  it("builds the Changes tree from the items, pointing at the same item objects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
    const ApiClient = await loadApiClient();

    const snapshot = await new ApiClient("session-token").status();

    expect(snapshot.tree.map((node) => node.path)).toEqual(["src"]);
    const file = snapshot.tree[0]!.children[0] as { path: string; status?: unknown };
    expect(file.path).toBe("src/a.txt");
    expect(file.status).toBe(snapshot.items[0]);
  });
});

describe("ApiClient Refresh overview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function ndjsonResponse(lines: unknown[], hold?: Promise<void>): Response {
    const encoder = new TextEncoder();
    const [first, ...rest] = lines;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`${JSON.stringify(first)}\n`));
        await hold;
        // Split a line across chunks to exercise the line buffer.
        const tail = rest.map((line) => `${JSON.stringify(line)}\n`).join("");
        controller.enqueue(encoder.encode(tail.slice(0, 5)));
        controller.enqueue(encoder.encode(tail.slice(5)));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } });
  }

  it("delivers the local snapshot before the overview finishes", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ndjsonResponse([
      { type: "local", snapshot: payload },
      { type: "overview", conflicts: { state: "complete", conflicts: [], issues: [] }, repository: { state: "failed", issues: [] } },
    ], hold)));
    const ApiClient = await loadApiClient();
    let local: { tree: unknown[] } | undefined;
    let resolveLocal!: () => void;
    const localSeen = new Promise<void>((resolve) => { resolveLocal = resolve; });

    const pending = new ApiClient("session-token").refreshOverview(false, undefined, (snapshot) => {
      local = snapshot as { tree: unknown[] };
      resolveLocal();
    });
    await localSeen;
    expect(local?.tree).toHaveLength(1);
    release();
    const overview = await pending;
    expect(overview.local.snapshot).toBe(local);
    expect(overview.repository.state).toBe("failed");
  });

  it("raises an error line as an API error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ndjsonResponse([
      { type: "local", snapshot: payload },
      { type: "error", error: "too large", code: "REQUEST_TOO_LARGE", httpStatus: 413, args: {}, fallback: "too large" },
    ])));
    const ApiClient = await loadApiClient();

    await expect(new ApiClient("session-token").refreshOverview(false)).rejects.toMatchObject({
      message: "too large",
      code: "REQUEST_TOO_LARGE",
      status: 413,
    });
  });
});
