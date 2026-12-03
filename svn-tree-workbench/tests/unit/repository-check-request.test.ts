import { describe, expect, it } from "vitest";
import {
  repositoryCheckRequestIsCurrent,
  type RepositoryCheckPublicationState,
  type RepositoryCheckRequest,
} from "../../ui/src/lib/repository-check-request.js";

describe("repository check request publication", () => {
  it("requires the controller, request id, and repository snapshot generation to remain current", () => {
    const controller = new AbortController();
    const request: RepositoryCheckRequest = {
      controller,
      requestId: 7,
      snapshotGeneration: 11,
    };
    const current: RepositoryCheckPublicationState = {
      requestId: 7,
      snapshotGeneration: 11,
    };

    expect(repositoryCheckRequestIsCurrent(current, request)).toBe(true);
    expect(repositoryCheckRequestIsCurrent({
      ...current,
      requestId: 8,
    }, request)).toBe(false);
    expect(repositoryCheckRequestIsCurrent({
      ...current,
      snapshotGeneration: 12,
    }, request)).toBe(false);

    controller.abort();
    expect(repositoryCheckRequestIsCurrent(current, request)).toBe(false);
  });
});
