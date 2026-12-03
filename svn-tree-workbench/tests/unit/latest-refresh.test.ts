import { describe, expect, it } from "vitest";
import {
  awaitLatestRefresh,
  type SupersedableRefreshResult,
} from "../../ui/src/lib/latest-refresh.js";

describe("awaitLatestRefresh", () => {
  it("uses the registered winner after the original refresh is superseded", async () => {
    const original = Promise.resolve<SupersedableRefreshResult<string>>({ state: "superseded" });
    const winner = Promise.resolve<SupersedableRefreshResult<string>>({
      state: "complete",
      value: "current inventory",
    });

    await expect(awaitLatestRefresh(original, () => winner)).resolves.toEqual({
      state: "complete",
      value: "current inventory",
    });
  });

  it("returns the terminal failure from the newest refresh", async () => {
    const original = Promise.resolve<SupersedableRefreshResult<string>>({ state: "superseded" });
    const winner = Promise.resolve<SupersedableRefreshResult<string>>({ state: "failed" });

    await expect(awaitLatestRefresh(original, () => winner)).resolves.toEqual({ state: "failed" });
  });

  it("stops when a broken latest registry points back to an already visited request", async () => {
    const original = Promise.resolve<SupersedableRefreshResult<string>>({ state: "superseded" });

    await expect(awaitLatestRefresh(original, () => original)).resolves.toEqual({ state: "superseded" });
  });
});
