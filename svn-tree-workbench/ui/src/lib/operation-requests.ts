import type { OperationPreview } from "../types.js";
import type { RepositoryOperationPreview } from "../components/RepositoryToolsView.js";
import type { OperationDetailId } from "../../../shared/operation-presentation.js";
import type { PropertyChange } from "../components/RepositoryToolsView.js";
import { localizeOperationPreviewForDocument, visibleOperationWarnings, visibleOperationDetails } from "../i18n/operation-presentation.js";
import type { OperationRequest } from "../types.js";

/**
 * Turns a repository-tools property change into the operation it performs.
 * Extracted from the shell so the shell keeps only wiring.
 */
export function propertyOperation(change: PropertyChange): OperationRequest {
  return change.type === "set"
    ? {
      kind: "property-set",
      paths: [change.request.path],
      name: change.request.name,
      value: change.request.value,
      valueEncoding: "utf8",
    }
    : { kind: "property-delete", paths: [change.request.path], name: change.request.name };
}

/** The reviewed detail value a caller needs, by its stable id. */
export function previewDetail(preview: OperationPreview, id: OperationDetailId): string | undefined {
  return preview.details.find((detail) => detail.id === id)?.value;
}

/** Re-shapes a localized preview for the repository tools surface. */
export function repositoryOperationPreview(preview: OperationPreview): RepositoryOperationPreview {
  const localized = localizeOperationPreviewForDocument(preview);
  return {
    previewId: localized.previewId,
    title: localized.title,
    description: localized.description,
    paths: [...localized.paths],
    details: visibleOperationDetails(localized).map((detail) => ({ ...detail })),
    warnings: visibleOperationWarnings(localized),
  };
}
