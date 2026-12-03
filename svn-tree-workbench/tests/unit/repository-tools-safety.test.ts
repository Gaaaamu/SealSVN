import { describe, expect, it } from "vitest";
import { buildPatchExportArgs, parsePatchInput } from "../../server/src/inspection-tools.js";
import { mergeDryRunNotifications } from "../../server/src/svn-service.js";
import { SvnService } from "../../server/src/svn-service.js";

describe("Repository Tools bounded previews", () => {
  it("parses complete merge notifications without treating headings as paths", () => {
    expect(mergeDryRunNotifications([
      "--- Merging r2 through r5 into '.':",
      "U    src/音频 file.txt",
      " U   .",
      "   C conflicted.txt",
      "--- Recording mergeinfo for merge of r2 through r5 into '.':",
    ].join("\n"))).toEqual([
      { columns: "U   ", path: "src/音频 file.txt" },
      { columns: " U  ", path: "." },
      { columns: "   C", path: "conflicted.txt" },
    ]);
    expect(() => mergeDryRunNotifications("Skipped 'missing.txt'"))
      .toThrow(/skipped at least one target/i);
  });

  it("rejects merge previews that exceed the exact affected-path budget", () => {
    const output = Array.from({ length: 2_001 }, (_, index) => `U    files/${index}.txt`).join("\n");
    expect(() => mergeDryRunNotifications(output)).toThrow(/2000-path safety limit/i);
  });

  it("rejects oversized patch target sets and Windows argv budgets before execution", () => {
    const paths = Array.from({ length: 257 }, (_, index) => `files/${index}.txt`);
    expect(() => parsePatchInput(paths.map((target) => `Index: ${target}`).join("\n")))
      .toThrow(/target count exceeded the safety limit/i);
    expect(() => buildPatchExportArgs(paths)).toThrow(/bounded/i);
    expect(() => buildPatchExportArgs(["a".repeat(16_001)]))
      .toThrow(/command-line safety limit/i);
  });

  it("bounds stored operation previews and zeroes evicted patch buffers", () => {
    const service = new SvnService();
    const internal = service as unknown as {
      operationPreviews: Map<string, { patchBytes?: Buffer }>;
      storeOperationPreview: (preview: Record<string, unknown>) => unknown;
    };
    const secret = Buffer.from("sensitive patch bytes", "utf8");
    const preview = (previewId: string, patchBytes?: Buffer) => ({
      previewId,
      sessionId: "bounded-session",
      basePath: process.cwd(),
      scopePath: process.cwd(),
      kind: "patch-apply",
      request: { kind: "patch-apply", patch: "" },
      preconditionHash: previewId,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      title: "Preview",
      description: "Preview",
      paths: ["file.txt"],
      details: [],
      warnings: [],
      ...(patchBytes ? { patchBytes } : {}),
    });
    internal.storeOperationPreview(preview("first", secret));
    for (let index = 0; index < 64; index += 1) {
      internal.storeOperationPreview(preview(`next-${index}`));
    }
    expect(internal.operationPreviews).toHaveLength(64);
    expect(internal.operationPreviews.has("first")).toBe(false);
    expect([...secret]).toEqual(new Array(secret.length).fill(0));
  });
});
