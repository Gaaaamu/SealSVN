import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("global write-intent wiring", () => {
  it("hands a lease from synchronous acquisition to active-job presentation", async () => {
    const [app, jobs] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/hooks/useOperationJobCoordinator.ts"),
    ]);

    expect(app).toContain("const writeIntentGate = useRef(new ExclusiveOperationGate())");
    expect(app).toContain("if (existing && gate.owns(existing)) return existing");
    expect(jobs).toContain("activeJobReference.current = job");
    expect(app).toMatch(/startJob\(job,[\s\S]{0,900}releaseWriteIntent\(writeIntent\)/u);
  });

  it("guards duplicate execute events synchronously while allowing explicit lease handoff", async () => {
    const [app, confirmation, conflicts] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/hooks/useCommitConfirmation.ts"),
      source("ui/src/components/ConflictEditor.tsx"),
    ]);

    expect(app).toContain("if (operationExecuteInFlight.current) return");
    expect(confirmation).toContain("if (confirmationExecutionReference.current) return");
    expect(conflicts).toContain("if (writeExecutionReference.current) return");
    expect(app).toContain("runDefaultUpdate(lease)");
    expect(app).toContain("const runDefaultUpdate = useCallback(async (existingLease?: WriteIntentLease)");
  });

  it("retains previews through confirmation and releases every explicit dismissal boundary", async () => {
    const [changes, confirmation, conflicts, tools, progress] = await Promise.all([
      source("ui/src/components/ChangesView.tsx"),
      source("ui/src/hooks/useCommitConfirmation.ts"),
      source("ui/src/components/ConflictEditor.tsx"),
      source("ui/src/components/RepositoryToolsView.tsx"),
      source("ui/src/components/OperationProgressDialog.tsx"),
    ]);

    expect(confirmation).toContain("lease: WriteIntentLease");
    // Cancelling still releases the confirmation and its lease; a phase-two
    // cancel of a chained add-and-commit additionally refreshes the real
    // status without reverting the added paths.
    expect(confirmation).toContain("const cancelConfirmation = () => {");
    expect(confirmation).toMatch(/const cancelConfirmation = \(\) => \{[\s\S]*?invalidatePreviewRequest[\s\S]*?storeTaskIntent\(undefined\)[\s\S]*?releaseWriteIntent\(\)/u);
    expect(changes).toContain("onCancel={cancelConfirmation}");
    expect(conflicts).toContain("lease: WriteIntentLease");
    expect(conflicts).toContain("onCancel={invalidateReviewedWrite}");
    expect(tools).toContain("actions.releaseWritePreview(undefined)");
    expect(tools).toContain("actions.releaseWritePreview(previewId)");
    expect(tools).toContain('onCancel={() => invalidateReview("patch")}');
    expect(progress).toContain("onReleaseResolvePreview(preview.previewId)");
    expect(progress).toContain("onReleaseResolvePreview(preview?.previewId)");
  });

  it("abandons pending App-owned previews without letting late responses seize a newer lease", async () => {
    const app = await source("ui/src/App.tsx");

    expect(app).toContain("const repositoryPendingWriteIntent = useRef<WriteIntentLease>()");
    expect(app).toContain("const inlineResolvePendingWriteIntent = useRef<WriteIntentLease>()");
    expect(app).toContain("repositoryPendingWriteIntent.current !== lease");
    expect(app).toContain("inlineResolvePendingWriteIntent.current !== lease");
    expect(app).toMatch(/repositoryPendingWriteIntent\.current !== lease\s*\|\| !writeIntentGate\.current\.owns\(lease\)/u);
    expect(app).toMatch(/inlineResolvePendingWriteIntent\.current !== lease\s*\|\| !writeIntentGate\.current\.owns\(lease\)/u);
  });

  it("does not release a shared lease merely because an older generation became stale", async () => {
    const [app, confirmation, conflicts] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/hooks/useCommitConfirmation.ts"),
      source("ui/src/components/ConflictEditor.tsx"),
    ]);
    const genericStaleBranches = app.match(
      /if \(operationRequestGeneration\.current !== generation \|\| operationWriteIntent\.current !== lease\) \{\s*return;\s*\}/gu,
    );

    expect(genericStaleBranches).toHaveLength(2);
    expect(confirmation).toContain("if (!previewStillCurrent(ticket)) return");
    expect(conflicts).toContain("!conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)");
  });
});
