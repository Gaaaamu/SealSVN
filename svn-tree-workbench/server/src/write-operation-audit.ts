import type { OperationKind, WriteApprovalRequest } from "./types.js";

export type AuditedWriteKind = WriteApprovalRequest["kind"]
  | "automation-profile-mutation"
  | "automation-run";

export interface WriteOperationAuditRecord {
  label: string;
  executeRoute: string;
  previewModel: "one-time-preview" | "profile-mutation" | "registered-script";
  isolatedEvidence: readonly string[];
  requiredChecks: readonly [
    "input-policy",
    "identity-scope",
    "freshness-or-revalidation",
    "single-owner-or-store-lock",
    "failure-cancellation-release",
    "postflight-or-terminal-semantics",
  ];
}

const requiredChecks: WriteOperationAuditRecord["requiredChecks"] = [
  "input-policy",
  "identity-scope",
  "freshness-or-revalidation",
  "single-owner-or-store-lock",
  "failure-cancellation-release",
  "postflight-or-terminal-semantics",
];

function previewAudit(label: string, evidence: readonly string[]): WriteOperationAuditRecord {
  return {
    label,
    executeRoute: "/api/operation/execute",
    previewModel: "one-time-preview",
    isolatedEvidence: evidence,
    requiredChecks,
  };
}

/**
 * Compile-time exhaustive audit index for all production write entry points.
 * It records the independently tested contracts; it does not replace the
 * operation-specific service implementations or their preview state machines.
 */
export const WRITE_OPERATION_AUDIT: Readonly<Record<AuditedWriteKind, WriteOperationAuditRecord>> = {
  checkout: previewAudit("Checkout", ["tests/integration/extended-operations.test.ts", "tests/unit/checkout-path-boundaries.test.ts"]),
  update: previewAudit("Update", ["tests/integration/repository-update.test.ts", "tests/integration/update-result-flow.test.ts"]),
  switch: previewAudit("Switch", ["tests/integration/switch-relocate.test.ts"]),
  relocate: previewAudit("Relocate", ["tests/integration/switch-relocate.test.ts"]),
  add: {
    label: "Add",
    executeRoute: "/api/add/execute",
    previewModel: "one-time-preview",
    isolatedEvidence: ["tests/integration/isolated-repository.test.ts", "tests/unit/browser-session-identity-continuity.test.ts"],
    requiredChecks,
  },
  delete: previewAudit("Delete", ["tests/integration/local-structure-operations.test.ts"]),
  move: previewAudit("Move", ["tests/integration/local-structure-operations.test.ts"]),
  rename: previewAudit("Rename", ["tests/integration/local-structure-operations.test.ts"]),
  commit: {
    label: "Commit",
    executeRoute: "/api/commit/execute",
    previewModel: "one-time-preview",
    isolatedEvidence: ["tests/integration/commit-fingerprint.test.ts", "tests/integration/isolated-repository.test.ts"],
    requiredChecks,
  },
  lock: previewAudit("Lock", ["tests/integration/extended-operations.test.ts"]),
  unlock: previewAudit("Unlock", ["tests/integration/extended-operations.test.ts"]),
  cleanup: previewAudit("Cleanup", ["tests/integration/extended-operations.test.ts"]),
  resolve: previewAudit("Resolve", ["tests/integration/extended-operations.test.ts", "tests/integration/conflict-resolution-choices.test.ts"]),
  revert: previewAudit("Revert", ["tests/integration/extended-operations.test.ts"]),
  // a restore is a normal one-time preview write, and its evidence is
  // the recovery chain that captures, verifies, and re-verifies the bytes.
  "recovery-restore": previewAudit("Restore Saved Local Content", [
    "tests/integration/revert-recovery.test.ts",
    "tests/unit/recovery-store.test.ts",
  ]),
  ignore: previewAudit("Ignore", ["tests/integration/extended-operations.test.ts"]),
  branch: previewAudit("Branch", ["tests/integration/repository-tools-service.test.ts"]),
  tag: previewAudit("Tag", ["tests/integration/repository-tools-service.test.ts"]),
  merge: previewAudit("Merge", ["tests/integration/repository-tools-service.test.ts", "tests/integration/branch-merge.test.ts"]),
  "property-set": previewAudit("Property Set", ["tests/integration/repository-tools-service.test.ts"]),
  "property-delete": previewAudit("Property Delete", ["tests/integration/repository-tools-service.test.ts"]),
  "patch-apply": previewAudit("Patch Apply", ["tests/integration/repository-tools-service.test.ts"]),
  "conflict-edit": {
    label: "Conflict Edit",
    executeRoute: "/api/conflict/execute",
    previewModel: "one-time-preview",
    isolatedEvidence: ["tests/integration/conflict-editor.test.ts", "tests/integration/conflict-external-owner.test.ts"],
    requiredChecks,
  },
  "automation-profile-mutation": {
    label: "Automation Profile mutation",
    executeRoute: "/api/automation/select|default|profile|remove",
    previewModel: "profile-mutation",
    isolatedEvidence: ["tests/unit/automation-profiles.test.ts", "tests/unit/http-automation.test.ts"],
    requiredChecks,
  },
  "automation-run": {
    label: "Registered Automation Script run",
    executeRoute: "/api/automation/run",
    previewModel: "registered-script",
    isolatedEvidence: ["tests/unit/automation-runner.test.ts", "tests/unit/http-automation.test.ts"],
    requiredChecks,
  },
};

