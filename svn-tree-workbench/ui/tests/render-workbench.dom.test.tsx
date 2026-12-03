import { describe, expect, it } from "vitest";
import { createDeferred, renderWorkbench } from "./render-workbench";

describe("renderWorkbench", () => {
  it("rejects undeclared network requests and exposes controlled deferred responses", async () => {
    const delayed = createDeferred<string>();
    renderWorkbench(() => <div>Harness</div>, { api: {}, session: {}, visibility: "hidden" });

    await expect(fetch("/unexpected")).rejects.toThrow("Unexpected network request");
    expect(document.visibilityState).toBe("hidden");
    delayed.resolve("ready");
    await expect(delayed.promise).resolves.toBe("ready");
  });
});
