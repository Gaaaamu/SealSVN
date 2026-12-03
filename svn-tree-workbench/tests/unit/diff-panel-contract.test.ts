import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const componentUrl = new URL("../../ui/src/components/DiffPanel.tsx", import.meta.url);
const logicUrl = new URL("../../ui/src/lib/diff-view.ts", import.meta.url);
const stylesUrl = new URL("../../ui/src/styles.css", import.meta.url);

// STATIC COUPLING REGISTRY:
// These checks keep the production component wired to the behavior exercised in
// diff-view.test.ts. Browser QA covers the rendered 20k-line interaction path.
describe("DiffPanel large-diff wiring", () => {
  it("uses a bounded render window without rebuilding full-copy content", async () => {
    const source = await readFile(componentUrl, "utf8");

    expect(source).toContain("diffRenderWindow(textLines.length, viewport)");
    expect(source).toContain("visibleLines.map");
    expect(source).toContain("observeVirtualViewport");
    expect(source).toContain("aria-rowcount={diff.lines.length + 1}");
    expect(source).toContain("copyRawDiff(diff.raw, navigator.clipboard)");
    expect(source).toContain("diffCopyRequestIsCurrent(copyRequestGate.current, ticket, copyContext)");
    expect(source).toContain("matchingDiffLineIndexes(textLines, query)");
    expect(source).toContain('event.key.toLowerCase() !== "f"');
    expect(source).toContain("shouldNavigateDiffSearch(");
    expect(source).toContain('clearLabel={t("diff.clearSearch")}');
  });

  it("keeps virtual rows positioned inside a full-height spacer", async () => {
    const [logic, styles] = await Promise.all([
      readFile(logicUrl, "utf8"),
      readFile(stylesUrl, "utf8"),
    ]);

    expect(logic).toContain("DIFF_ROW_HEIGHT = 20");
    expect(logic).toContain("DIFF_FIXED_COLUMNS_WIDTH = 116");
    expect(styles).toMatch(/\.diff-table\s*\{[^}]*line-height:\s*20px;/su);
    expect(styles).toMatch(/\.diff-line\s*\{[^}]*min-height:\s*20px;[^}]*grid-template-columns:\s*48px 48px 20px /su);
    expect(styles).toMatch(/\.diff-table__spacer\s*\{[^}]*position:\s*relative;/su);
    expect(styles).toMatch(/\.diff-table--virtual \.diff-line\s*\{[^}]*position:\s*absolute;[^}]*height:\s*20px;/su);
    expect(styles).toContain(".panel-header__actions .diff-panel__copy { display: inline-flex; }");
  });
});

describe("DiffPanel accessibility contract", () => {
  it("describes the four diff columns for virtual and non-virtual rows", async () => {
    const source = await readFile(componentUrl, "utf8");

    expect(source).toContain('role="table"');
    expect(source).toContain("aria-rowcount={diff.lines.length + 1}");
    expect(source).toContain("aria-colcount={4}");
    expect(source.match(/role="rowgroup"/gu)).toHaveLength(2);
    expect(source.match(/role="columnheader"/gu)).toHaveLength(4);
    expect(source.match(/role="cell"/gu)).toHaveLength(4);
    for (const columnIndex of [1, 2, 3, 4]) {
      expect(source.match(new RegExp(`aria-colindex=\\{${columnIndex}\\}`, "gu")))
        .toHaveLength(2);
    }
    expect(source).toContain('class="sr-only" role="rowgroup"');
    expect(source).toContain('role="row" aria-rowindex={1}');
    expect(source).toContain("aria-rowindex={absoluteIndex + 2}");
    expect(source).toContain(
      'class={renderWindow.virtualized ? "diff-table__spacer" : undefined}',
    );
    expect(source).toContain(
      "? visibleLines.map((line, index) => (",
    );
    expect(source).toContain(
      ": diff.lines.map((line, index) => renderLine(line, index))",
    );
  });
});
