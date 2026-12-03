import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mergePreconditionHash } from "../operation-preconditions.js";
import { resolvePathWithin, toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parseStatusXml, statusStructureFingerprint } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import { quietExecution, statusRunnerOptions, streamingExecution, type SvnExecutionOptions } from "./shared.js";
import { assertSameWorkingCopy } from "./working-copy-state.js";

/**
 * SVN Merge: applies one reviewed revision range to a clean directory. The
 * preview binds the dry run's output, its affected paths, and the target's
 * working-copy structure; execution repeats all three before merging.
 */

const MAX_MERGE_AFFECTED_PATHS = 2_000;

interface MergeDryRunNotification {
  columns: string;
  path: string;
}

export function mergeDryRunNotifications(output: string): MergeDryRunNotification[] {
  const notifications: MergeDryRunNotification[] = [];
  for (const line of output.split(/\r\n|\r|\n/u)) {
    if (/^Skipped\b/iu.test(line.trimStart())) {
      throw new Error("Merge dry run skipped at least one target; merge was cancelled.");
    }
    const match = /^([ ADUCGREB!?~]{4})\s(.+)$/u.exec(line);
    if (!match || !/[ADUCGREB!?~]/u.test(match[1]!)) continue;
    let notificationPath = match[2]!.trimEnd();
    if (
      notificationPath.length >= 2 &&
      ((notificationPath.startsWith("'") && notificationPath.endsWith("'")) ||
        (notificationPath.startsWith('"') && notificationPath.endsWith('"')))
    ) {
      notificationPath = notificationPath.slice(1, -1);
    }
    if (!notificationPath || /[\0\r\n]/u.test(notificationPath)) {
      throw new Error("Merge dry run returned an invalid changed path.");
    }
    notifications.push({ columns: match[1]!, path: notificationPath });
    if (notifications.length > MAX_MERGE_AFFECTED_PATHS) {
      throw new Error(`Merge dry run exceeded the ${MAX_MERGE_AFFECTED_PATHS}-path safety limit.`);
    }
  }
  return notifications;
}

