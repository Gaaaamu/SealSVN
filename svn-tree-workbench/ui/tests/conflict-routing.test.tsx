import { describe, expect, it } from "vitest";
import { conflictSideFact, routeConflict } from "../src/lib/conflict-routing";

function doc(overrides: Partial<Parameters<typeof routeConflict>[0]> = {}) {
  return {
    classification: "text",
    aspects: ["text"],
    editable: true,
    treeConflicts: [],
    ...overrides,
  };
}

describe("routeConflict", () => {
  it("sends an editable text conflict to the merge editor", () => {
    const routing = routeConflict(doc());
    expect(routing).toMatchObject({ route: "text-merge", mergeEditor: true, options: [] });
    // An editable text conflict never needs another tool to be resolved.
    expect(routing.needsExternalTool).toBe(false);
  });

  it("does not offer the merge editor when the working side is not editable text", () => {
    // a binary or oversized result must not be dropped into an empty
    // four-pane editor that cannot save it.
    const routing = routeConflict(doc({ editable: false, unavailableReason: "binary", workingState: "binary" }));
    expect(routing.route).toBe("whole-file");
    expect(routing.mergeEditor).toBe(false);
    expect(routing.options.map((option) => option.choice)).toEqual(["working", "mine-full", "theirs-full"]);
  });

  it("explains a property conflict in property terms", () => {
    const routing = routeConflict(doc({ classification: "property", aspects: ["property"], editable: false }));
    expect(routing.route).toBe("whole-file");
    expect(routing.reasonKey).toBe("conflict.route.propertyReason");
  });

  it("offers only take-incoming when Update was blocked by an unversioned local file or directory", () => {
    for (const kind of ["dir", "file"]) {
      const obstructed = routeConflict(doc({
        classification: "tree",
        aspects: ["tree"],
        editable: false,
        treeConflicts: [{ operation: "update", action: "add", reason: "unversioned", kind }],
      }));
      expect(obstructed.route).toBe("tree");
      expect(obstructed.mergeEditor).toBe(false);
      expect(obstructed.reasonKey).toBe("conflict.route.obstructedReason");
      // Keeping the current tree state would leave the incoming item scheduled for deletion.
      expect(obstructed.options.map((option) => option.choice)).toEqual(["merge-directories"]);
    }

    // A second tree conflict on the same path is not that shape.
    const unsupported = routeConflict(doc({
      classification: "tree",
      aspects: ["tree"],
      editable: false,
      treeConflicts: [{}, {}],
    }));
    expect(unsupported.options.map((option) => option.choice)).toEqual(["working"]);
  });

  it("merges the text of a text-and-property conflict in the editor", () => {
    // The editor can fix the content; marking resolved then asks the user to
    // acknowledge the property aspect too, which the server requires.
    expect(routeConflict(doc({ classification: "combined", aspects: ["text", "property"] }))).toMatchObject({ route: "text-merge", mergeEditor: true, options: [] });
    // A tree aspect still needs its actions described, so it stays routed.
    expect(routeConflict(doc({ classification: "combined", aspects: ["text", "tree"] })).mergeEditor).toBe(false);
  });

  it("keeps other tree shapes and combined conflicts on working-state resolution", () => {
    for (const treeConflicts of [[{ operation: "merge", action: "delete", kind: "dir" }], [{ operation: "update", action: "edit", reason: "deleted", kind: "file" }]]) {
      expect(routeConflict(doc({ classification: "tree", aspects: ["tree"], editable: false, treeConflicts })).options.map((option) => option.choice)).toEqual(["working"]);
    }
    expect(routeConflict(doc({ classification: "combined", aspects: ["text", "property"], editable: false })).options.map((option) => option.choice)).toEqual(["working"]);
  });

  it("never offers a choice the server cannot execute", () => {
    for (const classification of ["text", "binary", "property", "tree", "combined"]) {
      const routing = routeConflict(doc({
        classification,
        aspects: classification === "combined" ? ["text", "property"] : [classification === "combined" ? "text" : classification],
        editable: false,
        unavailableReason: classification === "text" ? "too-large" : undefined,
      }));
      for (const option of routing.options) {
        expect(["working", "mine-full", "theirs-full", "merge-directories"]).toContain(option.choice);
        // Every option carries the copy keys its surface needs.
        expect(option.labelKey).toMatch(/^conflict\.route\.option\./u);
        expect(option.consequenceKey).toMatch(/^conflict\.route\.option\./u);
      }
    }
  });

  it("marks the destructive whole-file choices so the surface can warn", () => {
    const routing = routeConflict(doc({ editable: false, workingState: "binary" }));
    const tones = Object.fromEntries(routing.options.map((option) => [option.choice, option.tone]));
    // Keeping the working content destroys nothing; overwriting one side does.
    expect(tones.working).toBe("safe");
    expect(tones["mine-full"]).toBe("destructive");
    expect(tones["theirs-full"]).toBe("destructive");
  });
});

describe("conflictSideFact", () => {
  it("reports what is known about a side without reading its bytes", () => {
    expect(conflictSideFact(undefined)).toEqual({ kind: "missing" });
    expect(conflictSideFact({ state: "binary", byteLength: 4096 })).toEqual({ kind: "binary", byteLength: 4096 });
    expect(conflictSideFact({ state: "too-large", byteLength: 9_000_000 }))
      .toEqual({ kind: "too-large", byteLength: 9_000_000 });
  });

  it("counts text lines the same way the editor does", () => {
    expect(conflictSideFact({ state: "text", text: "a\nb\n", byteLength: 4, encoding: "UTF-8" }))
      .toEqual({ kind: "text", lines: 2, encoding: "UTF-8" });
    // A missing final newline does not invent an extra line.
    expect(conflictSideFact({ state: "text", text: "a\nb", byteLength: 3 })).toEqual({ kind: "text", lines: 2 });
    expect(conflictSideFact({ state: "text", text: "", byteLength: 0 })).toEqual({ kind: "text", lines: 0 });
  });
});
