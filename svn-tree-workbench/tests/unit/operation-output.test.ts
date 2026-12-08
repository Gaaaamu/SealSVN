import { describe, expect, it } from "vitest";
import type { OperationJobEvent } from "../../ui/src/types.js";
import {
  foldConflictSummaryRows,
  mergeOperationEventPages,
  normalizeOperationPath,
  overlayPostflightConflicts,
  parseOperationOutputEvents,
} from "../../ui/src/lib/operation-output.js";

function event(
  sequence: number,
  text: string,
  kind: Extract<OperationJobEvent["kind"], "stdout" | "stderr"> = "stdout",
): OperationJobEvent {
  return {
    sequence,
    at: `2026-07-23T12:00:${String(sequence).padStart(2, "0")}.000Z`,
    kind,
    text,
  };
}

describe("operation output parser", () => {
  it("parses update content, property, history, lock, tree, external, and Unicode path columns", () => {
    const rows = parseOperationOutputEvents([
      event(1, "Updating '.':"),
      event(2, "A    docs/新增 文档.md"),
      event(3, " U   settings with spaces.ini"),
      event(4, "D    obsolete.txt"),
      event(5, "C    text conflict.txt"),
      event(6, " G   merged properties.txt"),
      event(7, "   C tree conflict"),
      event(8, "A  + copied with history.txt"),
      event(9, "U B  lock broken.txt"),
      event(10, "E    already existed.txt"),
      event(11, "R    replaced.txt"),
      event(12, "X    vendor/external"),
      event(13, "Updated to revision 42."),
      event(14, " C   property conflict.txt"),
    ]);

    expect(rows.map(({ id, action, path }) => ({ id, action, path }))).toEqual([
      { id: "operation-event-1", action: "Updating", path: "." },
      { id: "operation-event-2", action: "Added", path: "docs/新增 文档.md" },
      { id: "operation-event-3", action: "Updated", path: "settings with spaces.ini" },
      { id: "operation-event-4", action: "Deleted", path: "obsolete.txt" },
      { id: "operation-event-5", action: "Conflicted", path: "text conflict.txt" },
      { id: "operation-event-6", action: "Merged", path: "merged properties.txt" },
      { id: "operation-event-7", action: "Conflicted", path: "tree conflict" },
      { id: "operation-event-8", action: "Added", path: "copied with history.txt" },
      { id: "operation-event-9", action: "Updated", path: "lock broken.txt" },
      { id: "operation-event-10", action: "Existed", path: "already existed.txt" },
      { id: "operation-event-11", action: "Replaced", path: "replaced.txt" },
      { id: "operation-event-12", action: "External", path: "vendor/external" },
      { id: "operation-event-13", action: "Completed", path: "Updated to revision 42." },
      { id: "operation-event-14", action: "Conflicted", path: "property conflict.txt" },
    ]);
    expect(rows[2]?.columns).toMatchObject({ content: null, properties: "U" });
    expect(rows[4]).toMatchObject({ actionCode: "C", conflict: true, tone: "conflict" });
    expect(rows[5]?.columns).toMatchObject({ content: null, properties: "G" });
    expect(rows[6]?.columns).toMatchObject({ treeConflict: true });
    expect(rows[7]?.columns).toMatchObject({ copiedWithHistory: true });
    expect(rows[8]?.columns).toMatchObject({ lockBroken: true });
    expect(rows[12]).toMatchObject({ kind: "revision", revision: 42 });
    expect(rows[13]).toMatchObject({
      actionCode: "C",
      conflict: true,
      columns: expect.objectContaining({ content: null, properties: "C" }),
    });
  });

  it("parses commit paths, binary adds, transfer phases, and committed revision", () => {
    const rows = parseOperationOutputEvents([
      event(20, "Sending        src/error report.ts"),
      event(21, "Adding         assets/warning notes.txt"),
      event(22, "Adding  (bin)  assets/声音.wav"),
      event(23, "Deleting       old path.txt"),
      event(24, "Replacing      config/default.ini"),
      event(25, "Transmitting file data ..done"),
      event(26, "Committing transaction..."),
      event(27, "Committed revision 81."),
    ]);

    expect(rows.map(({ action, path }) => ({ action, path }))).toEqual([
      { action: "Sending", path: "src/error report.ts" },
      { action: "Adding", path: "assets/warning notes.txt" },
      { action: "Adding", path: "assets/声音.wav" },
      { action: "Deleting", path: "old path.txt" },
      { action: "Replacing", path: "config/default.ini" },
      { action: "Transmitting", path: "file data ..done" },
      { action: "Committing", path: "transaction..." },
      { action: "Completed", path: "Committed revision 81." },
    ]);
    expect(rows[2]?.binary).toBe(true);
    expect(rows[7]?.revision).toBe(81);
  });

  it("parses conflict summaries and explicit diagnostics without promoting bare stderr", () => {
    const rows = parseOperationOutputEvents([
      event(30, "Summary of conflicts:"),
      event(31, "  Text conflicts: 2"),
      event(32, "  Property conflicts: 1"),
      event(33, "  Tree conflicts: 0"),
      event(34, "  Skipped paths: 3"),
      event(35, "svn: warning: W155010: The node was not found.", "stderr"),
      event(36, "svn: E155015: Aborting commit due to unresolved conflicts.", "stderr"),
      event(37, "A future SVN line we do not know yet"),
      { ...event(38, "Unclassified stderr diagnostic", "stderr"), activityState: "warning" },
      { sequence: 39, at: "2026-07-23T12:00:39.000Z", kind: "message", text: "Validating" },
      event(40, "   "),
    ]);

    expect(rows).toHaveLength(9);
    expect(rows[0]).toMatchObject({ action: "Conflicts", conflict: true });
    expect(rows[1]).toMatchObject({ action: "Text conflicts", conflictCount: 2, tone: "conflict" });
    expect(rows[3]).toMatchObject({ action: "Tree conflicts", conflictCount: 0, tone: "default" });
    expect(rows[4]).toMatchObject({ action: "Skipped paths", conflictCount: 3, tone: "warning" });
    expect(rows[5]).toMatchObject({ kind: "warning", action: "Warning" });
    expect(rows[6]).toMatchObject({ kind: "error", action: "Error" });
    expect(rows[7]).toMatchObject({
      kind: "output",
      action: "Output",
      path: "A future SVN line we do not know yet",
    });
    expect(rows[8]).toMatchObject({
      kind: "output",
      action: "Diagnostic",
      stream: "stderr",
      tone: "default",
    });
  });

  it("merges overlapping cursor pages by sequence and lets the newest copy settle metadata", () => {
    const previous: OperationJobEvent[] = [
      { ...event(1, "Updating '.'"), activityState: "running" },
      event(2, "U    one.txt"),
    ];
    const incoming: OperationJobEvent[] = [
      { ...event(2, "U    one.txt"), activityState: "succeeded" },
      event(3, "U    two.txt"),
    ];

    const events = mergeOperationEventPages(previous, incoming);
    const rows = parseOperationOutputEvents(events);

    expect(events.map(({ sequence }) => sequence)).toEqual([1, 2, 3]);
    expect(events[1]?.activityState).toBe("succeeded");
    expect(rows.map(({ id }) => id)).toEqual([
      "operation-event-1",
      "operation-event-2",
      "operation-event-3",
    ]);
  });

  it("overlays only exact normalized postflight paths and synthesizes missing conflict rows", () => {
    const rows = parseOperationOutputEvents([
      event(1, "U    ./folder\\conflict file.txt"),
      event(2, "U    other/folder/conflict file.txt"),
      event(3, "C    already-reported.txt"),
    ]);
    const overlaid = overlayPostflightConflicts(rows, [
      { path: "folder/conflict file.txt" },
      "missing/冲突.txt",
      "./folder\\conflict file.txt",
    ]);

    expect(overlaid.filter(({ postflightConflict }) => postflightConflict)).toEqual([
      expect.objectContaining({
        id: "operation-event-1",
        path: "./folder\\conflict file.txt",
        synthetic: false,
      }),
      expect.objectContaining({
        id: `postflight-conflict-${encodeURIComponent("missing/冲突.txt")}`,
        path: "missing/冲突.txt",
        synthetic: true,
      }),
    ]);
    expect(overlaid.find(({ id }) => id === "operation-event-2")?.postflightConflict).toBe(false);
    expect(overlaid.find(({ id }) => id === "operation-event-3")).toMatchObject({
      conflict: true,
      postflightConflict: false,
    });

    const refreshed = overlayPostflightConflicts(overlaid, ["already-reported.txt"]);
    expect(refreshed.filter(({ postflightConflict }) => postflightConflict)).toEqual([
      expect.objectContaining({
        id: "operation-event-3",
        path: "already-reported.txt",
        synthetic: false,
      }),
    ]);
    expect(refreshed.some(({ synthetic }) => synthetic)).toBe(false);
  });

  it("marks a reported conflict resolved on its own row, keeping the remaining ones", () => {
    const rows = parseOperationOutputEvents([
      event(1, "C    first conflict.txt"),
      event(2, "C    second conflict.txt"),
      event(3, "Summary of conflicts:"),
      event(4, "  Text conflicts: 2"),
    ]);
    const overlaid = overlayPostflightConflicts(
      rows,
      ["second conflict.txt"],
      ["first conflict.txt"],
    );

    // The row SVN reported stays, struck through, and a resolved row follows.
    expect(overlaid.find(({ id }) => id === "operation-event-1")).toMatchObject({
      action: "Conflicted",
      conflict: true,
      postflightConflict: false,
      tone: "resolved",
    });
    expect(overlaid.filter(({ synthetic }) => synthetic)).toEqual([expect.objectContaining({
      action: "Resolved",
      path: "first conflict.txt",
      tone: "success",
    })]);
    expect(overlaid.find(({ path }) => path === "second conflict.txt")).toMatchObject({
      postflightConflict: true,
      tone: "conflict",
    });
    // One conflict is left, so the summary still calls for attention.
    expect(foldConflictSummaryRows(overlaid).find(({ kind }) => kind === "conflict-summary")).toMatchObject({ kind: "conflict-summary", tone: "conflict" });

    // The working copy no longer reports either conflict.
    const done = overlayPostflightConflicts(rows, [], [], true);
    expect(done.filter(({ tone }) => tone === "conflict")).toEqual([]);
    expect(done.filter(({ kind }) => kind === "path").map(({ action, tone }) => [action, tone])).toEqual([
      ["Conflicted", "resolved"], ["Conflicted", "resolved"], ["Resolved", "success"], ["Resolved", "success"],
    ]);
    expect(foldConflictSummaryRows(done).find(({ kind }) => kind === "conflict-summary")).toMatchObject({ kind: "conflict-summary", tone: "resolved" });
  });

  it("appends a resolved row for a path the operation did not report", () => {
    const rows = parseOperationOutputEvents([event(1, "U    updated.txt")]);
    const overlaid = overlayPostflightConflicts(rows, [], ["resolved elsewhere.txt"]);

    expect(overlaid.find(({ id }) => id.startsWith("postflight-resolved-"))).toMatchObject({
      action: "Resolved",
      path: "resolved elsewhere.txt",
      tone: "success",
      synthetic: true,
    });
  });

  it("normalizes separators and dot segments without suffix or case-folded matching", () => {
    expect(normalizeOperationPath(".\\folder\\child\\..\\file.txt")).toBe("folder/file.txt");
    expect(normalizeOperationPath("c:\\Repo\\file.txt")).toBe("C:/Repo/file.txt");
    expect(normalizeOperationPath("//server/share/./file.txt")).toBe("//server/share/file.txt");
    expect(normalizeOperationPath("other/folder/file.txt")).not.toBe(normalizeOperationPath("folder/file.txt"));
    expect(normalizeOperationPath("Folder/file.txt")).not.toBe(normalizeOperationPath("folder/file.txt"));
  });
});
