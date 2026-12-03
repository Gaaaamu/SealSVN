import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("native picker locale requests", () => {
  it("sends the selected UI locale only as a controlled enum payload", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ cancelled: true }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = new ApiClient("session-token");

    await api.selectWorkingCopy("en-US");
    await api.selectAutomationScript("zh-CN");

    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/working-copies/select", expect.objectContaining({
      body: JSON.stringify({ locale: "en-US" }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/automation/select", expect.objectContaining({
      body: JSON.stringify({ locale: "zh-CN" }),
    }));
  });
});
