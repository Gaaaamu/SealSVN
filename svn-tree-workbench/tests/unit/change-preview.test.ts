import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { changePreviewContextSignature } from "../../ui/src/lib/change-preview.js";
import {
  beginPreviewRequest,
  createPreviewRequestGenerations,
  currentPreviewValue,
  invalidatePreviewRequest,
  previewRequestIsCurrent,
} from "../../ui/src/lib/request-generation.js";

describe("working-copy change preview currency", () => {
  it("uses a deterministic signature and changes it for every draft input", () => {
    const first = changePreviewContextSignature(
      new Set(["b", "a"]),
      "message",
      "hash",
    );
    expect(first).toBe(changePreviewContextSignature(
      new Set(["a", "b"]),
      "message",
      "hash",
    ));
    const includedChanged = changePreviewContextSignature(
      new Set(["a"]),
      "message",
      "hash",
    );
    const messageChanged = changePreviewContextSignature(
      new Set(["a", "b"]),
      "other",
      "hash",
    );
    const statusHashChanged = changePreviewContextSignature(
      new Set(["a", "b"]),
      "message",
      "other",
    );
    expect(includedChanged).not.toBe(first);
    expect(messageChanged).not.toBe(first);
    expect(statusHashChanged).not.toBe(first);
  });

  it("does not revive an A response after an A to B to A transition", () => {
    const generations = createPreviewRequestGenerations();
    const context = (signature: string): Readonly<{ signature: string }> => (
      Object.freeze({ signature })
    );
    const firstA = context("A");
    const contextB = context("B");
    const secondA = context("A");
    const firstTicket = beginPreviewRequest(generations, "changes", firstA);
    const firstResult = { ticket: firstTicket, value: "first A" };

    expect(currentPreviewValue(generations, firstResult, firstA)).toBe("first A");
    expect(currentPreviewValue(generations, firstResult, contextB)).toBeUndefined();
    expect(currentPreviewValue(generations, firstResult, secondA)).toBeUndefined();
    invalidatePreviewRequest(generations, "changes");
    expect(currentPreviewValue(generations, firstResult, firstA)).toBeUndefined();

    const secondTicket = beginPreviewRequest(generations, "changes", secondA);
    expect(currentPreviewValue(
      generations,
      { ticket: secondTicket, value: "second A" },
      secondA,
    )).toBe("second A");
  });

  it("uses one channel so a newer Add preview supersedes an older Commit preview", () => {
    const generations = createPreviewRequestGenerations();
    const commit = beginPreviewRequest(generations, "changes", "draft");
    const add = beginPreviewRequest(generations, "changes", "draft");

    expect(currentPreviewValue(generations, { ticket: commit, value: "commit" }, "draft")).toBeUndefined();
    expect(currentPreviewValue(generations, { ticket: add, value: "add" }, "draft")).toBe("add");
  });

  it("makes deferred preview success and error handling stale after unmount invalidation", () => {
    const generations = createPreviewRequestGenerations();
    const context = Object.freeze({ signature: "mounted draft" });
    const ticket = beginPreviewRequest(generations, "changes", context);

    invalidatePreviewRequest(generations, "changes");

    expect(currentPreviewValue(
      generations,
      { ticket, value: "late success" },
      context,
    )).toBeUndefined();
    expect(previewRequestIsCurrent(generations, ticket, context)).toBe(false);
  });

  it("wires Commit and Add success, error, auth retry, and dialog state to one current result", async () => {
    // The preview/confirmation machinery lives in the shared hook;
    // the view owns only the exact-path call sites.
    const hook = await readFile(path.resolve("ui/src/hooks/useCommitConfirmation.ts"), "utf8");
    const component = await readFile(path.resolve("ui/src/components/ChangesView.tsx"), "utf8");

    expect(hook.match(
      /beginPreviewRequest\(previewGenerations\.current, "changes", expectedContext\)/gu,
    )).toHaveLength(2);
    expect(hook.match(/if \(!previewStillCurrent\(ticket\)\) return;/gu)).toHaveLength(6);
    expect(hook.match(
      /if \(!mountedReference\.current \|\| expectedContext !== latestPreviewContext\.current\) return;/gu,
    )).toHaveLength(2);
    expect(hook).toContain(
      "await previewCommitRequest(paths, commitMessage, expectedContext, lease)",
    );
    expect(hook).toContain(
      "await previewAddRequest(paths, expectedContext, lease, onPreviewPaths, chainedCommit)",
    );
    expect(hook.match(/setConfirmationResult\(next\)/gu)).toHaveLength(2);
    expect(hook).toContain("currentPreviewValue(");
    // The commit preview must receive the exact included paths; the
    // server-side planner owns the required-ancestor expansion.
    expect(component).toContain("await requestCommitPreview(includedVersioned, sharedDraft.message)");
    expect(component).not.toContain("previewCommitRequest(withRequiredAddedParentPaths(");
    expect(component).not.toContain("requestCommitPreview(withRequiredAddedParentPaths(");
    expect(hook).toContain('invalidatePreviewRequest(previewGenerations.current, "changes")');
    expect(hook).toContain(
      'invalidatePreviewRequest(previewGenerations.current, "changes");',
    );
    expect(hook).toContain("const pendingContext = stored.ticket.contextSnapshot");
    expect(hook).toContain("pendingConfirmation.preview.message,\n          pendingContext,");
    // The authentication retry of a chained Add preview must carry the
    // chained commit intent forward on the same lease and context.
    expect(hook).toContain(
      "pendingConfirmation.preview.paths,\n          pendingContext,\n          lease,\n          undefined,\n          pendingConfirmation.chainedCommit,",
    );
    expect(hook).not.toContain("setConfirmation(");
  });
});
