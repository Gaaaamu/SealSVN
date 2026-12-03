import { describe, expect, it, vi } from "vitest";
import {
  FileIconService,
  normalizeFileIconKey,
  WindowsShellIconProvider,
  type FileIconProvider,
} from "../../server/src/file-icons.js";

const PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

describe("system file icon keys", () => {
  it.each([
    ["folder:closed", "folder:closed"],
    ["FOLDER:OPEN", "folder:open"],
    ["file", "file"],
    ["ext:.PNG", "ext:.png"],
    ["ext:.音频", "ext:.音频"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeFileIconKey(input)).toBe(expected);
  });

  it.each(["", "folder", "ext:", "ext:png", "ext:.a/b", "ext:.a\\b", "ext:.a:b", `ext:.a${String.fromCharCode(0)}b`])("rejects unsafe key %j", (input) => {
    expect(normalizeFileIconKey(input)).toBeUndefined();
  });
});

describe("file icon cache", () => {
  it("batches, de-duplicates, and negatively caches provider results", async () => {
    let calls = 0;
    const provider: FileIconProvider = {
      async load(keys) {
        calls += 1;
        expect(keys).toEqual(["folder:closed", "ext:.unknown"]);
        return new Map([["folder:closed", PNG_DATA_URL]]);
      },
    };
    const service = new FileIconService(provider);
    await expect(service.resolve(["folder:closed", "folder:closed", "ext:.unknown"])).resolves.toEqual({
      "folder:closed": PNG_DATA_URL,
    });
    await expect(service.resolve(["folder:closed", "ext:.unknown"])).resolves.toEqual({
      "folder:closed": PNG_DATA_URL,
    });
    expect(calls).toBe(1);
  });

  it("rejects an unsafe key before calling the provider", async () => {
    const provider: FileIconProvider = { load: async () => { throw new Error("must not run"); } };
    await expect(new FileIconService(provider).resolve(["ext:.a/b"])).rejects.toThrow(/invalid/i);
  });

  it("limits provider loads across resolve calls to FIFO concurrency two and releases after rejection", async () => {
    const first = deferred<ReadonlyMap<string, string>>();
    const second = deferred<ReadonlyMap<string, string>>();
    const third = deferred<ReadonlyMap<string, string>>();
    const requests = [first, second, third];
    let active = 0;
    let maximumActive = 0;
    const started: string[] = [];
    const provider: FileIconProvider = {
      load(keys) {
        const request = requests[started.length]!;
        started.push(keys[0]!);
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        return request.promise.finally(() => {
          active -= 1;
        });
      },
    };
    const service = new FileIconService(provider);

    const resolutions = [
      service.resolve(["ext:.one"]),
      service.resolve(["ext:.two"]),
      service.resolve(["ext:.three"]),
    ];
    await vi.waitFor(() => expect(started).toEqual(["ext:.one", "ext:.two"]));
    first.reject(new Error("helper unavailable"));
    await vi.waitFor(() => expect(started).toEqual(["ext:.one", "ext:.two", "ext:.three"]));
    expect(maximumActive).toBe(2);

    second.resolve(new Map([["ext:.two", PNG_DATA_URL]]));
    third.resolve(new Map([["ext:.three", PNG_DATA_URL]]));
    await expect(Promise.all(resolutions)).resolves.toEqual([
      {},
      { "ext:.two": PNG_DATA_URL },
      { "ext:.three": PNG_DATA_URL },
    ]);
  });

  it("releases a provider slot after a synchronous throw", async () => {
    const blocking = deferred<ReadonlyMap<string, string>>();
    const trailing = deferred<ReadonlyMap<string, string>>();
    const started: string[] = [];
    const provider: FileIconProvider = {
      load(keys) {
        const key = keys[0]!;
        started.push(key);
        if (key === "ext:.throw") throw new Error("synchronous failure");
        return key === "ext:.blocking" ? blocking.promise : trailing.promise;
      },
    };
    const service = new FileIconService(provider);

    const resolutions = [
      service.resolve(["ext:.throw"]),
      service.resolve(["ext:.blocking"]),
      service.resolve(["ext:.trailing"]),
    ];
    await vi.waitFor(() => {
      expect(started).toEqual(["ext:.throw", "ext:.blocking", "ext:.trailing"]);
    });

    blocking.resolve(new Map());
    trailing.resolve(new Map());
    await expect(Promise.all(resolutions)).resolves.toEqual([{}, {}, {}]);
  });

  it("evicts the least-recently used cached icon after a cache hit", async () => {
    const load = vi.fn(async (keys: readonly string[]) => (
      new Map(keys.map((key) => [key, PNG_DATA_URL]))
    ));
    const service = new FileIconService({ load });
    const initialKeys = Array.from({ length: 512 }, (_, index) => `ext:.type${index}`);
    for (let index = 0; index < initialKeys.length; index += 128) {
      await service.resolve(initialKeys.slice(index, index + 128));
    }

    await service.resolve([initialKeys[0]!]);
    await service.resolve(["ext:.new"]);
    expect(load).toHaveBeenCalledTimes(5);

    await service.resolve([initialKeys[0]!]);
    expect(load).toHaveBeenCalledTimes(5);
    await service.resolve([initialKeys[1]!]);
    expect(load).toHaveBeenCalledTimes(6);
  });
});

describe.skipIf(process.platform !== "win32")("Windows shell icon provider", () => {
  it("returns a bounded PNG data URL for the system folder icon", async () => {
    const icons = await new WindowsShellIconProvider().load(["folder:closed"]);
    expect(icons.get("folder:closed")).toMatch(/^data:image\/png;base64,/);
  });
});
