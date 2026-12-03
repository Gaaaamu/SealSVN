import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import * as operationOutput from "../../ui/src/lib/operation-output.js";
import * as tree from "../../ui/src/lib/tree.js";

describe("UI module export boundaries", () => {
  it("does not ship dead or test-only helpers as production APIs", async () => {
    expect(operationOutput).not.toHaveProperty("mergeOperationOutputRows");
    expect(tree).not.toHaveProperty("selectionState");
    expect(tree).not.toHaveProperty("toggleNodeSelection");

    const types = await readFile(path.resolve("ui/src/types.ts"), "utf8");
    expect(types).not.toMatch(/\b(?:interface|type)\s+PatchPath\b/u);
  });
});
