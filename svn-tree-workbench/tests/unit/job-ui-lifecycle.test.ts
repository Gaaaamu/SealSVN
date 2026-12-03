import { describe, expect, it, vi } from "vitest";
import {
  JobUiLifecycleRegistry,
  MAX_FINALIZED_JOB_IDS,
} from "../../ui/src/lib/job-ui-lifecycle.js";

describe("job UI lifecycle registry", () => {
  it("keeps in-flight finalization outside the bounded completed-id window", () => {
    const registry = new JobUiLifecycleRegistry<() => void>();
    expect(registry.beginFinalization("still-finalizing")).toBe(true);

    for (let index = 0; index < MAX_FINALIZED_JOB_IDS + 1; index += 1) {
      const jobId = `finished-${index}`;
      expect(registry.beginFinalization(jobId)).toBe(true);
      expect(registry.completeFinalization(jobId)).toBe(true);
    }

    expect(registry.beginFinalization("still-finalizing")).toBe(false);
    expect(registry.beginFinalization("finished-0")).toBe(true);
    expect(registry.beginFinalization(`finished-${MAX_FINALIZED_JOB_IDS}`)).toBe(false);
    expect(registry.completeFinalization("still-finalizing")).toBe(true);
  });

  it("allows only the current job owner to consume or clear authentication retry", () => {
    const registry = new JobUiLifecycleRegistry<() => void>();
    const oldRetry = vi.fn();
    const currentRetry = vi.fn();

    registry.startJob("old-job", oldRetry);
    const oldOwner = registry.peekAuthenticationRetry("old-job");
    expect(oldOwner).toBeDefined();

    registry.startJob("current-job", currentRetry);
    const currentOwner = registry.peekAuthenticationRetry("current-job");
    expect(currentOwner).toBeDefined();
    expect(registry.peekAuthenticationRetry("old-job")).toBeUndefined();
    expect(registry.consumeAuthenticationRetry(oldOwner!)).toBeUndefined();
    expect(registry.clearAuthenticationRetry("old-job")).toBe(false);
    expect(registry.dismissJob("old-job")).toBe(false);

    expect(registry.consumeAuthenticationRetry(currentOwner!)).toBe(currentRetry);
    expect(registry.consumeAuthenticationRetry(currentOwner!)).toBeUndefined();
  });

  it("clears an older retry when a job without a retry starts and retains it across peeks", () => {
    const registry = new JobUiLifecycleRegistry<() => void>();
    const retry = vi.fn();

    registry.startJob("auth-job", retry);
    const owner = registry.peekAuthenticationRetry("auth-job");
    expect(registry.peekAuthenticationRetry("auth-job")).toBe(owner);

    registry.startJob("new-job");
    expect(registry.peekAuthenticationRetry("auth-job")).toBeUndefined();
    expect(registry.consumeAuthenticationRetry(owner!)).toBeUndefined();
  });
});
