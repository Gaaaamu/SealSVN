import type { ConflictWritePreview, OperationPreview } from "../types.js";
import type { MessageKey } from "./types.js";
import { createTranslator, DEFAULT_LOCALE, isLocale } from "./index.js";

type Translator = ReturnType<typeof createTranslator>;

/** SVN depth values shown with the same names the operation form offers. */
const DEPTH_VALUE_KEYS: Readonly<Record<string, MessageKey>> = {
  working: "operationForm.depthWorking",
  infinity: "operationForm.depthInfinity",
  immediates: "operationForm.depthImmediates",
  files: "operationForm.depthFiles",
  empty: "operationForm.depthEmpty",
};

/**
 * "." in a preview or result is the session scope itself. It is the working
 * copy root unless the session was opened on a subdirectory.
 */
export function scopeRootLabel(
  info: { scopePath: string; workingCopyRoot: string } | undefined,
  translate: Translator,
): string {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/u, "").toLocaleLowerCase();
  if (!info || normalize(info.scopePath) === normalize(info.workingCopyRoot)) return translate("confirmation.workingCopyRoot");
  const root = `${normalize(info.workingCopyRoot)}/`;
  const scope = info.scopePath.replaceAll("\\", "/");
  return normalize(scope).startsWith(root)
    ? translate("confirmation.scopeRoot", { path: scope.slice(root.length).replace(/\/+$/u, "") })
    : translate("confirmation.workingCopyRoot");
}

const RESOLUTION_ACTIONS: Readonly<Record<string, MessageKey>> = {
  working: "confirmation.resolution.working",
  "merge-directories": "confirmation.resolution.mergeDirectories",
  "mine-full": "confirmation.resolution.mineFull",
  "theirs-full": "confirmation.resolution.theirsFull",
  "mine-conflict": "confirmation.resolution.mineConflict",
  "theirs-conflict": "confirmation.resolution.theirsConflict",
};

export function resolutionActionLabel(choice: string | undefined, translate: Translator): string | undefined {
  const key = choice && RESOLUTION_ACTIONS[choice];
  return key ? translate(key) : undefined;
}

// This is a required next step, not a warning about lost content.
export function operationFollowUp(preview: OperationPreview): string | undefined {
  const index = preview.presentation?.warnings.findIndex((warning) => warning.code === "operation.resolve.warning.merge-directories");
  return index !== undefined && index >= 0 ? preview.warnings[index] : undefined;
}

// These describe routine workflow or implementation rather than a consequence
// specific to the selection. Unknown warnings remain visible.
const ROUTINE_WARNING_CODES = new Set([
  "operation.add.warning.paths-not-committed",
  "operation.checkout.warning.repository-verified-after-start",
  "operation.update.warning.conflicts-postponed",
  "operation.switch.warning.conflicts-postponed",
  "operation.move.warning.case-only-temporary-path",
  "operation.rename.warning.case-only-temporary-path",
  "operation.relocate.warning.same-repository-uuid",
  "operation.relocate.warning.credential-lease-reset",
  "operation.merge.warning.local-changes-only",
  "operation.property-set.warning.local-properties-only",
  "operation.property-delete.warning.local-properties-only",
  "operation.patch-apply.warning.local-changes-only",
  "operation.recovery-restore.warning.local-content-only",
]);

export function visibleOperationWarnings(preview: OperationPreview | ConflictWritePreview): string[] {
  return preview.warnings.filter((_, index) => !ROUTINE_WARNING_CODES.has(preview.presentation?.warnings[index]?.code ?? ""));
}

const INTERNAL_DETAIL_IDS = new Set([
  "canonical-working-copy-root", "canonical-absolute-victim", "remote-validation",
  "result-sha256", "message-sha256", "dry-run-sha256", "value-sha256", "patch-sha256",
  "result-bytes", "message-bytes", "value-bytes", "patch-bytes", "temporary-intermediate",
]);

export function visibleOperationDetails(preview: OperationPreview | ConflictWritePreview) {
  // Selection counts already accompany the path list on confirmation surfaces.
  return preview.details.filter((detail) => detail.id !== "selection" && (!detail.id || !INTERNAL_DETAIL_IDS.has(detail.id)));
}

function translatePresentationMessage(
  translate: Translator,
  id: string,
  args: Readonly<Record<string, string | number>>,
  fallback: string,
): string {
  try {
    return translate(id as MessageKey, args);
  } catch {
    // Compatibility fallback for a stale server preview. Production previews
    // are covered by the exhaustive catalog contract in localization tests.
    return fallback;
  }
}

export function localizeOperationPreview<T extends OperationPreview | ConflictWritePreview>(preview: T, translate: Translator): T {
  if (!preview.presentation) return preview;
  const presentation = preview.presentation;
  return {
    ...preview,
    title: translatePresentationMessage(translate, presentation.title.id, presentation.title.args, presentation.title.fallback),
    description: translatePresentationMessage(
      translate,
      presentation.description.id,
      presentation.description.args,
      presentation.description.fallback,
    ),
    details: presentation.details.map((detail) => ({
      id: detail.id,
      label: translatePresentationMessage(translate, `operation.detail.${detail.id}`, detail.labelArgs, detail.labelFallback),
      value: detail.value.kind === "raw"
        ? (detail.id === "depth" && DEPTH_VALUE_KEYS[detail.value.value] ? translate(DEPTH_VALUE_KEYS[detail.value.value]!) : detail.value.value)
        : translatePresentationMessage(translate, detail.value.id, detail.value.args, detail.value.fallback),
      tone: detail.tone,
    })),
    warnings: presentation.warnings.map((warning) => translatePresentationMessage(
      translate,
      warning.code,
      warning.args,
      warning.fallback,
    )),
  } as T;
}

export function localizeOperationPreviewForDocument<T extends OperationPreview | ConflictWritePreview>(preview: T): T {
  const candidate = document.documentElement.lang;
  const locale = isLocale(candidate) ? candidate : DEFAULT_LOCALE;
  return localizeOperationPreview(preview, createTranslator(locale));
}
