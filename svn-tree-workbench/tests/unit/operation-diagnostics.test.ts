import { describe, expect, it } from "vitest";
import { groupOperationDiagnostics, operationDisplayPath, withOperationFailure, workingCopyRootRepositoryPath } from "../../ui/src/lib/operation-diagnostics.js";
import { parseOperationOutputEvents } from "../../ui/src/lib/operation-output.js";

function output(lines: readonly string[]) {
  return parseOperationOutputEvents(lines.map((text, index) => ({ sequence: index + 1, at: "", kind: "stderr" as const, text })));
}

describe("SVN result diagnostic grouping", () => {
  it("presents one file and leaf cause for a wrapped commit chain while retaining all evidence", () => {
    const lines = [
      "svn: E195022: Commit failed (details follow):",
      "svn: E195022: File 'C:\\fixture\\assets\\声音 clip.uasset' could not be prepared",
      "svn: E160038: While preparing 'C:\\fixture\\assets\\声音 clip.uasset':",
      "svn: E160038: '/svn/repo/!svn/txr/11-1/trunk/assets/声音 clip.uasset': Representation is being written by another process",
    ];
    const raw = output(lines);
    const rows = groupOperationDiagnostics(raw, "C:/fixture");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "error", path: "assets/声音 clip.uasset", diagnostic: {
      reason: "Representation is being written by another process",
      codes: ["E195022", "E160038"], lines,
    } });
    expect(raw.map((row) => row.raw)).toEqual(lines);
  });

  it("keeps independent paths with the same error code distinct among normal update rows", () => {
    const rows = groupOperationDiagnostics(output([
      "U    first.txt", "svn: E155011: File 'one.txt' is out of date", "svn: E155011: File 'two.txt' is out of date", "U    last.txt",
    ]));
    expect(rows.map((row) => row.kind)).toEqual(["path", "error", "error", "path"]);
    expect(rows.filter((row) => row.diagnostic).map((row) => row.path)).toEqual(["one.txt", "two.txt"]);
    expect(rows[1]?.diagnostic?.reasonKey).toBe("operationProgress.errorOutOfDate");
  });

  it.each([
    ["absolute", "C:\\fixture\\docs\\a.txt", "docs/a.txt", "conflict"],
    ["relative", "docs/a.txt", "docs/a.txt", "tree-conflict"],
  ])("localizes an %s 'remains in conflict' commit abort", (_label, quoted, display, flavour) => {
    const rows = groupOperationDiagnostics(output([
      "svn: E155015: Commit failed (details follow):",
      `svn: E155015: Aborting commit: '${quoted}' remains in ${flavour}`,
    ]), "C:/fixture");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.path).toBe(display);
    expect(rows[0]?.diagnostic?.reasonKey).toBe("operationProgress.errorRemainsInConflict");
  });

  it("counts one out-of-date node once when SVN echoes its repository path", () => {
    const rows = groupOperationDiagnostics(output([
      "svn: E155011: Commit failed (details follow):",
      "svn: E155011: File 'C:\\fixture\\src\\a.txt' is out of date",
      "svn: E160028: File '/trunk/src/a.txt' is out of date",
    ]), "C:/fixture", "trunk");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.path).toBe("src/a.txt");
    expect(rows[0]?.diagnostic?.codes).toEqual(["E155011", "E160028"]);
    expect(rows[0]?.diagnostic?.reasonKey).toBe("operationProgress.errorOutOfDate");
  });

  it("keeps repository paths separate unless they provably name the same node and cause", () => {
    const lines = [
      "svn: E155011: File 'C:\\fixture\\b.txt' is out of date",
      "svn: E160028: File '/trunk/other/b.txt' is out of date",
      "svn: E155011: File 'C:\\fixture\\c.txt' is out of date",
      "svn: E160013: File '/trunk/c.txt' not found",
    ];
    expect(groupOperationDiagnostics(output(lines), "C:/fixture", "trunk").map((row) => row.path))
      .toEqual(["b.txt", "/trunk/other/b.txt", "c.txt", "/trunk/c.txt"]);
    // Without a proven repository path nothing is folded.
    expect(groupOperationDiagnostics(output(lines.slice(0, 1).concat("svn: E160028: File '/trunk/b.txt' is out of date")), "C:/fixture"))
      .toHaveLength(2);
  });

  it("derives the working-copy root repository path from the scope info", () => {
    const info = { workingCopyRoot: "C:\\wc", repositoryRoot: "file:///r", repositoryUuid: "u", revision: 1 };
    expect(workingCopyRootRepositoryPath({ ...info, scopePath: "C:\\wc", repositoryUrl: "file:///r/trunk" })).toBe("trunk");
    expect(workingCopyRootRepositoryPath({ ...info, scopePath: "C:\\wc\\sub dir", repositoryUrl: "file:///r/trunk/sub%20dir" })).toBe("trunk");
    expect(workingCopyRootRepositoryPath({ ...info, scopePath: "C:\\wc", repositoryUrl: "file:///r" })).toBe("");
    expect(workingCopyRootRepositoryPath({ ...info, scopePath: "C:\\wc\\x", repositoryUrl: "file:///r/trunk/y" })).toBeUndefined();
  });

  it("does not conflate repeated failures for the same path or unrecognized causes", () => {
    const rows = groupOperationDiagnostics(output([
      "svn: E195022: Commit failed (details follow):", "svn: E155011: File 'one.txt' is out of date",
      "svn: E195022: Commit failed (details follow):", "svn: E155011: File 'one.txt' is out of date",
      "svn: E999001: An unfamiliar failure", "svn: E999001: A different unfamiliar failure",
    ]));
    expect(rows).toHaveLength(4);
    expect(rows[2]?.diagnostic?.reason).toBe("An unfamiliar failure");
    expect(rows[3]?.diagnostic?.reason).toBe("A different unfamiliar failure");
  });

  it("handles general errors without inventing a path or hiding diagnostic text", () => {
    const [row] = groupOperationDiagnostics(output(["svn: E170013: Unable to connect to a repository at URL 'https://example.invalid/svn'"]));
    expect(row?.path).toBe("https://example.invalid/svn");
    expect(row?.diagnostic?.reason).toBe("Unable to connect to a repository at URL");
    expect(row?.diagnostic?.lines[0]).toContain("https://example.invalid/svn");
    const [general] = groupOperationDiagnostics(output(["svn: E000013: Permission denied"]));
    expect(general?.path).toBe("");
    expect(general?.diagnostic?.reason).toBe("Permission denied");
  });

  it("preserves warnings and bare stderr without labeling them as errors", () => {
    const rows = output(["svn: warning: W155010: The node was not found.", "Additional diagnostic text"]);
    expect(groupOperationDiagnostics(rows)).toEqual(rows);
  });

  it("never strips a different root or matches paths by filename", () => {
    expect(operationDisplayPath("C:\\fixture\\assets\\one.txt", "C:/fixture")).toBe("assets/one.txt");
    expect(operationDisplayPath("C:/fixture-other/assets/one.txt", "C:/fixture")).toBe("C:/fixture-other/assets/one.txt");
    expect(operationDisplayPath("assets/one.txt", "C:/fixture")).toBe("assets/one.txt");
  });

  it("keeps apostrophes in paths and does not absorb an unrelated error into a context chain", () => {
    const [file] = groupOperationDiagnostics(output(["svn: E000013: Can't open file 'C:/fixture/user's clip.txt': Permission denied"]), "C:/fixture");
    expect(file?.path).toBe("user's clip.txt");
    expect(file?.diagnostic?.reason).toBe("Permission denied");
    const rows = groupOperationDiagnostics(output([
      "svn: E999001: An unfamiliar failure",
      "svn: E160038: While preparing 'one.txt':",
      "svn: E000013: Permission denied",
    ]));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.diagnostic?.reason).toBe("An unfamiliar failure");
    expect(rows[1]?.diagnostic?.reason).toBe("Permission denied");
  });

  it("updates a group when the next transcript page delivers its leaf cause", () => {
    const lines = ["svn: E195022: Commit failed (details follow):", "svn: E155011: File 'one.txt' is out of date"];
    expect(groupOperationDiagnostics(output(lines.slice(0, 1)))[0]?.id).toBe(groupOperationDiagnostics(output(lines))[0]?.id);
    expect(groupOperationDiagnostics(output(lines))[0]?.diagnostic?.lines).toEqual(lines);
  });

  it("makes a preflight failure readable when there was no process output, without repeating a streamed error", () => {
    const rows = groupOperationDiagnostics(withOperationFailure([], "Selected file content changed after preview; review again."));
    expect(rows[0]?.diagnostic?.reason).toBe("Selected file content changed after preview; review again.");
    const streamed = output(["svn: E155011: File 'one.txt' is out of date"]);
    expect(withOperationFailure(streamed, "SVN command failed")).toBe(streamed);
    const multiline = ["svn: E195022: Commit failed (details follow):", "svn: E155011: File 'one.txt' is out of date"];
    const grouped = groupOperationDiagnostics(withOperationFailure([], multiline.join("\n")));
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.diagnostic?.lines).toEqual(multiline);
    expect(grouped[0]?.path).toBe("one.txt");
  });
});
