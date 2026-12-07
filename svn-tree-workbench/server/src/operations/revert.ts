import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkbenchHttpError } from "../http-errors.js";
import { runTargetedStatusScan } from "../local-status-scan.js";
import { compileRevertPlan } from "../operation-planner.js";
import { toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import { measureFile } from "../recovery-restore.js";
import { planRevertRecovery } from "../revert-recovery.js";
import type { OperationOutcome, OperationPlan } from "../../../shared/operation-plan.js";
import type { OperationPreview, StatusItem, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parsePropertyMapXml, parseStatusXml, statusHash, statusStructureFingerprint } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  fileExists,
  quietExecution,
  runnerOptions,
  statusRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";
import { readLocalPropertiesHash } from "./restore.js";
import { selectionStateHash } from "./working-copy-state.js";

/**
 * SVN Revert: discards local changes of exact paths only after an independent
 * recovery copy was verified, and measures the outcome per target
 * instead of assuming it.
 */

/**
 * a recovery record is only usable once every target was verified to
 * have reached its intended state. A partial revert leaves the copy for manual
 * export, but the record must not claim a restore that would put back a mixture
 * of the original and the current working state.
 */
function recoveryVerdict(outcome: OperationOutcome): "recovered" | "failed" {
  return outcome.commandState === "succeeded"
    && outcome.verificationState === "complete"
    && outcome.unresolvedTargets.length === 0
    ? "recovered"
    : "failed";
}

export async function previewRevert(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"revert">,
  sessionId: string,
  snapshot: StatusSnapshot,
  resolved: { paths: string[]; absolutePaths: string[] },
  items: StatusItem[],
  execution: SvnExecutionOptions = {},
): Promise<OperationPreview> {
  const invalid = items.filter((item) => !item.isVersioned || item.itemStatus === "unversioned");
  const revertable = items.filter((item) => item.isVersioned && item.itemStatus !== "unversioned");
  if (!revertable.length) {
    throw new Error(`Only versioned changed paths can be reverted: ${invalid.map((item) => item.path).join(", ")}`);
  }

  // Plainly added directories are expanded into their versioned
  // descendants, which status enumerates; reverting the directory alone
  // with --depth empty fails atomically while children stay scheduled
  // (measured in revert-semantics). Copied, deleted, replaced, and
  // tree-conflicted directories are not enumerable from status, so they
  // stay subtree targets executed with --depth infinity.
  const exactItems: StatusItem[] = [];
  const subtreeItems: StatusItem[] = [];
  const expandedPaths: string[] = [];
  const expandedSeen = new Set<string>();
  const pushTarget = (item: StatusItem, subtree: boolean) => {
    if (expandedSeen.has(item.path)) return;
    expandedSeen.add(item.path);
    expandedPaths.push(item.path);
    (subtree ? subtreeItems : exactItems).push(item);
  };
  for (const item of revertable) {
    const subtreeException = item.isDirectory && (
      item.copied === true
      || item.treeConflicted
      || item.itemStatus === "deleted"
      || item.itemStatus === "replaced"
    );
    pushTarget(item, subtreeException);
    if (subtreeException || !item.isDirectory || item.itemStatus !== "added") continue;
    for (const candidate of snapshot.items) {
      if (
        candidate.path.startsWith(`${item.path}/`)
        && candidate.isVersioned
        && candidate.itemStatus !== "unversioned"
      ) {
        pushTarget(candidate, false);
      }
    }
  }

  // Measured in revert-semantics: SVN silently overwrites an unversioned
  // file sitting at a deleted or missing path, so the preview blocks here
  // instead of approving a destructive surprise.
  const obstructions = new Map<string, string>();
  for (const item of [...exactItems, ...subtreeItems]) {
    if (item.itemStatus !== "deleted" && item.itemStatus !== "missing") continue;
    if (await fileExists(item.absolutePath)) obstructions.set(item.path, item.path);
  }
  if (obstructions.size) {
    const first = [...obstructions.keys()][0]!;
    throw new WorkbenchHttpError(
      "OPERATION_PLAN_BLOCKED",
      `Revert selection is obstructed:\n${[...obstructions.keys()].map((obstructedPath) => `- "${obstructedPath}" was deleted in SVN but an unversioned file now sits at its path; reverting would silently overwrite it. Move or rename that file first.`).join("\n")}`,
      { blocker: "revert-obstructed", path: first, relatedPath: first },
    );
  }

  const intentRevision = ctx.allocateIntentRevision(sessionId);
  const operationPlan = compileRevertPlan({
    planId: common.previewId,
    intentRevision,
    items: snapshot.items,
    requestedPaths: resolved.paths,
    expandedPaths,
    subtreePaths: subtreeItems.map((item) => item.path),
    obstructions,
    notRequested: invalid.map((item) => ({ path: item.path, reason: "not-versioned" as const })),
  });
  const stored: StoredOperationPreview = {
    ...common,
    kind: "revert",
    scopePath: snapshot.info.scopePath,
    request,
    preconditionHash: await revertPreconditionHash(ctx, snapshot.info, exactItems, subtreeItems, quietExecution(execution)),
    revertSubtreePaths: subtreeItems.map((item) => item.path),
    title: "Confirm SVN Revert",
    description: "Restores the pristine working-copy state for these exact paths only.",
    paths: expandedPaths,
    details: [{ label: "Selection", value: `${expandedPaths.length} exact changed path(s)` }],
    warnings: [],
    plan: operationPlan,
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeRevert(
  ctx: OperationContext,
  sessionId: string,
  preview: ScopedOperationPreview,
  snapshot: StatusSnapshot,
  items: StatusItem[],
  execution: SvnExecutionOptions,
) {
  const subtreePaths = new Set(preview.revertSubtreePaths ?? []);
  const exactItems = items.filter((item) => !subtreePaths.has(item.path));
  const subtreeItems = items.filter((item) => subtreePaths.has(item.path));
  if ((await revertPreconditionHash(ctx, snapshot.info, exactItems, subtreeItems, quietExecution(execution))) !== preview.preconditionHash) {
    throw new Error("Selected file status or content changed after preview; the operation was cancelled.");
  }
  // The obstruction check from the preview is repeated so a file created
  // after the preview cannot be silently overwritten by the revert.
  for (const item of items) {
    if ((item.itemStatus === "deleted" || item.itemStatus === "missing") && await fileExists(item.absolutePath)) {
      throw new Error(`Revert target is obstructed by an unversioned file created after the preview: ${item.path}`);
    }
  }
  // the backup is a precondition, not a courtesy. Every target
  // the plan promised to protect is copied and verified first, and any
  // failure stops the revert before it discards anything.
  const recovery = await captureRevertRecovery(ctx, {
    sessionId,
    planId: preview.previewId,
    scopePath: snapshot.info.scopePath,
    info: snapshot.info,
    items,
    plan: preview.plan,
    execution,
  });
  if (recovery.kind === "failed") {
    await advanceRecovery(ctx, recovery.recoveryId, "failed");
    throw new Error(
      "SealSVN could not save an independent copy of the local changes, so nothing was discarded. " +
      `Fix the cause and preview the revert again.\n${recovery.reason}`,
    );
  }
  const recoveryId = recovery.kind === "captured" ? recovery.recoveryId : undefined;
  await advanceRecovery(ctx, recoveryId, "executing");
  // The record's terminal state follows the measured outcome, so the
  // `finally` below labels it from the verdict rather than from the
  // command's exit code.
  let recoveryOutcome: "recovered" | "failed" = "failed";
  try {
  execution.onProgress?.({ phase: "revert", message: "Reverting the approved paths." });
  const output: string[] = [];
  // Only the chunked command branch can revert part of the target list,
  // because the `--targets` file branch is one atomic command. Record the
  // targets of every chunk that succeeded so a later chunk failure cannot
  // hide the chunks that already mutated the working copy.
  const revertedPaths: string[] = [];
  const onChunkReverted = (chunkAbsolutePaths: readonly string[]) => {
    for (const absolutePath of chunkAbsolutePaths) {
      revertedPaths.push(toRelativeDisplayPath(snapshot.info.scopePath, absolutePath));
    }
  };

  // the outcome is measured, not assumed. After the revert the
  // service reads the status once more and decides per target whether the
  // approved change is really gone. "Completed" then means "verified clean,
  // or verified to the exact residue the plan promised", and a status
  // failure yields honest partial verification instead of a complete one.
  const expectedResidue = new Map((preview.plan?.effects ?? []).flatMap((effect) => (
    effect.revert ? [[effect.target, effect.revert.localFile] as const] : []
  )));
  const verify = async (
    commandState: OperationOutcome["commandState"],
    executedPaths: readonly string[] | undefined,
    recheck: StatusSnapshot | undefined,
  ): Promise<OperationOutcome> => {
    // `undefined` means the command covered every approved target; a value
    // means only those targets were commanded, so the rest stay unresolved.
    const executed = executedPaths === undefined ? undefined : new Set(executedPaths);
    const cleanTargets = new Set<string>();
    if (recheck !== undefined) {
      const statusByPath = new Map(recheck.items.map((item) => [item.path, item]));
      for (const targetPath of preview.paths) {
        if (executed !== undefined && !executed.has(targetPath)) continue;
        const expected = expectedResidue.get(targetPath);
        if (expected === undefined) continue;
        const currentItem = statusByPath.get(targetPath);
        // A plain addition keeps its local file, so SVN still reports it
        // as unversioned afterwards — that leftover IS the verified
        // outcome. Any other status entry means the change survives.
        if (expected === "kept-unversioned") {
          if (currentItem?.itemStatus === "unversioned") cleanTargets.add(targetPath);
          continue;
        }
        if (currentItem !== undefined) continue;
        if (expected === "none") {
          // A clean status entry already proves the change is gone.
          cleanTargets.add(targetPath);
          continue;
        }
        const residue = await fileExists(path.join(snapshot.info.scopePath, targetPath));
        // `restored-from-base` leaves the pristine local file behind;
        // `removed` (the copy end of a move) deletes it.
        const resolved = expected === "removed" ? !residue : residue;
        if (resolved) cleanTargets.add(targetPath);
      }
    }
    const completedTargets = preview.paths.filter((targetPath) => cleanTargets.has(targetPath));
    const unresolvedTargets = preview.paths.filter((targetPath) => !cleanTargets.has(targetPath));
    return {
      planId: preview.previewId,
      commandState,
      // A missing recheck means the per-target verdict is unknown, which
      // is reported as partial rather than as a fabricated success.
      verificationState: recheck === undefined ? "partial" : "complete",
      completedTargets,
      unresolvedTargets,
    };
  };

  if (exactItems.length) {
    // --depth empty fails atomically on a directory with scheduled
    // children, so exact targets run deepest path first (measured in
    // revert-semantics).
    const bottomUp = [...exactItems]
      .sort((left, right) => right.path.split("/").length - left.path.split("/").length)
      .map((item) => item.absolutePath);
    try {
      const exactOutput = await ctx.runPathOperation(
        "revert", ["--depth", "empty"], snapshot.info.scopePath, bottomUp, 180_000, execution, false, onChunkReverted,
      );
      if (exactOutput) output.push(exactOutput);
    } catch (error) {
      output.push(error instanceof Error ? error.message : String(error));
      // The chunks that did run are still verified; the targets that
      // never reached a command stay in unresolvedTargets.
      const outcome = await verify("failed", revertedPaths, await revertRecheck(ctx, snapshot.info, items, execution));
      recoveryOutcome = recoveryVerdict(outcome);
      return {
        kind: "revert" as const,
        paths: preview.paths,
        // Carried so the UI states the executed plan's real recovery
        // capability instead of a hard-coded promise.
        recovery: preview.plan?.recovery ?? "none",
        ...(recoveryId === undefined ? {} : { recoveryId }),
        recoveryVerified: recoveryOutcome === "recovered",
        output: output.join(os.EOL),
        outcome,
      };
    }
  }
  for (const item of subtreeItems) {
    try {
      const subtreeOutput = await ctx.runPathOperation(
        "revert", ["--depth", "infinity"], snapshot.info.scopePath, [item.absolutePath], 180_000, execution, false, onChunkReverted,
      );
      if (subtreeOutput) output.push(subtreeOutput);
    } catch (error) {
      output.push(error instanceof Error ? error.message : String(error));
      const outcome = await verify("failed", revertedPaths, await revertRecheck(ctx, snapshot.info, items, execution));
      recoveryOutcome = recoveryVerdict(outcome);
      return {
        kind: "revert" as const,
        paths: preview.paths,
        // Carried so the UI states the executed plan's real recovery
        // capability instead of a hard-coded promise.
        recovery: preview.plan?.recovery ?? "none",
        ...(recoveryId === undefined ? {} : { recoveryId }),
        recoveryVerified: recoveryOutcome === "recovered",
        output: output.join(os.EOL),
        outcome,
      };
    }
  }
  // read the status once more so the outcome is measured per
  // target instead of assumed. A failed recheck keeps the command outcome
  // and reports the per-target verdict as honestly unknown.
  {
    const outcome = await verify("succeeded", undefined, await revertRecheck(ctx, snapshot.info, items, execution));
    recoveryOutcome = recoveryVerdict(outcome);
    return {
      kind: "revert" as const,
      paths: preview.paths,
      recovery: preview.plan?.recovery ?? "none",
      ...(recoveryId === undefined ? {} : { recoveryId }),
      recoveryVerified: recoveryOutcome === "recovered",
      output: output.join(os.EOL),
      outcome,
    };
  }
  } finally {
    // the record's own state has to match what really happened.
    // A revert that finished its targets leaves a file that can be put
    // back; one that stopped part-way leaves a copy whose usefulness is
    // unknown, and the record says exactly that.
    await recordRecoveryPostWrite(ctx, recoveryId, snapshot.info.scopePath, execution);
    await advanceRecovery(ctx, recoveryId, recoveryOutcome);
  }
}

/**
 * Revert previews bind the exact (node-scoped) targets through the regular
 * selection state hash and additionally fingerprint each subtree-scoped
 * directory (copied/deleted/replaced/tree-conflicted) with its full
 * `svn status --xml --verbose` structure, because those descendants are not
 * enumerable in the scope status snapshot.
 */
async function revertPreconditionHash(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  exactItems: readonly StatusItem[],
  subtreeItems: readonly StatusItem[],
  execution: SvnExecutionOptions = {},
): Promise<string> {
  const selection = await selectionStateHash(ctx, info, exactItems, execution);
  const subtreeHashes: string[] = [];
  for (const item of subtreeItems) {
    const result = await ctx.runner.run(
      ["status", "--xml", "--verbose", "--ignore-externals", "--depth", "infinity", "--non-interactive", "--", toSvnPathArgument(item.absolutePath)],
      statusRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 90_000 }),
    );
    subtreeHashes.push(statusStructureFingerprint(result.stdout, info).hash);
  }
  return createHash("sha256").update(`${selection}\0${subtreeHashes.join("\0")}`).digest("hex");
}

/**
 * Reads the status of the reverted targets a second time so a revert can be
 * verified per target; only those entries are read, so only those targets
 * are asked. Returns `undefined` when SVN cannot answer, which the caller
 * turns into `verificationState: "partial"` rather than an invented success.
 */
async function revertRecheck(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  targets: readonly StatusItem[],
  execution: SvnExecutionOptions = {},
): Promise<StatusSnapshot | undefined> {
  try {
    const outputs = await runTargetedStatusScan(ctx.runner, info, targets.map((item) => item.absolutePath), {
      depth: "empty",
      ...(execution.signal ? { signal: execution.signal } : {}),
    });
    if (outputs) {
      const items = (await Promise.all(outputs.map((output) => parseStatusXml(output, info))))
        .flatMap((snapshot) => snapshot.items);
      return { info, generatedAt: new Date().toISOString(), hash: statusHash(items), items };
    }
    const result = await ctx.runner.run(
      ["status", "--xml", "--ignore-externals", "--non-interactive", "--", toSvnPathArgument(info.scopePath)],
      statusRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 90_000 }),
    );
    return await parseStatusXml(result.stdout, info);
  } catch {
    return undefined;
  }
}

