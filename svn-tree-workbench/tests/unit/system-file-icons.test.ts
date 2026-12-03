import { describe, expect, it, vi } from "vitest";
import {
  collectSystemFileIconKeys,
  systemFileIconCacheForApi,
  SystemFileIconCache,
  type SystemFileIconApi,
} from "../../ui/src/lib/system-file-icons.js";
import type { TreeNode } from "../../ui/src/types.js";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function fileNode(name: string): TreeNode {
  return {
    id: `file:${name}`,
    name,
    path: name,
    kind: "file",
    children: [],
    descendantChangeCount: 0,
  };
}

function directoryNode(name: string, children: TreeNode[]): TreeNode {
  return {
    id: `directory:${name}`,
    name,
    path: name,
    kind: "directory",
    children,
    descendantChangeCount: children.length,
  };
}

describe("system file icon loading", () => {
  it("collects sorted, deduplicated keys from nested trees", () => {
    const nodes = [
      directoryNode("Source", [
        fileNode("main.TS"),
        directoryNode("Nested", [fileNode("other.ts"), fileNode("README")]),
      ]),
    ];

    expect(collectSystemFileIconKeys(nodes)).toEqual([
      "ext:.ts",
      "file",
      "folder:closed",
      "folder:open",
    ]);
  });

  it("splits 129 keys into batches of 128 and 1, then merges their results", async () => {
    const keys = Array.from({ length: 129 }, (_, index) => `ext:.type${index}`);
    const fileIcons = vi.fn(async (batch: string[]) => ({
      icons: Object.fromEntries(batch.map((key) => [key, `data:${key}`])),
    }));
    const cache = new SystemFileIconCache();

    const loaded = await cache.load({ fileIcons }, keys);

    expect(fileIcons).toHaveBeenCalledTimes(2);
    expect(fileIcons.mock.calls.map(([batch]) => batch.length)).toEqual([128, 1]);
    expect(loaded).toEqual(Object.fromEntries(keys.map((key) => [key, `data:${key}`])));
  });

  it("deduplicates input keys before reserving batches", async () => {
    const fileIcons = vi.fn(async (batch: string[]) => ({
      icons: Object.fromEntries(batch.map((key) => [key, `data:${key}`])),
    }));
    const cache = new SystemFileIconCache();

    await cache.load({ fileIcons }, Array.from({ length: 129 }, () => "ext:.shared"));

    expect(fileIcons).toHaveBeenCalledTimes(1);
    expect(fileIcons).toHaveBeenCalledWith(["ext:.shared"]);
  });

  it("keeps successful batches when another batch fails", async () => {
    const keys = Array.from({ length: 129 }, (_, index) => `ext:.type${index}`);
    const remainingKey = keys.at(-1)!;
    const fileIcons = vi.fn((batch: string[]) => (
      batch.length === 128
        ? Promise.reject(new Error("helper unavailable"))
        : Promise.resolve({ icons: { [remainingKey]: "data:remaining-icon" } })
    ));
    const cache = new SystemFileIconCache();

    await expect(cache.load({ fileIcons }, keys)).resolves.toEqual({
      [remainingKey]: "data:remaining-icon",
    });
    expect(cache.snapshot()).toEqual({
      [remainingKey]: "data:remaining-icon",
    });
  });

  it("limits batches from one load to two active API requests", async () => {
    const keys = Array.from({ length: 257 }, (_, index) => `ext:.type${index}`);
    const requests = [
      deferred<{ icons: Record<string, string> }>(),
      deferred<{ icons: Record<string, string> }>(),
      deferred<{ icons: Record<string, string> }>(),
    ];
    let active = 0;
    let maximumActive = 0;
    const fileIcons = vi.fn((_batch: string[]) => {
      const request = requests[fileIcons.mock.calls.length - 1]!;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      return request.promise.finally(() => {
        active -= 1;
      });
    });
    const cache = new SystemFileIconCache();

    const loading = cache.load({ fileIcons }, keys);
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));
    expect(maximumActive).toBe(2);

    requests[0]!.resolve({ icons: {} });
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(3));
    expect(maximumActive).toBe(2);

    requests[1]!.resolve({ icons: {} });
    requests[2]!.resolve({ icons: {} });
    await loading;
  });

  it("shares the two-request budget across overlapping loads", async () => {
    const requests = [
      deferred<{ icons: Record<string, string> }>(),
      deferred<{ icons: Record<string, string> }>(),
      deferred<{ icons: Record<string, string> }>(),
    ];
    let active = 0;
    let maximumActive = 0;
    const fileIcons = vi.fn((_batch: string[]) => {
      const request = requests[fileIcons.mock.calls.length - 1]!;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      return request.promise.finally(() => {
        active -= 1;
      });
    });
    const api = { fileIcons };
    const cache = new SystemFileIconCache();

    const loads = [
      cache.load(api, ["ext:.one"]),
      cache.load(api, ["ext:.two"]),
      cache.load(api, ["ext:.three"]),
    ];
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));

    requests[1]!.resolve({ icons: {} });
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(3));
    expect(maximumActive).toBe(2);

    requests[0]!.resolve({ icons: {} });
    requests[2]!.resolve({ icons: {} });
    await Promise.all(loads);
  });

  it("releases a request slot when the API rejects", async () => {
    const first = deferred<{ icons: Record<string, string> }>();
    const second = deferred<{ icons: Record<string, string> }>();
    const third = deferred<{ icons: Record<string, string> }>();
    const requests = [first, second, third];
    const fileIcons = vi.fn((_batch: string[]) => requests[fileIcons.mock.calls.length - 1]!.promise);
    const api = { fileIcons };
    const cache = new SystemFileIconCache();

    const loads = [
      cache.load(api, ["ext:.one"]),
      cache.load(api, ["ext:.two"]),
      cache.load(api, ["ext:.three"]),
    ];
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));
    first.reject(new Error("helper unavailable"));
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(3));

    second.resolve({ icons: {} });
    third.resolve({ icons: {} });
    await expect(Promise.all(loads)).resolves.toEqual([{}, {}, {}]);
  });

  it("skips a queued batch when every key has been superseded", async () => {
    const first = deferred<{ icons: Record<string, string> }>();
    const second = deferred<{ icons: Record<string, string> }>();
    const latest = deferred<{ icons: Record<string, string> }>();
    const requests = [first, second, latest];
    const fileIcons = vi.fn((_batch: string[]) => requests[fileIcons.mock.calls.length - 1]!.promise);
    const api = { fileIcons };
    const cache = new SystemFileIconCache();

    const occupyingLoads = [
      cache.load(api, ["ext:.one"]),
      cache.load(api, ["ext:.two"]),
    ];
    const staleLoad = cache.load(api, ["ext:.shared"]);
    const latestLoad = cache.load(api, ["ext:.shared"]);
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));

    first.resolve({ icons: {} });
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(3));
    expect(fileIcons.mock.calls[2]?.[0]).toEqual(["ext:.shared"]);

    second.resolve({ icons: {} });
    latest.resolve({ icons: { "ext:.shared": "data:latest" } });
    await Promise.all([...occupyingLoads, staleLoad, latestLoad]);
    expect(fileIcons).toHaveBeenCalledTimes(3);
    expect(cache.snapshot()).toEqual({ "ext:.shared": "data:latest" });
  });

  it("removes stale requested icons only after a fulfilled response omits them", async () => {
    const cache = new SystemFileIconCache();
    const initialApi: SystemFileIconApi = {
      fileIcons: async () => ({
        icons: {
          "ext:.js": "data:javascript",
          "ext:.ts": "data:typescript",
        },
      }),
    };
    await cache.load(initialApi, ["ext:.js", "ext:.ts"]);

    await cache.load({ fileIcons: async () => ({ icons: {} }) }, ["ext:.ts"]);

    expect(cache.snapshot()).toEqual({ "ext:.js": "data:javascript" });
  });

  it("retains stale requested icons when their batch fails", async () => {
    const cache = new SystemFileIconCache();
    await cache.load(
      { fileIcons: async () => ({ icons: { "ext:.ts": "data:typescript" } }) },
      ["ext:.ts"],
    );

    await cache.load(
      { fileIcons: async () => Promise.reject(new Error("helper unavailable")) },
      ["ext:.ts"],
    );

    expect(cache.snapshot()).toEqual({ "ext:.ts": "data:typescript" });
  });

  it("shares caches only within the same API session object", async () => {
    const firstApi: SystemFileIconApi = {
      fileIcons: async () => ({ icons: { "ext:.ts": "data:first-session" } }),
    };
    const secondApi: SystemFileIconApi = {
      fileIcons: async () => ({ icons: {} }),
    };

    const firstCache = systemFileIconCacheForApi(firstApi);
    await firstCache.load(firstApi, ["ext:.ts"]);

    expect(systemFileIconCacheForApi(firstApi)).toBe(firstCache);
    expect(systemFileIconCacheForApi(firstApi).snapshot()).toEqual({
      "ext:.ts": "data:first-session",
    });
    expect(systemFileIconCacheForApi(secondApi)).not.toBe(firstCache);
    expect(systemFileIconCacheForApi(secondApi).snapshot()).toEqual({});
  });

  it("does not let an older fulfillment overwrite or delete a newer icon", async () => {
    for (const olderIcons of [{ "ext:.ts": "data:old" }, {}]) {
      const older = deferred<{ icons: Record<string, string> }>();
      const newer = deferred<{ icons: Record<string, string> }>();
      const responses = [older.promise, newer.promise];
      const cache = new SystemFileIconCache();
      const fileIcons = vi.fn(async () => responses.shift()!);
      const api: SystemFileIconApi = {
        fileIcons,
      };

      const olderLoad = cache.load(api, ["ext:.ts"]);
      await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(1));
      const newerLoad = cache.load(api, ["ext:.ts"]);
      await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));
      newer.resolve({ icons: { "ext:.ts": "data:new" } });
      await newerLoad;
      older.resolve({ icons: olderIcons });
      await olderLoad;

      expect(cache.snapshot()).toEqual({ "ext:.ts": "data:new" });
    }
  });

  it("keeps the current icon when a newer rejected request supersedes an older one", async () => {
    const cache = new SystemFileIconCache();
    await cache.load(
      { fileIcons: async () => ({ icons: { "ext:.ts": "data:current" } }) },
      ["ext:.ts"],
    );
    const older = deferred<{ icons: Record<string, string> }>();
    const newer = deferred<{ icons: Record<string, string> }>();
    const responses = [older.promise, newer.promise];
    const fileIcons = vi.fn(async () => responses.shift()!);
    const api: SystemFileIconApi = {
      fileIcons,
    };

    const olderLoad = cache.load(api, ["ext:.ts"]);
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(1));
    const newerLoad = cache.load(api, ["ext:.ts"]);
    await vi.waitFor(() => expect(fileIcons).toHaveBeenCalledTimes(2));
    newer.reject(new Error("helper unavailable"));
    await newerLoad;
    older.resolve({ icons: { "ext:.ts": "data:old" } });
    await olderLoad;

    expect(cache.snapshot()).toEqual({ "ext:.ts": "data:current" });
  });

  it("merges overlapping loads independently for disjoint keys", async () => {
    const typescript = deferred<{ icons: Record<string, string> }>();
    const javascript = deferred<{ icons: Record<string, string> }>();
    const responses = [typescript.promise, javascript.promise];
    const cache = new SystemFileIconCache();
    const api: SystemFileIconApi = {
      fileIcons: async () => responses.shift()!,
    };

    const typescriptLoad = cache.load(api, ["ext:.ts"]);
    const javascriptLoad = cache.load(api, ["ext:.js"]);
    javascript.resolve({ icons: { "ext:.js": "data:javascript" } });
    await javascriptLoad;
    typescript.resolve({ icons: { "ext:.ts": "data:typescript" } });
    await typescriptLoad;

    expect(cache.snapshot()).toEqual({
      "ext:.js": "data:javascript",
      "ext:.ts": "data:typescript",
    });
  });

  it("returns cache snapshots that callers cannot use to mutate the cache", async () => {
    const cache = new SystemFileIconCache();
    const api: SystemFileIconApi = {
      fileIcons: async () => ({ icons: { "ext:.ts": "data:original" } }),
    };
    await cache.load(api, ["ext:.ts"]);

    const snapshot = cache.snapshot() as Record<string, string>;
    snapshot["ext:.ts"] = "data:mutated";
    snapshot["ext:.js"] = "data:injected";

    expect(cache.snapshot()).toEqual({ "ext:.ts": "data:original" });
  });

  it("evicts the least-recently stored icon after touching an existing key", async () => {
    const initialKeys = Array.from({ length: 512 }, (_, index) => `ext:.type${index}`);
    const fileIcons = vi.fn(async (batch: string[]) => ({
      icons: Object.fromEntries(batch.map((key) => [key, `data:${key}`])),
    }));
    const api = { fileIcons };
    const cache = new SystemFileIconCache();
    await cache.load(api, initialKeys);

    await cache.load(api, [initialKeys[0]!]);
    await cache.load(api, ["ext:.new"]);

    const snapshot = cache.snapshot();
    expect(Object.keys(snapshot)).toHaveLength(512);
    expect(snapshot[initialKeys[0]!]).toBe(`data:${initialKeys[0]}`);
    expect(snapshot[initialKeys[1]!]).toBeUndefined();
    expect(snapshot["ext:.new"]).toBe("data:ext:.new");
  });

  it("does not call the API for an empty key list", async () => {
    const fileIcons = vi.fn(async () => ({ icons: {} }));
    const cache = new SystemFileIconCache();

    await expect(cache.load({ fileIcons }, [])).resolves.toEqual({});
    expect(fileIcons).not.toHaveBeenCalled();
    expect(cache.snapshot()).toEqual({});
  });
});
