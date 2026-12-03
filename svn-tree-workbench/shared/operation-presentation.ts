export const OPERATION_DETAIL_LABELS = {
  "working-copy-scope": "Working copy scope",
  "commit-message": "Commit message",
  "primary-working-copy-scope": "Primary working copy scope",
  "conflict-owner-scope": "Conflict owner scope",
  "canonical-working-copy-root": "Canonical working copy root",
  "canonical-absolute-victim": "Canonical absolute victim",
  "working-to-result-review": "Exact working-to-result review",
  mode: "Mode",
  "conflict-aspects": "Conflict aspects",
  "result-bytes": "Result bytes",
  "result-sha256": "Result SHA-256",
  encoding: "Encoding",
  repository: "Repository",
  revision: "Revision",
  depth: "Depth",
  externals: "Externals",
  "remote-validation": "Remote validation",
  "working-copy-root": "Working Copy Root",
  accept: "Accept",
  selection: "Selection",
  "working-copies": "Working copies",
  "external-owner": "External owner",
  "active-working-copy": "Active working copy",
  "external-working-copy": "External working copy",
  source: "Source",
  destination: "Destination",
  "temporary-intermediate": "Temporary intermediate",
  "lock-message": "Lock message",
  from: "From",
  to: "To",
  "source-revision": "Source revision",
  "message-bytes": "Message bytes",
  "message-sha256": "Message SHA-256",
  "revision-range": "Revision range",
  "absolute-merge-target": "Absolute merge target",
  "affected-paths": "Affected paths",
  "dry-run-sha256": "Dry-run SHA-256",
  "dry-run-output": "Dry-run output excerpt",
  property: "Property",
  targets: "Targets",
  value: "Value",
  "value-bytes": "Value bytes",
  "value-sha256": "Value SHA-256",
  "patch-bytes": "Patch bytes",
  "patch-sha256": "Patch SHA-256",
  "strip-components": "Strip components",
  "ignore-patterns": "Ignored patterns",
} as const;

export type OperationDetailId = keyof typeof OPERATION_DETAIL_LABELS;
export type OperationDetailTone = "default" | "warning" | "danger";
export type OperationMessageArgs = Readonly<Record<string, string | number>>;
export type OperationPresentationKind =
  | "checkout"
  | "commit"
  | "add"
  | "delete"
  | "move"
  | "rename"
  | "update"
  | "cleanup"
  | "revert"
  | "recovery-restore"
  | "conflict-edit"
  | "resolve"
  | "lock"
  | "unlock"
  | "switch"
  | "relocate"
  | "branch"
  | "tag"
  | "merge"
  | "property-set"
  | "property-delete"
  | "ignore"
  | "patch-apply";

/**
 * the plan kinds a server-compiled `OperationPlan` may carry.
 *
 * It is the same set as the presentation kinds, because a plan is presented by
 * exactly the surface that presents its operation. Keeping the alias makes that
 * identity explicit: a new operation cannot be presentable without being
 * plannable, and vice versa.
 */
export type OperationPlanKind = OperationPresentationKind;
export type ConflictEditPresentationVariant = "save" | "save-and-resolve";

export interface OperationMessage {
  id: string;
  args: OperationMessageArgs;
  fallback: string;
}

export interface OperationDetailValueRaw {
  kind: "raw";
  value: string;
}

export interface OperationDetailValueMessage {
  kind: "message";
  id: string;
  args: OperationMessageArgs;
  fallback: string;
}

export type OperationDetailValue = OperationDetailValueRaw | OperationDetailValueMessage;

export interface SemanticOperationDetail {
  id: OperationDetailId;
  labelArgs: OperationMessageArgs;
  labelFallback: string;
  value: OperationDetailValue;
  tone: OperationDetailTone;
}

export interface OperationWarning {
  code: string;
  args: OperationMessageArgs;
  fallback: string;
}

export interface OperationPresentation {
  title: OperationMessage;
  description: OperationMessage;
  details: SemanticOperationDetail[];
  warnings: OperationWarning[];
}

export interface LegacyOperationDetail {
  label: string;
  value: string;
  tone?: OperationDetailTone;
}

const detailIdByLabel = new Map<string, OperationDetailId>(
  Object.entries(OPERATION_DETAIL_LABELS).map(([id, label]) => [label, id as OperationDetailId]),
);
detailIdByLabel.set("Working copy root", "working-copy-root");

