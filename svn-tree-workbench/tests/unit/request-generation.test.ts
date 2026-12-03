import { describe, expect, it } from "vitest";
import {
  beginPreviewRequest,
  createPreviewRequestGenerations,
  invalidatePreviewRequest,
  previewRequestIsCurrent,
} from "../../ui/src/lib/request-generation.js";

describe("preview request generations", () => {
  it("rejects a response after the request channel is invalidated", () => {
    const generations = createPreviewRequestGenerations();
    const ticket = beginPreviewRequest(generations, "patch", "working-copy-a");

    expect(previewRequestIsCurrent(generations, ticket, "working-copy-a")).toBe(true);
    invalidatePreviewRequest(generations, "patch");
    expect(previewRequestIsCurrent(generations, ticket, "working-copy-a")).toBe(false);
  });

  it("rejects a response when repository context changes without affecting other channels", () => {
    const generations = createPreviewRequestGenerations();
    const branch = beginPreviewRequest(generations, "branch", "working-copy-a");
    const merge = beginPreviewRequest(generations, "merge", "working-copy-a");

    expect(previewRequestIsCurrent(generations, branch, "working-copy-b")).toBe(false);
    invalidatePreviewRequest(generations, "branch");
    expect(previewRequestIsCurrent(generations, merge, "working-copy-a")).toBe(true);
  });

  it("invalidates every preview channel when the active repository context changes", () => {
    const generations = createPreviewRequestGenerations();
    const tickets = [
      beginPreviewRequest(generations, "branch", "before"),
      beginPreviewRequest(generations, "merge", "before"),
      beginPreviewRequest(generations, "property", "before"),
      beginPreviewRequest(generations, "patch", "before"),
      beginPreviewRequest(generations, "changes", "before"),
    ];

    invalidatePreviewRequest(generations);
    for (const ticket of tickets) expect(previewRequestIsCurrent(generations, ticket, "before")).toBe(false);
  });
});