export async function previewMerge(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"merge">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const targetPathReference = request.targetPath ?? ".";
  const targetPath = await resolvePathWithin(targetPathReference, snapshot.info.scopePath, snapshot.info.workingCopyRoot);
  ctx.assertWriteAllowed(snapshot.info, [targetPath]);
  const targetDetails = await lstat(targetPath);
  if (!targetDetails.isDirectory()) throw new Error("Merge target must be a versioned directory.");
  // Validate the target before invoking SVN. Some SVN clients refresh
  // harmless working-copy metadata during `merge --dry-run`, so the
  // approval fingerprint is captured again after the dry run below.
  await mergeTargetFingerprint(ctx, snapshot.info, targetPath, quietExecution(execution));
  const plan = await ctx.branchMerge.prepareMerge(
    { repositoryRoot: snapshot.info.repositoryRoot, repositoryUuid: snapshot.info.repositoryUuid },
    { sourceUrl: request.sourceUrl, targetPath, revisionRange: request.revisionRange },
    {
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    },
  );
  const dryRun = await ctx.branchMerge.dryRunMerge(plan, {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
  });
  const targetState = await mergeTargetFingerprint(ctx, snapshot.info, targetPath, quietExecution(execution));
  const relativeTarget = toRelativeDisplayPath(snapshot.info.scopePath, targetPath);
  const preconditionHash = mergePreconditionHash({
    planStateToken: plan.stateToken,
    targetState,
    dryRunHash: dryRun.outputSha256,
    conflicted: dryRun.conflicted,
  });
  const dryRunOutput = [dryRun.stdout.trim(), dryRun.stderr.trim()].filter(Boolean).join(os.EOL);
  const affectedPaths = await mergeAffectedPaths(ctx, snapshot.info, targetPath, dryRunOutput);
  const stored: StoredOperationPreview = {
    ...common,
    kind: "merge",
    scopePath: snapshot.info.scopePath,
    repositoryUuid: snapshot.info.repositoryUuid,
    request: {
      kind: "merge",
      sourceUrl: plan.sourceUrl,
      targetPath: relativeTarget,
      revisionRange: `${plan.startRevision}:${plan.endRevision}`,
    },
    preconditionHash,
    mergePlan: plan,
    mergeTargetStateHash: targetState,
    mergeDryRunHash: dryRun.outputSha256,
    mergeDryRunOutput: dryRunOutput,
    title: "Confirm SVN Merge",
    description: "Applies the exact reviewed repository revision range to this clean working-copy directory.",
    paths: affectedPaths,
    details: [
      { label: "Source", value: plan.sourceUrl },
      { label: "Revision range", value: `r${plan.startRevision}:r${plan.endRevision}` },
      { label: "Working copy scope", value: snapshot.info.scopePath },
      { label: "Working copy root", value: snapshot.info.workingCopyRoot },
      { label: "Absolute merge target", value: targetPath },
      { label: "Affected paths", value: String(affectedPaths.length) },
      { label: "Dry-run SHA-256", value: dryRun.outputSha256 },
      ...(dryRunOutput ? [{ label: "Dry-run output excerpt", value: dryRunOutput.slice(0, 8192) }] : []),
    ],
    warnings: [
      "Merge creates local working-copy changes only; review and commit them separately.",
      ...(affectedPaths.length ? [] : ["The dry run reported no working-copy path changes."]),
      ...(dryRun.conflicted ? ["The dry run predicts conflicts. They will be left unresolved (accept: postpone)."] : []),
    ],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeMerge(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"merge">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.mergePlan || !preview.mergeTargetStateHash || !preview.mergeDryRunHash) {
    throw new Error("Merge preview is incomplete.");
  }
  const targetReference = request.targetPath ?? ".";
  const targetPath = await resolvePathWithin(targetReference, info.scopePath, info.workingCopyRoot);
  ctx.assertWriteAllowed(info, [targetPath]);
  const targetStateBeforeDryRun = await mergeTargetFingerprint(ctx, info, targetPath, quietExecution(execution));
  if (targetStateBeforeDryRun !== preview.mergeTargetStateHash) {
    throw new Error("Merge target working-copy state changed after preview; merge was cancelled.");
  }
  const currentPlan = await ctx.branchMerge.prepareMerge(
    { repositoryRoot: info.repositoryRoot, repositoryUuid: info.repositoryUuid },
    { sourceUrl: request.sourceUrl, targetPath, revisionRange: request.revisionRange },
    {
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    },
  );
  const dryRun = await ctx.branchMerge.dryRunMerge(currentPlan, {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
  });
  const dryRunOutput = [dryRun.stdout.trim(), dryRun.stderr.trim()].filter(Boolean).join(os.EOL);
  const affectedPaths = await mergeAffectedPaths(ctx, info, targetPath, dryRunOutput);
  const targetState = await mergeTargetFingerprint(ctx, info, targetPath, quietExecution(execution));
  const currentHash = mergePreconditionHash({
    planStateToken: currentPlan.stateToken,
    targetState,
    dryRunHash: dryRun.outputSha256,
    conflicted: dryRun.conflicted,
  });
  if (currentPlan.stateToken !== preview.mergePlan.stateToken) {
    throw new Error("Merge source or target identity changed after preview; merge was cancelled.");
  }
  if (dryRun.outputSha256 !== preview.mergeDryRunHash) {
    throw new Error("Merge dry-run result changed after preview; merge was cancelled.");
  }
  if (JSON.stringify(affectedPaths) !== JSON.stringify(preview.paths)) {
    throw new Error("Merge affected paths changed after preview; merge was cancelled.");
  }
  if (targetState !== preview.mergeTargetStateHash) {
    throw new Error("Merge target working-copy state changed after preview; merge was cancelled.");
  }
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Merge target working-copy state changed after preview; merge was cancelled.");
  }
  execution.onProgress?.({ phase: "merge", message: "Applying the approved SVN merge range." });
  const result = await ctx.branchMerge.executeMerge(currentPlan, streamingExecution(execution));
  return {
    kind: "merge" as const,
    paths: affectedPaths,
    output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join(os.EOL),
    conflicted: result.conflicted,
  };
}

async function mergeTargetFingerprint(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  targetPath: string,
  execution: SvnExecutionOptions = {},
): Promise<string> {
  const result = await ctx.runner.run(
    [
      "status",
      "--xml",
      "--verbose",
      "--ignore-externals",
      "--depth",
      "infinity",
      "--non-interactive",
      "--",
      toSvnPathArgument(targetPath),
    ],
    statusRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 180_000 }),
  );
  const targetInfo = await ctx.info(targetPath, execution.signal);
  assertSameWorkingCopy(info, targetInfo, "Merge target");
  const status = await parseStatusXml(result.stdout, targetInfo);
  const changed = status.items.filter((item) =>
    item.itemStatus !== "normal" || item.propertyStatus !== "normal" || item.treeConflicted);
  if (changed.length) {
    throw new Error(`Merge target must be clean before preview: ${changed.slice(0, 12).map((item) => item.path).join(", ")}`);
  }
  const structure = statusStructureFingerprint(result.stdout, targetInfo);
  if (structure.hasSwitched) {
    throw new Error("Merge target contains switched working-copy children; merge was cancelled.");
  }
  return createHash("sha256").update(JSON.stringify({
    repositoryUuid: targetInfo.repositoryUuid,
    repositoryUrl: targetInfo.repositoryUrl,
    workingCopyRoot: targetInfo.workingCopyRoot,
    targetPath,
    statusStructureHash: structure.hash,
  })).digest("hex");
}

async function mergeAffectedPaths(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  targetPath: string,
  output: string,
): Promise<string[]> {
  const affected = new Set<string>();
  for (const notification of mergeDryRunNotifications(output)) {
    const candidate = path.isAbsolute(notification.path)
      ? notification.path
      : path.resolve(targetPath, notification.path);
    const absolutePath = await resolvePathWithin(candidate, info.scopePath, info.workingCopyRoot);
    ctx.assertWriteAllowed(info, [absolutePath]);
    affected.add(toRelativeDisplayPath(info.scopePath, absolutePath));
  }
  return [...affected];
}
