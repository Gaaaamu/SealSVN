import { describe, expect, it } from "vitest";
import enUS from "../../locales/en-US.json" with { type: "json" };
import zhCN from "../../locales/zh-CN.json" with { type: "json" };
import {
  OPERATION_DETAIL_LABELS,
  canonicalOperationPresentation,
  createOperationPresentation,
  normalizeOperationDetails,
} from "../../shared/operation-presentation.js";
import { createTranslator } from "../../ui/src/i18n/index.js";
import { localizeOperationPreview, visibleOperationWarnings } from "../../ui/src/i18n/operation-presentation.js";
import type { OperationPreview } from "../../ui/src/types.js";

function catalogMessage(catalog: Record<string, unknown>, key: string): string | undefined {
  return key.split(".").reduce<unknown>((current, segment) => (
    current && typeof current === "object" ? (current as Record<string, unknown>)[segment] : undefined
  ), catalog) as string | undefined;
}

describe("operation presentation semantics", () => {
  it("omits known routine instructions without hiding consequences or unknown warnings", () => {
    const presentation = createOperationPresentation("checkout", "Checkout", "", [], [
      "The repository has not been contacted yet. Its node identity and revision will be verified when the approved job starts.",
      "A failed checkout may leave a partial destination; the workbench will not delete it automatically.",
    ]);
    const preview: OperationPreview = {
      previewId: "preview", kind: "checkout", expiresAt: "2099-01-01", title: "Checkout", description: "", paths: [], details: [],
      warnings: ["Routine instruction", "Partial destination", "New server warning"], presentation,
    };
    expect(visibleOperationWarnings(preview)).toEqual(["Partial destination", "New server warning"]);
    expect(preview.warnings).toHaveLength(3);
    const { presentation: omitted, ...legacyPreview } = preview;
    expect(visibleOperationWarnings(legacyPreview)).toEqual(preview.warnings);
  });

  it("assigns every static detail label one unique stable id", () => {
    const details = Object.values(OPERATION_DETAIL_LABELS).map((label) => ({ label, value: "raw" }));
    const normalized = normalizeOperationDetails("commit", details);

    expect(new Set(normalized.map((detail) => detail.id))).toEqual(new Set(Object.keys(OPERATION_DETAIL_LABELS)));
    expect(normalized.every((detail) => detail.value.kind === "raw")).toBe(true);
  });

  it("ships title, description, label, and value catalog entries for every confirmed write kind", () => {
    const kinds = [
      "checkout", "commit", "add", "delete", "move", "rename", "update", "cleanup", "revert", "resolve", "lock", "unlock",
      "switch", "relocate", "branch", "tag", "merge", "property-set", "property-delete", "ignore", "patch-apply",
    ];
    for (const catalog of [enUS, zhCN]) {
      for (const kind of kinds) {
        expect(catalogMessage(catalog, `operation.${kind}.title`), kind).toEqual(expect.any(String));
        expect(catalogMessage(catalog, `operation.${kind}.description`), kind).toEqual(expect.any(String));
      }
      for (const variant of ["save", "save-and-resolve"]) {
        expect(catalogMessage(catalog, `operation.conflict-edit.title.${variant}`)).toEqual(expect.any(String));
        expect(catalogMessage(catalog, `operation.conflict-edit.description.${variant}`)).toEqual(expect.any(String));
      }
      for (const detailId of Object.keys(OPERATION_DETAIL_LABELS)) {
        expect(catalogMessage(catalog, `operation.detail.${detailId}`), detailId).toEqual(expect.any(String));
      }
      for (const valueId of ["included", "ignored", "runs-after-confirmation", "save-and-resolve", "save-only", "exact-path-count", "path-count"]) {
        expect(catalogMessage(catalog, `operation.value.${valueId}`), valueId).toEqual(expect.any(String));
      }
    }
  });

  it("keeps dynamic owner paths raw while making labels and counts semantic", () => {
    const [external] = normalizeOperationDetails("resolve", [{ label: "External · D:\\other-working-copy", value: "2 path(s)" }]);
    const [ignored] = normalizeOperationDetails("ignore", [{ label: "D:\\project", value: "*.tmp" }]);

    expect(external).toMatchObject({
      id: "external-working-copy",
      labelArgs: { path: "D:\\other-working-copy" },
      value: { kind: "message", id: "operation.value.path-count", args: { count: 2 } },
    });
    expect(ignored).toMatchObject({
      id: "ignore-patterns",
      labelArgs: { parent: "D:\\project" },
      value: { kind: "raw", value: "*.tmp" },
    });
  });

  it("rejects an unmapped English label instead of silently changing its meaning", () => {
    expect(() => normalizeOperationDetails("commit", [{ label: "Unexpected label", value: "raw" }]))
      .toThrow("Missing OperationDetailId");
  });

  it("binds conflict-edit variants and warnings to semantic codes", () => {
    const presentation = createOperationPresentation(
      "conflict-edit",
      "Approve Conflict Result and Resolve",
      "Replaces the exact conflicted working file with the reviewed result, then marks all conflict aspects on that path resolved.",
      [{ label: "Mode", value: "Save and mark resolved" }],
      ["SVN will mark these additional conflict aspects resolved too: text, property."],
      "save-and-resolve",
    );

    expect(presentation.title.id).toBe("operation.conflict-edit.title.save-and-resolve");
    expect(presentation.description.id).toBe("operation.conflict-edit.description.save-and-resolve");
    expect(presentation.warnings).toMatchObject([{
      code: "operation.conflict-edit.warning.additional-aspects-resolved",
      args: { aspects: "text, property" },
    }]);
  });

  it("excludes fallbacks but includes stable arguments and raw values in the canonical digest input", () => {
    const presentation = createOperationPresentation(
      "patch-apply",
      "Confirm SVN Patch Apply",
      "Apply the reviewed patch bytes to the active working-copy scope.",
      [{ label: "Patch SHA-256", value: "a".repeat(64) }],
      ["Patch application creates local working-copy changes only; review and commit them separately."],
    );
    const changedFallbacks = structuredClone(presentation);
    changedFallbacks.title.fallback = "Different English title";
    changedFallbacks.description.fallback = "Different English description";
    changedFallbacks.details[0]!.labelFallback = "Different English label";
    changedFallbacks.warnings[0]!.fallback = "Different English warning";

    expect(canonicalOperationPresentation(changedFallbacks)).toEqual(canonicalOperationPresentation(presentation));

    const changedRawValue = structuredClone(presentation);
    const detail = changedRawValue.details[0]!;
    if (detail.value.kind === "raw") detail.value.value = "b".repeat(64);
    expect(canonicalOperationPresentation(changedRawValue)).not.toEqual(canonicalOperationPresentation(presentation));
  });

  it("changes only rendered text when the locale changes", () => {
    const presentation = createOperationPresentation(
      "patch-apply",
      "Confirm SVN Patch Apply",
      "Apply the reviewed patch bytes to the active working-copy scope.",
      [{ label: "Patch SHA-256", value: "a".repeat(64) }],
      ["Patch application creates local working-copy changes only; review and commit them separately."],
    );
    const preview = {
      previewId: "preview-1",
      kind: "patch-apply" as const,
      expiresAt: "2030-01-01T00:00:00.000Z",
      title: presentation.title.fallback,
      description: presentation.description.fallback,
      paths: ["D:\\work\\file.patch"],
      details: [{ id: "patch-sha256" as const, label: "Patch SHA-256", value: "a".repeat(64) }],
      warnings: [presentation.warnings[0]!.fallback],
      presentation,
    };
    const english = localizeOperationPreview(preview, createTranslator("en-US"));
    const chinese = localizeOperationPreview(preview, createTranslator("zh-CN"));

    expect(english.title).toBe("Confirm SVN Patch Apply");
    expect(chinese.title).toBe("确认应用 SVN 补丁");
    expect(english.details[0]?.value).toBe(chinese.details[0]?.value);
    expect(english.presentation).toBe(chinese.presentation);
  });
});
