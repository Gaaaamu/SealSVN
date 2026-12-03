import { describe, expect, it, vi } from "vitest";
import { reportStatusRefreshFailure } from "../../ui/src/lib/status-refresh-failure.js";

describe("reported status refresh failures", () => {
  it("settles with undefined after reporting an Error once", async () => {
    const showNotice = vi.fn();

    await expect(Promise.resolve(reportStatusRefreshFailure(
      new Error("status unavailable"),
      true,
      showNotice,
    ))).resolves.toBeUndefined();
    expect(showNotice).toHaveBeenCalledOnce();
    expect(showNotice).toHaveBeenCalledWith("status unavailable", "error");
  });

  it("uses a stable fallback for non-Error values", () => {
    const showNotice = vi.fn();

    expect(reportStatusRefreshFailure("private rejection", true, showNotice))
      .toBeUndefined();
    expect(showNotice).toHaveBeenCalledWith("Unable to refresh status.", "error");
  });

  it("settles silently when the caller disabled error reporting", () => {
    const showNotice = vi.fn();

    expect(reportStatusRefreshFailure(new Error("ignored"), false, showNotice))
      .toBeUndefined();
    expect(showNotice).not.toHaveBeenCalled();
  });
});
