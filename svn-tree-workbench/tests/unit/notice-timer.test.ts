import { afterEach, describe, expect, it, vi } from "vitest";
import { createNoticeTimerController } from "../../ui/src/lib/notice-timer.js";

describe("notice timer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives a repeated notice a full new display duration", () => {
    vi.useFakeTimers();
    const onExpire = vi.fn();
    const controller = createNoticeTimerController({
      durationMs: 5_000,
      onExpire,
      schedule: (callback, durationMs) => setTimeout(callback, durationMs),
      cancel: (timer) => clearTimeout(timer),
    });

    controller.restart();
    vi.advanceTimersByTime(4_000);
    controller.restart();
    vi.advanceTimersByTime(4_999);
    expect(onExpire).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onExpire).toHaveBeenCalledOnce();
    controller.dispose();
  });

  it("cancels the prior timer and ignores its callback if it still runs", () => {
    const callbacks: Array<() => void> = [];
    const cancelled: number[] = [];
    const onExpire = vi.fn();
    const controller = createNoticeTimerController({
      durationMs: 5_000,
      onExpire,
      schedule: (callback) => {
        callbacks.push(callback);
        return callbacks.length - 1;
      },
      cancel: (timer) => cancelled.push(timer),
    });

    controller.restart();
    controller.restart();

    expect(cancelled).toEqual([0]);
    callbacks[0]?.();
    expect(onExpire).not.toHaveBeenCalled();
    callbacks[1]?.();
    expect(onExpire).toHaveBeenCalledOnce();
  });

  it("cancels and invalidates the active timer when disposed", () => {
    const callbacks: Array<() => void> = [];
    const cancelled: number[] = [];
    const onExpire = vi.fn();
    const controller = createNoticeTimerController({
      durationMs: 5_000,
      onExpire,
      schedule: (callback) => {
        callbacks.push(callback);
        return callbacks.length - 1;
      },
      cancel: (timer) => cancelled.push(timer),
    });

    controller.restart();
    controller.dispose();

    expect(cancelled).toEqual([0]);
    callbacks[0]?.();
    expect(onExpire).not.toHaveBeenCalled();
  });
});
