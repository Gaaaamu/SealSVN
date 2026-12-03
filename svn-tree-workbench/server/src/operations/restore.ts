import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkbenchHttpError } from "../http-errors.js";
import { canonicalizePath, resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import {
  assertRestorePathInsideRecord,
  planRecoveryRestore,
  readVerifiedRecordedContent,
  type RecoveryRestorePlan,
} from "../recovery-restore.js";
import type { RecoveryRecord } from "../recovery-store.js";
import { SvnCommandError } from "../svn-runner.js";
import { compareText } from "../text-sort.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parsePropertyNodeXml } from "../xml.js";
import type { OperationPlan } from "../../../shared/operation-plan.js";
import { deriveConfirmationTier } from "../../../shared/operation-plan.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  StoredOperationPreview,
} from "./context.js";
import { nativePathKey, nativePathsEqual, quietExecution, runnerOptions, type SvnExecutionOptions } from "./shared.js";
import { assertSameWorkingCopy } from "./working-copy-state.js";

/**
 * recovery restore: writes captured local content back into exact
 * paths, only while each path still holds what the recovered write left.
 */

export async function previewRecoveryRestore(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"recovery-restore">,
  sessionId: string,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const store = ctx.recoveryStore;
  if (!store) throw new Error("This host does not offer bounded local recovery.");
  ctx.assertWriteAllowed(snapshot.info);
  const record = await store.read(request.recoveryId);
  if (!record) {
    throw new Error("That recovery record is no longer available; it may have been pruned or its manifest cannot be read.");
  }
  if (nativePathKey(record.workingCopyRoot) !== nativePathKey(snapshot.info.workingCopyRoot)) {
    throw new Error("That recovery record belongs to a different working copy.");
  }
  const restorePlan = await readRecoveryRestorePlan(ctx, record, snapshot.info, request.paths, execution);
  ctx.assertWriteAllowed(snapshot.info, restorePlan.targets.map((target) => target.absolutePath));
  if (restorePlan.targets.length === 0) throw new Error("That recovery record has no restorable target.");
  if (!restorePlan.restorable) {
    throw new WorkbenchHttpError(
      "OPERATION_PLAN_BLOCKED",
      `These paths changed after the recovered write, so restoring them would discard newer work:\n${
        restorePlan.blocked.map((blockedPath) => `- "${blockedPath}" was modified after the operation; compare or export it instead.`).join("\n")
      }`,
      { blocker: "recovery-target-modified", path: restorePlan.blocked[0]!, relatedPath: restorePlan.blocked[0]! },
    );
  }
  const intentRevision = ctx.allocateIntentRevision(sessionId);
  const operationPlan: OperationPlan = {
    planId: common.previewId,
    kind: "recovery-restore",
    intentRevision,
    requestedTargets: restorePlan.targets.map((target) => ({ path: target.path, kind: "file" as const })),
    requiredTargets: [],
    effects: restorePlan.targets.map((target) => ({
      target: target.path,
      kind: "content-write" as const,
      scope: "working-copy" as const,
      appliesTo: "node" as const,
    })),
    risks: ["discards-uncommitted-content"],
    blockers: [],
    recovery: "none",
    effectCoverage: "complete",
    confirmationTier: deriveConfirmationTier(["discards-uncommitted-content"]),
  };
  const stored: StoredOperationPreview = {
    ...common,
    kind: "recovery-restore",
    scopePath: snapshot.info.scopePath,
    request: { kind: "recovery-restore", recoveryId: record.id, paths: restorePlan.targets.map((target) => target.path) },
    // The preview is bound to what each target holds right now, so a file
    // edited between the review and the write invalidates the confirmation.
    preconditionHash: restorePlan.targets
      .map((target) => `${target.path}\u0000${target.currentSha256 ?? "missing"}\u0000${target.currentPropertiesHash ?? "unknown"}`)
      .join("\u0001"),
    recoveryRestore: restorePlan,
    title: "Restore Saved Local Content",
    description: "Puts the saved content back into these exact paths, without touching the repository.",
    paths: restorePlan.targets.map((target) => target.path),
    details: [
      { label: "Selection", value: `${restorePlan.targets.length} exact changed path(s)` },
      { label: "Working copy scope", value: snapshot.info.scopePath },
      { label: "Working copy root", value: snapshot.info.workingCopyRoot },
    ],
    warnings: [
      "This writes the saved local content back; the repository is not contacted and no revision is restored.",
    ],
    plan: operationPlan,
  };
  return ctx.storeOperationPreview(stored);
}

