import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createThirdPartyNotices } from "../../scripts/generate-third-party-notices.mjs";

describe("third-party notice generation", () => {
  it("matches the committed notice and covers every shipped runtime family", async () => {
    const generated = await createThirdPartyNotices();
    const committed = await readFile(path.resolve("THIRD_PARTY_NOTICES.md"), "utf8");

    expect(generated.content).toBe(committed);
    expect(new Set(generated.packageIds).size).toBe(generated.packageIds.length);
    expect(generated.packageIds).toEqual(expect.arrayContaining([
      "@modelcontextprotocol/sdk@1.29.0",
      "@nodable/entities@3.0.0",
      "@vscode/codicons@0.0.45",
      "electron@37.10.3",
      "lucide-preact@1.25.0",
      "preact@10.29.7",
    ]));
    expect(generated.packageIds.some((identity) => identity.startsWith("vitest@"))).toBe(false);
    expect(generated.content).toContain("Copyright (c) 2026 Nodable");
    expect(generated.content).toContain("d2070d76a8ba07e6c7fa142caeb51ffd756e47eb");
    expect(generated.content).not.toContain("Flaticon");
  });
});
