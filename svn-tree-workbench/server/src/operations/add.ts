import { randomUUID } from "node:crypto";
import os from "node:os";
import { resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import type { AddPreview } from "../types.js";
import { effectiveUnversionedAddItems, groupUnversionedAddItemsByDepth } from "../unversioned-tree.js";
import type { OperationContext, StoredAddPreview } from "./context.js";
import {
  chunkCommandPaths,
  cleanRelativePaths,
  PREVIEW_TTL_MS,
  quietExecution,
  repositorySessionIdentity,
  requireSelectedItems,
  runnerOptions,
  selectionHash,
  storeBoundedWritePreview,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * Add to SVN at depth empty. `previewAdd` expands a selected unversioned
 * directory to its reviewed contents; `previewAddExact` (preparation APIs)
 * never expands anything.
 */

const MAX_STORED_ADD_PREVIEWS = 64;

export async function previewAdd(
  ctx: OperationContext,
  sessionId: string,
  scopeReference: string,
  selectedPathsInput: readonly string[],
  expectedIdentity?: RepositorySessionIdentity,
  signal?: AbortSignal,
): Promise<AddPreview> {
  const selectedPaths = cleanRelativePaths(selectedPathsInput);
  const snapshot = await ctx.status(scopeReference, signal ? { signal } : undefined, expectedIdentity, {
    targets: selectedPaths,
  });
  ctx.assertWriteAllowed(snapshot.info);
  const incompleteDirectories = new Set(snapshot.unversionedExpansionIssues?.map((issue) => issue.path) ?? []);
  const incompleteSelections = selectedPaths.filter((selectedPath) => incompleteDirectories.has(selectedPath));
  if (incompleteSelections.length > 0) {
    throw new Error(`Directory contents could not be fully reviewed for Add to SVN: ${incompleteSelections.join(", ")}. Reduce the directory contents or add an ignore rule first.`);
  }
  const items = effectiveUnversionedAddItems(snapshot.items, selectedPaths);
  const preview: StoredAddPreview = {
    previewId: randomUUID(),
    sessionId,
    scopePath: snapshot.info.scopePath,
    repositoryIdentity: repositorySessionIdentity(snapshot.info),
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    paths: items.map((item) => item.path),
    snapshotHash: await selectionHash(items),
  };
  storeBoundedWritePreview(ctx.addPreviews, preview, MAX_STORED_ADD_PREVIEWS);
  return preview;
}

// Preparation APIs require every path to be named explicitly. In particular,
// selecting a directory here never expands it to its unversioned children.
export async function previewAddExact(
  ctx: OperationContext,
  sessionId: string,
  scopeReference: string,
  selectedPathsInput: readonly string[],
  expectedIdentity?: RepositorySessionIdentity,
): Promise<AddPreview> {
  const selectedPaths = cleanRelativePaths(selectedPathsInput);
  const snapshot = await ctx.status(scopeReference, undefined, expectedIdentity, { targets: selectedPaths });
  ctx.assertWriteAllowed(snapshot.info);
  const items = requireSelectedItems(snapshot, selectedPaths);
  for (const item of items) {
    if (item.itemStatus !== "unversioned") throw new Error(`Only unversioned paths can be added: ${item.path}`);
    if (snapshot.unversionedExpansionIssues?.some((issue) => issue.path === item.path)) {
      throw new Error(`Directory contents could not be fully reviewed for Add to SVN: ${item.path}`);
    }
  }
  const preview: StoredAddPreview = {
    previewId: randomUUID(),
    sessionId,
    scopePath: snapshot.info.scopePath,
    repositoryIdentity: repositorySessionIdentity(snapshot.info),
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    paths: items.map((item) => item.path),
    snapshotHash: await selectionHash(items),
  };
  storeBoundedWritePreview(ctx.addPreviews, preview, MAX_STORED_ADD_PREVIEWS);
  return preview;
}

export async function executeAdd(
  ctx: OperationContext,
  sessionId: string,
  previewId: string,
  execution: SvnExecutionOptions = {},
) {
  const preview = ctx.addPreviews.get(previewId);
  if (!preview || preview.sessionId !== sessionId) throw new Error("Add preview is invalid or has already been used.");
  ctx.addPreviews.delete(previewId);
  if (Date.parse(preview.expiresAt) <= Date.now()) throw new Error("Add preview expired; review the current status again.");
  execution.onProgress?.({ phase: "validating", message: "Revalidating paths before Add to SVN." });
  const lockInfo = await ctx.info(preview.scopePath, execution.signal);
  ctx.assertRepositorySessionIdentity(lockInfo, preview.repositoryIdentity);
  return ctx.withResourceWrite(sessionId, lockInfo.workingCopyRoot, async () => {
    const snapshot = await ctx.status(
      preview.scopePath,
      quietExecution(execution),
      preview.repositoryIdentity,
      { targets: preview.paths },
    );
    ctx.assertWriteAllowed(snapshot.info);
    const currentItems = requireSelectedItems(snapshot, preview.paths);
    if ((await selectionHash(currentItems)) !== preview.snapshotHash) {
      throw new Error("Selected file status or content changed after preview; Add to SVN was cancelled.");
    }
    const output: string[] = [];
    for (const depthGroup of groupUnversionedAddItemsByDepth(currentItems)) {
      const absolutePaths = await Promise.all(
        depthGroup.map((item) =>
          resolvePathWithin(item.path, snapshot.info.scopePath, snapshot.info.workingCopyRoot),
        ),
      );
      ctx.assertWriteAllowed(snapshot.info, absolutePaths);
      for (const chunk of chunkCommandPaths(absolutePaths)) {
        execution.onProgress?.({ phase: "adding", message: "Scheduling the reviewed paths for addition." });
        const result = await ctx.runner.run(
          ["add", "--depth", "empty", "--no-ignore", "--non-interactive", "--", ...chunk.map(toSvnPathArgument)],
          runnerOptions(execution, { cwd: snapshot.info.scopePath, timeoutMs: 90_000, outputEncoding: "native" }),
        );
        if (result.stdout.trim()) output.push(result.stdout.trim());
      }
    }
    return { paths: preview.paths, output: output.join(os.EOL) };
  });
}
