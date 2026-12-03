import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath) {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("release benchmark localization boundary", () => {
  it("uses stable incoming-control test IDs instead of English accessible labels", async () => {
    const [benchmark, incoming, primitives] = await Promise.all([
      source("scripts/run-incoming-virtual-benchmark.mjs"),
      source("ui/src/components/IncomingChangesView.tsx"),
      source("ui/src/components/primitives.tsx"),
    ]);

    expect(benchmark).toContain('[data-testid="incoming-changes-grid"]');
    expect(benchmark).toContain('[data-testid="incoming-working-copy-select"]');
    expect(benchmark).toContain('[data-testid="incoming-working-copy-toggle"]');
    expect(benchmark).toContain('[data-testid="incoming-filter"]');
    expect(benchmark).not.toContain('Select incoming changes in ');
    expect(benchmark).not.toContain('Filter incoming paths');
    expect(incoming).toContain('inputTestId="incoming-filter"');
    expect(incoming).toContain('"incoming-working-copy-select"');
    expect(primitives).toContain("inputTestId?: string;");
    expect(primitives).toContain("testId?: string;");
  });
});