const warningCodeByKindAndFallback = new Map<string, string>([
  ["add\u0000This does not commit the paths automatically.", "operation.add.warning.paths-not-committed"],
  ["checkout\u0000The repository has not been contacted yet. Its node identity and revision will be verified when the approved job starts.", "operation.checkout.warning.repository-verified-after-start"],
  ["checkout\u0000A failed checkout may leave a partial destination; the workbench will not delete it automatically.", "operation.checkout.warning.partial-destination"],
  ["update\u0000Incoming conflicts are left unresolved (accept: postpone).", "operation.update.warning.conflicts-postponed"],
  ["cleanup\u0000Do not continue if another SVN client is currently writing to this working copy.", "operation.cleanup.warning.other-client-writing"],
  ["resolve\u0000This choice overwrites one side of each conflict. Review every path before continuing.", "operation.resolve.warning.overwrites-conflict-side"],
  ["resolve\u0000Multiple working copies are resolved sequentially; a later failure cannot undo an earlier completed group.", "operation.resolve.warning.sequential-owners"],
  ["resolve\u0000Other working-copy scopes could not be scanned; only the exact verified paths above will be resolved.", "operation.resolve.warning.partial-inventory"],
  ["resolve\u0000The local directory is preserved. Run Update afterward to receive the incoming versioned directory contents.", "operation.resolve.warning.merge-directories"],
  ["delete\u0000SVN will remove clean local files and directories while scheduling their repository deletion.", "operation.delete.warning.clean-local-removed"],
  ["move\u0000Windows case-only renames use the displayed temporary path and automatically roll back if the final step fails.", "operation.move.warning.case-only-temporary-path"],
  ["rename\u0000Windows case-only renames use the displayed temporary path and automatically roll back if the final step fails.", "operation.rename.warning.case-only-temporary-path"],
  ["switch\u0000Incoming conflicts are left unresolved (accept: postpone).", "operation.switch.warning.conflicts-postponed"],
  ["relocate\u0000Relocate is only valid when both URLs identify the same repository UUID.", "operation.relocate.warning.same-repository-uuid"],
  ["relocate\u0000SVN externals are ignored and keep their existing repository URLs.", "operation.relocate.warning.externals-unchanged"],
  ["relocate\u0000If a failed Relocate changes the working-copy root, the old general credential lease is cleared before later requests.", "operation.relocate.warning.credential-lease-reset"],
  ["branch\u0000This commits a new repository path immediately; it does not create local working-copy changes.", "operation.branch.warning.repository-copy-immediate"],
  ["tag\u0000This commits a new repository path immediately; it does not create local working-copy changes.", "operation.tag.warning.repository-copy-immediate"],
  ["merge\u0000Merge creates local working-copy changes only; review and commit them separately.", "operation.merge.warning.local-changes-only"],
  ["merge\u0000The dry run reported no working-copy path changes.", "operation.merge.warning.dry-run-no-changes"],
  ["merge\u0000The dry run predicts conflicts. They will be left unresolved (accept: postpone).", "operation.merge.warning.dry-run-conflicts"],
  ["property-set\u0000This changes working-copy properties only; commit the property changes separately.", "operation.property-set.warning.local-properties-only"],
  ["property-delete\u0000This changes working-copy properties only; commit the property changes separately.", "operation.property-delete.warning.local-properties-only"],
  ["patch-apply\u0000Patch application creates local working-copy changes only; review and commit them separately.", "operation.patch-apply.warning.local-changes-only"],
  ["recovery-restore\u0000This writes the saved local content back; the repository is not contacted and no revision is restored.", "operation.recovery-restore.warning.local-content-only"],
  ["ignore\u0000Extension patterns may hide additional unversioned files in the same directories.", "operation.ignore.warning.extension-pattern-broad"],
]);

function messageValue(value: string): OperationDetailValue | undefined {
  if (value === "Included") return { kind: "message", id: "operation.value.included", args: {}, fallback: value };
  if (value === "Ignored") return { kind: "message", id: "operation.value.ignored", args: {}, fallback: value };
  if (value === "Runs after final confirmation") {
    return { kind: "message", id: "operation.value.runs-after-confirmation", args: {}, fallback: value };
  }
  if (value === "Save and mark resolved") {
    return { kind: "message", id: "operation.value.save-and-resolve", args: {}, fallback: value };
  }
  if (value === "Save result only") return { kind: "message", id: "operation.value.save-only", args: {}, fallback: value };
  const exactPaths = /^(\d+) exact (?:changed |conflicted )?path\(s\)$/u.exec(value);
  if (exactPaths) {
    return {
      kind: "message",
      id: "operation.value.exact-path-count",
      args: { count: Number(exactPaths[1]) },
      fallback: value,
    };
  }
  const paths = /^(\d+) path\(s\)$/u.exec(value);
  if (paths) return { kind: "message", id: "operation.value.path-count", args: { count: Number(paths[1]) }, fallback: value };
  return undefined;
}

