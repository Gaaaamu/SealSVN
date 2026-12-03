import { describe, expect, it } from "vitest";
import { runDynamicOwnerQueue } from "../../server/src/dynamic-owner-queue.js";

describe("dynamic owner queue", () => {
  it("deduplicates dynamically discovered owners while respecting the worker limit", async () => {
    let active = 0;
    let maximumActive = 0;
    const visited: string[] = [];
    await runDynamicOwnerQueue({
      initial: ["primary"],
      concurrency: 2,
      maxItems: 8,
      key: (item) => item,
      worker: async (item, enqueue) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        visited.push(item);
        if (item === "primary") {
          enqueue("external-a");
          enqueue("external-b");
          enqueue("external-a");
        }
        if (item === "external-a") enqueue("nested");
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
      },
    });

    expect(new Set(visited)).toEqual(new Set(["primary", "external-a", "external-b", "nested"]));
    expect(maximumActive).toBeLessThanOrEqual(2);
  });

  it("does not launch queued owners after cancellation", async () => {
    const controller = new AbortController();
    const visited: string[] = [];
    await expect(runDynamicOwnerQueue({
      initial: ["primary"],
      concurrency: 1,
      maxItems: 4,
      key: (item) => item,
      signal: controller.signal,
      worker: async (item, enqueue) => {
        visited.push(item);
        enqueue("external");
        controller.abort();
      },
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(visited).toEqual(["primary"]);
  });
});
