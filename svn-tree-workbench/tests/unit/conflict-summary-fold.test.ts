import { describe, expect, it } from "vitest";
import type { OperationJobEvent } from "../../ui/src/types.js";
import { foldConflictSummaryRows, parseOperationOutputEvents, reportedConflictCount } from "../../ui/src/lib/operation-output.js";
import { operationSummaryText } from "../../ui/src/i18n/operation-output-labels.js";
import { createTranslator } from "../../ui/src/i18n/index.js";

function rows(lines: readonly string[]) {
  return parseOperationOutputEvents(lines.map((text, index): OperationJobEvent => ({ sequence: index + 1, at: "", kind: "stdout", text })));
}

describe("conflict summary presentation", () => {
  const source = rows(["C    a.txt", "Updated to revision 3.", "Summary of conflicts:", "  Text conflicts: 2", "  Property conflicts: 1", "  Skipped paths: 1"]);

  it("folds the heading and its counts into one row without losing a line", () => {
    const folded = foldConflictSummaryRows(source);
    expect(folded).toHaveLength(3);
    const summary = folded[2]!;
    expect(summary).toMatchObject({ kind: "conflict-summary", action: "Conflicts", conflictCount: 3, conflict: true, tone: "conflict" });
    expect(summary.raw.split("\n")).toEqual(["Summary of conflicts:", "  Text conflicts: 2", "  Property conflicts: 1", "  Skipped paths: 1"]);
    expect(summary.id).toBe(source[2]!.id);
  });

  it("reads as one localized sentence", () => {
    const summary = foldConflictSummaryRows(source)[2]!;
    expect(operationSummaryText(summary, createTranslator("zh-CN"))).toBe("冲突汇总：文本冲突 2，属性冲突 1，已跳过路径 1");
    expect(operationSummaryText(summary, createTranslator("en-US"))).toMatch(/^Summary of conflicts: .+ 2, .+ 1, .+ 1$/u);
  });

  it("keeps a bare heading and counts the conflicts the operation reported", () => {
    const bare = rows(["Summary of conflicts:"]);
    expect(foldConflictSummaryRows(bare)).toEqual(bare);
    expect(reportedConflictCount(source)).toBe(3);
    expect(reportedConflictCount(rows(["U    a.txt"]))).toBeUndefined();
  });
});