function semanticDetailId(label: string, kind: OperationPresentationKind): {
  id: OperationDetailId;
  labelArgs: OperationMessageArgs;
} {
  const directId = detailIdByLabel.get(label);
  if (directId) return { id: directId, labelArgs: {} };
  if (label.startsWith("External · ")) {
    return { id: "external-working-copy", labelArgs: { path: label.slice("External · ".length) } };
  }
  if (kind === "ignore") return { id: "ignore-patterns", labelArgs: { parent: label } };
  throw new Error(`Missing OperationDetailId for ${kind} preview label: ${label}`);
}

export function normalizeOperationDetails(
  kind: OperationPresentationKind,
  details: readonly LegacyOperationDetail[],
): SemanticOperationDetail[] {
  return details.map((detail) => {
    const { id, labelArgs } = semanticDetailId(detail.label, kind);
    return {
      id,
      labelArgs,
      labelFallback: detail.label,
      value: messageValue(detail.value) ?? { kind: "raw", value: detail.value },
      tone: detail.tone ?? "default",
    };
  });
}

function conflictEditMessages(variant: ConflictEditPresentationVariant, title: string, description: string): Pick<OperationPresentation, "title" | "description"> {
  return {
    title: { id: `operation.conflict-edit.title.${variant}`, args: {}, fallback: title },
    description: { id: `operation.conflict-edit.description.${variant}`, args: {}, fallback: description },
  };
}

function semanticWarning(kind: OperationPresentationKind, fallback: string): OperationWarning {
  if (kind === "conflict-edit") {
    if (fallback === "The path remains conflicted until it is explicitly resolved.") {
      return { code: "operation.conflict-edit.warning.path-remains-conflicted", args: {}, fallback };
    }
    const aspects = /^SVN will mark these additional conflict aspects resolved too: (.+)\.$/u.exec(fallback);
    if (aspects) {
      return { code: "operation.conflict-edit.warning.additional-aspects-resolved", args: { aspects: aspects[1]! }, fallback };
    }
    if (fallback === "The saved result still contains conflict marker lines.") {
      return { code: "operation.conflict-edit.warning.conflict-markers-remain", args: {}, fallback };
    }
  }
  if ((kind === "branch" || kind === "tag") && fallback === "The displayed commit message is an excerpt; the approved full message is bound by byte count and SHA-256.") {
    return { code: `operation.${kind}.warning.message-excerpt`, args: {}, fallback };
  }
  if (kind === "property-set" && fallback === "The displayed property value is an excerpt; the approved full value is bound by byte count and SHA-256.") {
    return { code: "operation.property-set.warning.value-excerpt", args: {}, fallback };
  }
  const code = warningCodeByKindAndFallback.get(`${kind}\u0000${fallback}`);
  if (!code) throw new Error(`Missing operation warning code for ${kind}: ${fallback}`);
  return { code, args: {}, fallback };
}

export function createOperationPresentation(
  kind: OperationPresentationKind,
  title: string,
  description: string,
  details: readonly LegacyOperationDetail[],
  warnings: readonly string[],
  conflictEditVariant?: ConflictEditPresentationVariant,
): OperationPresentation {
  const messages = kind === "conflict-edit"
    ? conflictEditMessages(conflictEditVariant ?? (() => { throw new Error("Conflict edit presentation requires a stable variant."); })(), title, description)
    : {
        title: { id: `operation.${kind}.title`, args: {}, fallback: title },
        description: { id: `operation.${kind}.description`, args: {}, fallback: description },
      };
  return {
    ...messages,
    details: normalizeOperationDetails(kind, details),
    warnings: warnings.map((fallback) => semanticWarning(kind, fallback)),
  };
}

export function canonicalOperationPresentation(presentation: OperationPresentation): object {
  return {
    title: { id: presentation.title.id, args: presentation.title.args },
    description: { id: presentation.description.id, args: presentation.description.args },
    details: presentation.details.map((detail) => ({
      id: detail.id,
      labelArgs: detail.labelArgs,
      tone: detail.tone,
      value: detail.value.kind === "raw"
        ? { kind: detail.value.kind, value: detail.value.value }
        : { kind: detail.value.kind, id: detail.value.id, args: detail.value.args },
    })),
    warnings: presentation.warnings.map((warning) => ({ code: warning.code, args: warning.args })),
  };
}

export function presentationDetails(presentation: OperationPresentation): Array<LegacyOperationDetail & { id: OperationDetailId }> {
  return presentation.details.map((detail) => ({
    id: detail.id,
    label: detail.labelFallback,
    value: detail.value.kind === "raw" ? detail.value.value : detail.value.fallback,
    tone: detail.tone,
  }));
}
