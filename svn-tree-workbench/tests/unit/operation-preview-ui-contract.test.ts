import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("operation preview UI semantic contract", () => {
  it("uses stable detail ids for safety decisions and localizes before rendering", async () => {
    const dialogs = await source("ui/src/components/OperationDialogs.tsx");
    const app = await source("ui/src/App.tsx");

    expect(dialogs).toContain('detail.id === "accept"');
    expect(dialogs).not.toContain('detail.label.trim().toLocaleLowerCase() === "accept"');
    expect(dialogs).toContain("const displayPreview = localizeOperationPreviewForDocument(preview)");
    expect(app).toContain('previewDetail(preview, "revision-range")');
    expect(app).toContain('previewDetail(preview, "patch-bytes")');
    expect(app).toContain('previewDetail(preview, "patch-sha256")');
  });
});