/** Every versioned property on one exact target; `{}` when it has none. */
async function readLocalProperties(
  ctx: OperationContext,
  absolutePath: string,
  cwd: string,
  execution: SvnExecutionOptions = {},
): Promise<Record<string, string>> {
  const result = await ctx.runner.run(
    ["proplist", "--xml", "--verbose", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
    runnerOptions(quietExecution(execution), { cwd, timeoutMs: 30_000 }),
  );
  return parsePropertyMapXml(result.stdout);
}

/**
 * copies every capturable revert target before the destructive
 * command runs.
 *
 * The order is the whole point: nothing here touches the working copy, and a
 * failure of any kind returns the reason instead of proceeding. A revert that
 * cannot keep its promise must not run, and it must never report "backed up"
 * for a copy it did not verify.
 */
async function captureRevertRecovery(ctx: OperationContext, args: {
  sessionId: string;
  planId: string;
  scopePath: string;
  info: WorkingCopyInfo;
  items: readonly StatusItem[];
  plan: OperationPlan | undefined;
  execution: SvnExecutionOptions;
}): Promise<
  | { kind: "skipped" }
  | { kind: "failed"; reason: string; recoveryId?: string }
  | { kind: "captured"; recoveryId: string; capturedTargets: readonly string[] }
> {
  const store = ctx.recoveryStore;
  if (!store) return { kind: "skipped" };
  const { captureTargets } = planRevertRecovery({
    items: args.items,
    effects: args.plan?.effects ?? [],
    paths: args.items.map((item) => item.path),
  });
  if (captureTargets.length === 0) return { kind: "skipped" };

  const itemsByPath = new Map(args.items.map((item) => [item.path, item]));
  const targets = [];
  for (const target of captureTargets) {
    const item = itemsByPath.get(target.path);
    if (!item) continue;
    // Every local property is read when status reports a property
    // difference; the restore step writes back only the ones BASE also has,
    // so a locally added property is not resurrected by a restore.
    const properties = target.readProperties
      ? await readLocalProperties(ctx, item.absolutePath, args.scopePath, args.execution)
      : {};
    targets.push({
      path: target.path,
      sourcePath: item.absolutePath,
      captureMode: target.captureMode,
      baseRevision: item.revision ?? null,
      properties,
    });
  }
  if (targets.length === 0) return { kind: "skipped" };

  args.execution.onProgress?.({
    phase: "recovery",
    message: `Saving an independent copy of ${targets.length} item(s) before discarding local changes.`,
    ...(targets[0] ? { currentPath: targets[0].path } : {}),
  });

  const record = await store.create({
    operationKind: "revert",
    planId: args.planId,
    sessionId: args.sessionId,
    workingCopyRoot: args.info.workingCopyRoot,
    scopePath: args.info.scopePath,
    targets,
  });
  const results = await store.capture(record, args.execution.signal ? { signal: args.execution.signal } : {});
  const failed = results.filter((result) => result.status === "failed");
  if (failed.length > 0) {
    return {
      kind: "failed",
      recoveryId: record.id,
      reason: failed
        .map((result) => `${result.path}: ${result.reason ?? "the recovery copy could not be verified"}`)
        .join("\n"),
    };
  }
  return { kind: "captured", recoveryId: record.id, capturedTargets: record.targets.map((target) => target.path) };
}

/** Best-effort lifecycle reporting; a copy already on disk stays usable. */
async function advanceRecovery(
  ctx: OperationContext,
  recoveryId: string | undefined,
  state: "executing" | "verifying" | "recovered" | "failed",
): Promise<void> {
  const store = ctx.recoveryStore;
  if (!store || !recoveryId) return;
  try {
    const record = await store.read(recoveryId);
    if (record) await store.transition(record, state);
  } catch {
    // A lifecycle label is not worth failing a completed revert over; the
    // startup reconciliation reports the record's real state instead.
  }
}

/**
 * records what the destructive write left at each captured path.
 *
 * Without this fingerprint a later restore cannot tell "the file is exactly
 * what the revert produced" from "the file was edited afterwards", and the
 * only safe answer would be to refuse every restore. Hashing is local and
 * bounded per file; a failure here is reported as no fingerprint, which
 * makes the restore path conservative rather than wrong.
 */
async function recordRecoveryPostWrite(
  ctx: OperationContext,
  recoveryId: string | undefined,
  scopePath: string,
  execution: SvnExecutionOptions,
): Promise<void> {
  const store = ctx.recoveryStore;
  if (!store || !recoveryId) return;
  try {
    const record = await store.read(recoveryId);
    if (!record) return;
    const fingerprints = new Map<string, string | null>();
    const propertyFingerprints = new Map<string, string | null>();
    for (const target of record.targets) {
      if (target.state !== "captured") continue;
      const absolutePath = path.join(scopePath, ...target.path.split("/"));
      try {
        const stats = await stat(absolutePath, { bigint: true });
        if (!stats.isFile()) {
          fingerprints.set(target.path, null);
          continue;
        }
        fingerprints.set(target.path, (await measureFile(absolutePath, stats)).sha256);
        propertyFingerprints.set(target.path, await readLocalPropertiesHash(ctx, absolutePath, scopePath, execution));
      } catch {
        // A path the revert removed, or one that cannot be read, records no
        // fingerprint; the restore planner then falls back to the exact
        // captured content as its only safe case.
        fingerprints.set(target.path, null);
        propertyFingerprints.set(target.path, null);
      }
    }
    await store.markPostWrite(record, fingerprints, propertyFingerprints);
  } catch {
    // Same reasoning as the lifecycle label: the copy itself is unaffected.
  }
}