/**
 * puts captured content back without overwriting later work.
 *
 * The write is deliberately narrow: every target is re-measured against the
 * plan's own fingerprint, the saved bytes are re-hashed before they are used,
 * and a target that changed since the review cancels the whole restore rather
 * than overwriting the newer content. Properties follow the same rule: only a
 * property that still exists at BASE is written back, so a locally added
 * property is not resurrected.
 */
export async function executeRecoveryRestore(
  ctx: OperationContext,
  preview: StoredOperationPreview,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<{ kind: "recovery-restore"; paths: string[]; recoveryId: string; output: string }> {
  const store = ctx.recoveryStore;
  const restorePlan = preview.recoveryRestore;
  if (!store || !restorePlan) throw new Error("Recovery restore preview is incomplete.");
  ctx.assertWriteAllowed(snapshot.info);

  const record = await store.read(restorePlan.recoveryId);
  if (!record) throw new Error("That recovery record is no longer available.");

  // Re-measure before writing: the confirmation was bound to these
  // fingerprints, and anything else at a path is newer work.
  const currentPlan = await readRecoveryRestorePlan(ctx, record, snapshot.info, restorePlan.targets.map((target) => target.path), execution);
  ctx.assertWriteAllowed(snapshot.info, currentPlan.targets.map((target) => target.absolutePath));
  const expectedByPath = new Map(restorePlan.targets.map((target) => [target.path, target]));
  for (const target of currentPlan.targets) {
    if (target.verdict !== "restorable") {
      throw new Error(
        `Restore cancelled: "${target.path}" changed after the review. Compare or export the saved copy instead.`,
      );
    }
    const expected = expectedByPath.get(target.path);
    if (!expected || target.currentSha256 !== expected.currentSha256
      || target.currentPropertiesHash !== expected.currentPropertiesHash
      || !nativePathsEqual(target.absolutePath, expected.absolutePath)
      || target.recordedSha256 !== expected.recordedSha256
      || JSON.stringify(target.properties) !== JSON.stringify(expected.properties)) {
      throw new Error(`Restore cancelled: "${target.path}" changed after the review.`);
    }
  }

  execution.onProgress?.({ phase: "restore", message: "Writing the saved content back into the approved paths." });
  const output: string[] = [];
  for (const target of currentPlan.targets) {
    const targetRecord = record.targets.find((candidate) => candidate.path === target.path)!;
    const recorded = await readVerifiedRecordedContent(record, targetRecord, () => store.readContent(record.id, target.path));
    if (!recorded.ok) throw new Error(`Restore cancelled: ${recorded.reason}`);
    const absolutePath = target.absolutePath;
    await resolvePathWithin(absolutePath, snapshot.info.scopePath, snapshot.info.workingCopyRoot);
    assertRestorePathInsideRecord(record, absolutePath);
    // Write through a temporary sibling and rename, so an interrupted write
    // cannot leave a half-restored file at the real path.
    const temporary = `${absolutePath}.${randomUUID()}.restore`;
    await writeFile(temporary, recorded.bytes, { mode: 0o600 });
    await rename(temporary, absolutePath);
    output.push(`Restored ${target.path}`);

    for (const [name, value] of Object.entries(targetRecord.properties)) {
      const base = await readBasePropertyNode(ctx, absolutePath, name, snapshot.info.scopePath, execution);
      if (base === undefined) {
        // The property does not exist at BASE, so it was added locally and
        // the discard already removed it; putting it back would invent state.
        continue;
      }
      if (base.binary) {
        // A property SVN stores as non-textual cannot be written from a
        // decoded string without changing its bytes, so the restore reports
        // it instead of silently writing a lossy value.
        output.push(`Skipped binary property ${name} on ${target.path}`);
        continue;
      }
      const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-restore-"));
      try {
        const propertyFile = path.join(temporaryDirectory, "value.txt");
        await writeFile(propertyFile, value, "utf8");
        // No `--encoding`: Subversion refuses that flag for any property it
        // does not already treat as textual, and a custom property's bytes
        // have to be written exactly as they were read.
        await ctx.runner.run(
          ["propset", name, "--file", propertyFile, "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
          runnerOptions(execution, { cwd: snapshot.info.scopePath, timeoutMs: 60_000, outputEncoding: "native" }),
        );
        output.push(`Restored property ${name} on ${target.path}`);
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
  }

  return {
    kind: "recovery-restore" as const,
    paths: currentPlan.targets.map((target) => target.path),
    recoveryId: record.id,
    output: output.join(os.EOL),
  };
}

export async function readRecoveryRestorePlan(
  ctx: OperationContext,
  record: RecoveryRecord,
  info: WorkingCopyInfo,
  targets?: readonly string[],
  execution: SvnExecutionOptions = {},
): Promise<RecoveryRestorePlan> {
  if (!nativePathsEqual(record.workingCopyRoot, info.workingCopyRoot)) {
    throw new Error("That recovery record belongs to a different working copy.");
  }
  if (!nativePathsEqual(record.scopePath, info.scopePath)) {
    throw new Error("That recovery record belongs to a different working-copy scope; open its original scope to restore it.");
  }
  return planRecoveryRestore(record, {
    ...(targets === undefined ? {} : { targets }),
    resolveTarget: async (target) => {
      const resolved = await resolvePathWithin(target.path, info.scopePath, info.workingCopyRoot);
      const absolutePath = await canonicalizePath(resolved);
      if (!nativePathsEqual(absolutePath, target.sourcePath)) {
        throw new Error(`Recovery target identity changed: ${target.path}`);
      }
      const owner = await ctx.info(resolved, execution.signal);
      assertSameWorkingCopy(info, owner, `Recovery target ${target.path}`);
      return absolutePath;
    },
    readPropertiesHash: (absolutePath) => readLocalPropertiesHash(ctx, absolutePath, info.scopePath, execution),
  });
}

export async function readLocalPropertiesHash(
  ctx: OperationContext,
  absolutePath: string,
  scopePath: string,
  execution: SvnExecutionOptions,
): Promise<string> {
  const targets = await ctx.inspectionTools.listProperties(absolutePath, {
    cwd: scopePath,
    ...(execution.signal ? { signal: execution.signal } : {}),
  });
  const properties = targets.flatMap((target) => target.properties.map((property) => [
    property.name,
    Buffer.from(property.value, property.encoding === "base64" ? "base64" : "utf8").toString("base64"),
  ])).sort((left, right) => compareText(left[0]!, right[0]!));
  return createHash("sha256").update(JSON.stringify(properties)).digest("hex");
}

/**
 * The BASE node of one property, or `undefined` when the node has none.
 *
 * A property that does not exist at BASE was added locally, and a restore
 * must not bring it back: the discard that the copy belongs to removed it.
 * A property SVN reports with an `encoding` attribute is stored as
 * non-textual bytes, which `propset --encoding` refuses and this restore
 * therefore reports instead of writing a lossy value.
 */
async function readBasePropertyNode(
  ctx: OperationContext,
  absolutePath: string,
  name: string,
  cwd: string,
  execution: SvnExecutionOptions,
): Promise<{ value: string; binary: boolean } | undefined> {
  try {
    const result = await ctx.runner.run(
      ["propget", name, "--xml", "-r", "BASE", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
      runnerOptions(quietExecution(execution), { cwd, timeoutMs: 30_000 }),
    );
    return parsePropertyNodeXml(result.stdout, name);
  } catch (error) {
    if (error instanceof SvnCommandError && /W200017|E200000|property.*not found|does not exist/i.test(error.stderr || error.message)) {
      return undefined;
    }
    throw error;
  }
}
