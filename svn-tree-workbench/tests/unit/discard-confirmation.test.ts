import { describe, expect, it, vi } from "vitest";
import { DiscardConfirmationController } from "../../ui/src/lib/discard-confirmation.js";

const request = {
  title: "Leave this view?",
  description: "Unsaved changes will be discarded.",
  confirmLabel: "Discard and Leave",
};

describe("discard confirmation controller", () => {
  it("resolves a confirmed request after clearing the pending state", async () => {
    const controller = new DiscardConfirmationController();
    const states: boolean[] = [];
    controller.subscribe(() => states.push(controller.isPending()));

    const result = controller.request(request).then((confirmed) => ({
      confirmed,
      pendingWhenResolved: controller.isPending(),
    }));

    expect(controller.isPending()).toBe(true);
    expect(controller.current()).toEqual(request);
    expect(controller.confirm()).toBe(true);
    await expect(result).resolves.toEqual({
      confirmed: true,
      pendingWhenResolved: false,
    });
    expect(states).toEqual([true, false]);
  });

  it("rejects a concurrent request without settling the active request", async () => {
    const controller = new DiscardConfirmationController();
    const first = controller.request(request);

    await expect(controller.request({ ...request, title: "Another action?" })).resolves.toBe(false);
    expect(controller.isPending()).toBe(true);
    expect(controller.current()).toEqual(request);

    controller.cancel();
    await expect(first).resolves.toBe(false);
  });

  it("treats duplicate settlement as a no-op", async () => {
    const controller = new DiscardConfirmationController();
    const result = controller.request(request);

    expect(controller.cancel()).toBe(true);
    expect(controller.confirm()).toBe(false);
    expect(controller.settle(true)).toBe(false);
    await expect(result).resolves.toBe(false);
  });

  it("disposal cancels an active request and rejects later requests", async () => {
    const controller = new DiscardConfirmationController();
    const listener = vi.fn();
    controller.subscribe(listener);
    const active = controller.request(request);

    controller.dispose();

    await expect(active).resolves.toBe(false);
    await expect(controller.request(request)).resolves.toBe(false);
    expect(controller.isPending()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(controller.confirm()).toBe(false);
  });

  it("leaves caller-owned dirty state unchanged", async () => {
    const controller = new DiscardConfirmationController();
    let dirty = true;
    const result = controller.request(request);

    controller.confirm();

    await expect(result).resolves.toBe(true);
    expect(dirty).toBe(true);
    dirty = false;
    expect(dirty).toBe(false);
  });
});