export function requireWriteOperationAudit(kind: AuditedWriteKind): WriteOperationAuditRecord {
  const record = WRITE_OPERATION_AUDIT[kind];
  if (!record) throw new Error(`Write operation audit is missing for ${kind}.`);
  return record;
}

export type AuditedOperationKind = Exclude<AuditedWriteKind, "automation-profile-mutation" | "automation-run">;
export type AuditedSvnOperationKind = OperationKind;

/**
 * what happened to each capability the workbench shipped before the
 * refactor.
 *
 * The audit record above answers "is this entry point reviewed?". This answers
 * the other question the release gate asks: "did anything disappear, and if a
 * thing moved, where did it go?". It is a required field of the same typed
 * registry, so a new operation cannot be registered without stating its
 * disposition, and an existing one cannot quietly lose its answer.
 */
export type CapabilityDisposition =
  /** The entry point and its behaviour are unchanged. */
  | "preserved"
  /** The capability exists under a reviewed entry point that replaced the old one. */
  | "migrated"
  /** Deliberately not part of this release, with the decision recorded. */
  | "deferred";

export interface CapabilityDispositionRecord {
  disposition: CapabilityDisposition;
  /** Why it is not `preserved`, or what the user-facing path is now. */
  note: string;
}

/**
 * Every registered write capability, with its fate.
 *
 * It is exhaustive by type over the same key set as the audit registry, which
 * is what makes "no capability vanished silently" a checkable statement rather
 * than a promise: `Record<AuditedWriteKind, …>` fails to compile the moment an
 * operation is added without a disposition.
 */
export const CAPABILITY_DISPOSITIONS: Readonly<Record<AuditedWriteKind, CapabilityDispositionRecord>> = {
  checkout: { disposition: "preserved", note: "Working Copy menu and the checkout launcher; the destination rules are unchanged." },
  update: { disposition: "migrated", note: "One-click default Update from the toolbar plus Update with options from the menu; both share the same reviewed plan." },
  switch: { disposition: "preserved", note: "Working Copy menu; the target URL and depth rules are unchanged." },
  relocate: { disposition: "preserved", note: "Working Copy menu; its credential lease is still restricted to the destination." },
  add: { disposition: "migrated", note: "Chained inline Add then Commit from the commit composer; a standalone Add still exists for unversioned selections." },
  delete: { disposition: "preserved", note: "Working Copy menu, routed through the task dialog." },
  move: { disposition: "migrated", note: "Working Copy menu; its source path can now be chosen with the scope-bound picker instead of typed." },
  rename: { disposition: "migrated", note: "Working Copy menu; its source path can now be chosen with the scope-bound picker instead of typed." },
  commit: { disposition: "migrated", note: "Single-list inclusion with the inline composer; the two-list transfer step is gone." },
  lock: { disposition: "migrated", note: "Working Copy menu; its paths can now be chosen with the scope-bound picker." },
  unlock: { disposition: "migrated", note: "Working Copy menu; its paths can now be chosen with the scope-bound picker." },
  cleanup: { disposition: "preserved", note: "Working Copy menu and toolbar; it never deletes unversioned files." },
  resolve: { disposition: "migrated", note: "Conflict inventory with the guarded inline resolution for simple text conflicts, and the Conflict Editor for the rest." },
  revert: { disposition: "migrated", note: "Its own task dialog, with a bounded local recovery copy taken before the discard." },
  "recovery-restore": { disposition: "preserved", note: "Recovered content page in the Help menu." },
  ignore: { disposition: "preserved", note: "Working Copy menu, with exact and extension modes." },
  branch: { disposition: "preserved", note: "Repository tools; the target URL and message are unchanged." },
  tag: { disposition: "preserved", note: "Repository tools; the target URL and message are unchanged." },
  merge: { disposition: "preserved", note: "Repository tools, with the dry run required before applying." },
  "property-set": { disposition: "preserved", note: "Repository tools; the value is bound by byte count and SHA-256." },
  "property-delete": { disposition: "preserved", note: "Repository tools; the exact property name is shown before approval." },
  "patch-apply": { disposition: "preserved", note: "Repository tools, with the dry run required before applying." },
  "conflict-edit": { disposition: "preserved", note: "Conflict Editor; the four-pane editor workflow is unchanged." },
  "automation-profile-mutation": { disposition: "preserved", note: "Automation launcher." },
  "automation-run": { disposition: "preserved", note: "Automation launcher; still an explicit Run, and Update never starts a script." },
};

/** The read-only surfaces, which have no write entry and therefore no record above. */
export const READ_ONLY_CAPABILITIES: readonly string[] = [
  "Local Changes (status, filters, diff)",
  "Incoming Changes (repository check)",
  "Revision Log (log, blame, revision diff)",
  "Repository Browser (list, file preview)",
  "Properties (read), Patch export",
  "Conflict inventory",
  "Recovered content (list, export)",
  "Manual Diff panel (user-controlled visibility)",
  "Working Copy manager (add, pin, relink, forget)",
];

export function capabilityDisposition(kind: AuditedWriteKind): CapabilityDispositionRecord {
  return CAPABILITY_DISPOSITIONS[kind];
}
