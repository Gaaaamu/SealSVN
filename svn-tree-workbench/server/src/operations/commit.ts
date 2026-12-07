import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { commitBlockerErrorArgs, describeCommitBlockers, planCommitTargets } from "../commit-scope.js";
import { WorkbenchHttpError } from "../http-errors.js";
import { compileCommitPlan } from "../operation-planner.js";
import { resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import type { OperationOutcome } from "../../../shared/operation-plan.js";
import type { CommitPreview } from "../types.js";
import { canEncodeNativeText } from "../windows-encoding.js";
import type { OperationContext, StoredCommitPreview } from "./context.js";
import {
  cleanRelativePaths,
  MAX_SVN_MESSAGE_BYTES,
  PREVIEW_TTL_MS,
  quietExecution,
  relativeTargetPaths,
  repositorySessionIdentity,
  requireSelectedItems,
  runnerOptions,
  storeBoundedWritePreview,
  writeTargetsFile,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
} from "./shared.js";
import { selectionStateHash } from "./working-copy-state.js";

/**
 * SVN Commit of exact versioned paths at depth empty, bound to the reviewed
 * status, content, and property state of every selected path.
 */

const MAX_STORED_COMMIT_PREVIEWS = 64;

export async function previewCommit(
  ctx: OperationContext,
  sessionId: string,
  scopeReference: string,
  selectedPathsInput: readonly string[],
  messageInput: string,
  expectedIdentity?: RepositorySessionIdentity,
  signal?: AbortSignal,
): Promise<CommitPreview> {
  const message = messageInput.trim();
  if (!message) throw new Error("Commit message is required.");
  if (Buffer.byteLength(message, "utf8") > MAX_SVN_MESSAGE_BYTES) throw new Error("Commit message is too large.");
  const requestedPaths = cleanRelativePaths(selectedPathsInput);
  // The plan reads the requested paths and their ancestors only.
  const snapshot = await ctx.status(scopeReference, signal ? { signal } : undefined, expectedIdentity, {
    expandUnversioned: false,
    targets: requestedPaths,
  });
  ctx.assertWriteAllowed(snapshot.info);
  const plan = planCommitTargets(snapshot.items, requestedPaths);
  if (plan.blockers.length) {
    throw new WorkbenchHttpError(
      "OPERATION_PLAN_BLOCKED",
      describeCommitBlockers(plan.blockers),
      commitBlockerErrorArgs(plan.blockers[0]!),
    );
  }
  const selectedPaths = plan.targets;
  const items = requireSelectedItems(snapshot, selectedPaths);
  const unsupported = items.filter((item) => !item.isVersioned || item.itemStatus === "unversioned");
  if (unsupported.length) {
    throw new Error(`Unversioned paths must be added to SVN before commit: ${unsupported.map((item) => item.path).join(", ")}`);
  }
  const previewId = randomUUID();
  const intentRevision = ctx.allocateIntentRevision(sessionId);
  const operationPlan = compileCommitPlan({
    planId: previewId,
    intentRevision,
    items: snapshot.items,
    requestedPaths,
    commitScope: plan,
  });
  const preview: StoredCommitPreview = {
    previewId,
    sessionId,
    scopePath: snapshot.info.scopePath,
    repositoryIdentity: repositorySessionIdentity(snapshot.info),
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    message,
    paths: selectedPaths,
    requestedPaths,
    plan: operationPlan,
    snapshotHash: await selectionStateHash(ctx, snapshot.info, items, signal ? { signal } : {}),
  };
  storeBoundedWritePreview(ctx.commitPreviews, preview, MAX_STORED_COMMIT_PREVIEWS);
  return preview;
}

export async function executeCommit(
  ctx: OperationContext,
  sessionId: string,
  previewId: string,
  execution: SvnExecutionOptions = {},
) {
  const preview = ctx.commitPreviews.get(previewId);
  if (!preview || preview.sessionId !== sessionId) throw new Error("Commit preview is invalid or has already been used.");
  ctx.commitPreviews.delete(previewId);
  if (Date.parse(preview.expiresAt) <= Date.now()) throw new Error("Commit preview expired; review the current status again.");
  execution.onProgress?.({ phase: "validating", message: "Revalidating the reviewed commit." });
  const lockInfo = await ctx.info(preview.scopePath, execution.signal);
  ctx.assertRepositorySessionIdentity(lockInfo, preview.repositoryIdentity);
  return ctx.withResourceWrite(sessionId, lockInfo.workingCopyRoot, async () => {
    const snapshot = await ctx.status(
      preview.scopePath,
      quietExecution(execution),
      preview.repositoryIdentity,
      { expandUnversioned: false, targets: [...new Set([...preview.requestedPaths, ...preview.paths])] },
    );
    ctx.assertWriteAllowed(snapshot.info);
    const replay = planCommitTargets(snapshot.items, preview.requestedPaths);
    if (replay.blockers.length) {
      throw new WorkbenchHttpError(
        "OPERATION_PLAN_BLOCKED",
        describeCommitBlockers(replay.blockers),
        commitBlockerErrorArgs(replay.blockers[0]!),
      );
    }
    if (replay.targets.length !== preview.paths.length || replay.targets.some((target, index) => target !== preview.paths[index])) {
      throw new Error("Commit scope changed after preview; review the current status again.");
    }
    const currentItems = requireSelectedItems(snapshot, preview.paths);
    if ((await selectionStateHash(ctx, snapshot.info, currentItems)) !== preview.snapshotHash) {
      throw new Error("Selected file status or content changed after preview; the commit was cancelled.");
    }
    const absolutePaths = await Promise.all(
      preview.paths.map((selectedPath) =>
        resolvePathWithin(selectedPath, snapshot.info.scopePath, snapshot.info.workingCopyRoot),
      ),
    );
    ctx.assertWriteAllowed(snapshot.info, absolutePaths);
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-commit-"));
    try {
    const relativeTargets = relativeTargetPaths(snapshot.info.scopePath, absolutePaths);
    const messageFile = path.join(temporaryDirectory, "message.txt");
    await writeFile(messageFile, preview.message, "utf8");
    let commitArguments: string[];
    // --depth empty keeps every directory target scoped to its own node:
    // file targets commit fully, directory targets commit without carrying
    // unselected children. Move pairs are not auto-completed here; svn
    // rejects a one-sided move loudly (E200009 "both sides of the move must
    // be committed together") and pairing both ends belongs to the
    // planner.
    if (canEncodeNativeText(relativeTargets.join(os.EOL))) {
      const targetsFile = await writeTargetsFile(temporaryDirectory, relativeTargets);
      commitArguments = [
        "commit",
        "--targets",
        targetsFile,
        "--depth",
        "empty",
        "--file",
        messageFile,
        "--encoding",
        "UTF-8",
        "--non-interactive",
      ];
    } else {
      const characterCount = absolutePaths.reduce((total, itemPath) => total + itemPath.length + 3, 0);
      if (characterCount > 24_000) {
        throw new Error(
          "The selected Unicode paths exceed the safe Windows command length and are not representable in the active ANSI code page.",
        );
      }
      commitArguments = [
        "commit",
        "--depth",
        "empty",
        "--file",
        messageFile,
        "--encoding",
        "UTF-8",
        "--non-interactive",
        "--",
        ...absolutePaths.map(toSvnPathArgument),
      ];
    }
      execution.onProgress?.({ phase: "committing", message: "Sending the reviewed changes to the repository." });
      const result = await ctx.runner.run(commitArguments, runnerOptions(execution, {
        cwd: snapshot.info.scopePath,
        timeoutMs: 180_000,
        outputEncoding: "native",
      }, true));
      const revisionMatch = /Committed revision (\d+)\./i.exec(result.stdout);
      if (!revisionMatch) {
        throw new Error(
          `svn commit exited without reporting a committed revision; the repository state is unknown and must be verified before retrying. Output: ${result.stdout.trim() || "(empty)"}`,
        );
      }
      const outcome: OperationOutcome = {
        planId: preview.previewId,
        commandState: "succeeded",
        verificationState: "complete",
        completedTargets: preview.paths,
        unresolvedTargets: [],
      };
      return {
        revision: Number(revisionMatch[1]),
        paths: preview.paths,
        output: result.stdout.trim(),
        outcome,
      };
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  });
}
