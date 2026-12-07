import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolvePreconditionHash } from "../operation-preconditions.js";
import { isNativePathInside, resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import { DEFAULT_CONFLICT_TEXT_LIMIT_BYTES, loadConflictDocumentFromInfoXml } from "../conflicts.js";
import { repositoryUrlsEqual } from "../repository-url.js";
import { MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "../status-limits.js";
import { parseInfoFilePathsXml } from "../xml.js";
import type { ConflictResolutionChoice, ConflictTarget, OperationPreview, WorkingCopyInfo } from "../types.js";
import type {
  InternalConflictTarget,
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
  StoredResolveTarget,
} from "./context.js";
import {
  cleanRelativePaths,
  credentialFreeExecution,
  MAX_EXACT_OPERATION_TARGETS,
  nativePathKey,
  nativePathsEqual,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * Conflict resolution: marks exact conflicted paths resolved, owner by owner,
 * with the choice the user reviewed. Each target is bound to its conflict
 * state token so any change after preview cancels the resolution.
 */

export const CONFLICT_RESOLUTION_CHOICE_SET = {
  working: true,
  "merge-directories": true,
  "mine-conflict": true,
  "theirs-conflict": true,
  "mine-full": true,
  "theirs-full": true,
} as const satisfies Readonly<Record<ConflictResolutionChoice, true>>;

export const CONFLICT_RESOLUTION_CHOICES = Object.freeze(
  Object.keys(CONFLICT_RESOLUTION_CHOICE_SET) as ConflictResolutionChoice[],
);

export function isConflictResolutionChoice(value: string): value is ConflictResolutionChoice {
  return Object.hasOwn(CONFLICT_RESOLUTION_CHOICE_SET, value);
}

export function conflictAspectCount(target: ConflictTarget): number {
  return Number(target.itemStatus === "conflicted")
    + Number(target.propertyStatus === "conflicted")
    + Number(target.treeConflicted);
}

export function assertNonWorkingResolutionIsUnambiguous(
  accept: ConflictResolutionChoice,
  targets: readonly InternalConflictTarget[],
): void {
  if (accept === "working" || accept === "merge-directories") return;
  if (targets.some(({ target }) => target.treeConflicted || conflictAspectCount(target) !== 1)) {
    throw new Error(
      "Tree, combined, or ambiguous conflicts can only be marked resolved with the current working state; review them in the Conflict Editor.",
    );
  }
}

export function conflictResolutionDescription(accept: ConflictResolutionChoice): string {
  switch (accept) {
    case "working":
      return "Keeps the current working files and marks these exact conflicts as resolved.";
    case "merge-directories":
      return "Takes the incoming item that Update could not add and keeps every local file in place; local files that differ from the incoming version show as modified.";
    case "mine-conflict":
      return "Keeps the automatic merge and uses your local changes only for conflicting sections before marking them resolved.";
    case "theirs-conflict":
      return "Keeps the automatic merge and uses incoming changes only for conflicting sections before marking them resolved.";
    case "mine-full":
      return "Replaces conflicted content with your full local version before marking it resolved.";
    case "theirs-full":
      return "Replaces conflicted content with the full incoming version before marking it resolved.";
  }
}

export async function previewResolve(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"resolve">,
  scopeReference: string,
  expectedIdentity: RepositorySessionIdentity | undefined,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  if (!isConflictResolutionChoice(request.accept)) {
    throw new Error("Conflict resolution choice is invalid.");
  }
  if (!request.paths.length || request.paths.length > MAX_EXACT_OPERATION_TARGETS) {
    throw new Error(`Conflict resolution requires between 1 and ${MAX_EXACT_OPERATION_TARGETS} exact targets.`);
  }
  const localExecution = credentialFreeExecution(execution);
  const paths = cleanRelativePaths(request.paths);
  // Taking the incoming item must see every conflict nested in a directory; any
  // other choice reads only the selected paths.
  const scan = request.accept === "merge-directories"
    ? await ctx.scanConflictInventory(scopeReference, localExecution)
    : await ctx.locateConflictTargets(scopeReference, paths, localExecution);
  ctx.assertRepositorySessionIdentity(scan.primaryInfo, expectedIdentity);
  ctx.assertWriteAllowed(scan.primaryInfo);
  const absolutePaths = await Promise.all(paths.map((itemPath) =>
    resolvePathWithin(itemPath, scan.primaryInfo.scopePath, scan.primaryInfo.workingCopyRoot)));
  const selectedTargets = absolutePaths.map((absolutePath, index) => {
    const target = scan.targets.find((candidate) => nativePathsEqual(candidate.absolutePath, absolutePath));
    if (!target) {
      if (scan.inventory.state === "partial") {
        throw new Error(`Conflict inventory is incomplete; retry before resolving ${paths[index]}.`);
      }
      throw new Error(`SVN no longer reports a conflict for: ${paths[index]}`);
    }
    ctx.assertWriteAllowed(target.ownerInfo, [target.absolutePath]);
    return target;
  });
  assertNonWorkingResolutionIsUnambiguous(request.accept, selectedTargets);
  if (request.accept === "merge-directories") {
    if (selectedTargets.length !== 1) {
      throw new Error("Taking the incoming item requires exactly one conflicted path.");
    }
    const selectedDirectory = selectedTargets[0]!.absolutePath;
    if (scan.targets.some((candidate) => (
      !nativePathsEqual(candidate.absolutePath, selectedDirectory)
      && isNativePathInside(selectedDirectory, candidate.absolutePath)
    ))) {
      throw new Error("Taking the incoming item is unavailable while the selected directory contains another conflict.");
    }
    await assertMergeDirectoriesTarget(ctx, selectedTargets[0]!, localExecution);
  }

  const resolveTargets: StoredResolveTarget[] = [];
  for (let index = 0; index < selectedTargets.length; index += 1) {
    const selected = selectedTargets[index]!;
    resolveTargets.push({
      path: paths[index]!,
      absolutePath: selected.absolutePath,
      ownerScopePath: selected.ownerInfo.scopePath,
      ownerWorkingCopyRoot: selected.ownerInfo.workingCopyRoot,
      ownerRepositoryRoot: selected.ownerInfo.repositoryRoot,
      ownerRepositoryUrl: selected.ownerInfo.repositoryUrl,
      ownerRepositoryUuid: selected.ownerInfo.repositoryUuid,
      stateToken: await ctx.conflictTargetStateToken(selected, localExecution),
    });
  }
  const preconditionHash = resolvePreconditionHash({
    accept: request.accept,
    primaryInfo: scan.primaryInfo,
    targets: resolveTargets,
  });
  const ownerCounts = new Map<string, number>();
  for (const { target } of selectedTargets) {
    ownerCounts.set(target.owner.path, (ownerCounts.get(target.owner.path) ?? 0) + 1);
  }
  const ownerPaths = [...ownerCounts.keys()];
  const destructiveChoice = request.accept !== "working" && request.accept !== "merge-directories";
  const stored: StoredOperationPreview = {
    ...common,
    kind: "resolve",
    scopePath: scan.primaryInfo.scopePath,
    request: { kind: "resolve", paths, accept: request.accept },
    preconditionHash,
    resolveTargets,
    title: "Confirm Conflict Resolution",
    description: conflictResolutionDescription(request.accept),
    paths,
    details: [
      { label: "Accept", value: request.accept },
      { label: "Selection", value: `${paths.length} exact conflicted path(s)` },
      ...(ownerPaths.length > 1
        ? [
            { label: "Working copies", value: String(ownerPaths.length) },
            ...ownerPaths.map((ownerPath) => ({
              label: ownerPath === "." ? "Active working copy" : `External · ${ownerPath}`,
              value: `${ownerCounts.get(ownerPath)} path(s)`,
            })),
          ]
        : ownerPaths[0] !== "."
          ? [{ label: "External owner", value: ownerPaths[0]! }]
          : []),
    ],
    warnings: [
      ...(destructiveChoice ? ["This choice overwrites one side of each conflict. Review every path before continuing."] : []),
      ...(request.accept === "merge-directories"
        ? ["Local files are kept. Any that differ from the incoming version will show as modified."]
        : []),
      ...(ownerPaths.length > 1 ? ["Multiple working copies are resolved sequentially; a later failure cannot undo an earlier completed group."] : []),
      ...(scan.inventory.state === "partial" ? ["Other working-copy scopes could not be scanned; only the exact verified paths above will be resolved."] : []),
    ],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeResolve(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"resolve">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.resolveTargets?.length) throw new Error("Conflict resolution preview is incomplete.");
  const localExecution = credentialFreeExecution(execution);
  const scan = request.accept === "merge-directories"
    ? await ctx.scanConflictInventory(preview.scopePath, localExecution)
    : await ctx.locateConflictTargets(
        preview.scopePath,
        preview.resolveTargets.map((target) => target.path),
        localExecution,
      );
  if (
    !nativePathsEqual(scan.primaryInfo.scopePath, info.scopePath) ||
    !nativePathsEqual(scan.primaryInfo.workingCopyRoot, info.workingCopyRoot) ||
    scan.primaryInfo.repositoryUuid !== info.repositoryUuid
  ) {
    throw new Error("Primary working-copy identity changed after conflict resolution preview.");
  }

  const currentTargets: Array<{
    stored: StoredResolveTarget;
    target: InternalConflictTarget;
  }> = [];
  const currentStoredTargets: StoredResolveTarget[] = [];
  for (const stored of preview.resolveTargets) {
    const absolutePath = await resolvePathWithin(
      stored.path,
      scan.primaryInfo.scopePath,
      scan.primaryInfo.workingCopyRoot,
    );
    if (!nativePathsEqual(absolutePath, stored.absolutePath)) {
      throw new Error(`Conflict target path changed after preview: ${stored.path}`);
    }
    const target = scan.targets.find((candidate) => nativePathsEqual(candidate.absolutePath, absolutePath));
    if (!target) {
      if (scan.inventory.state === "partial") {
        throw new Error(`Conflict inventory is incomplete; retry before resolving ${stored.path}.`);
      }
      throw new Error(`SVN no longer reports a conflict for: ${stored.path}`);
    }
    if (
      !nativePathsEqual(target.ownerInfo.scopePath, stored.ownerScopePath) ||
      !nativePathsEqual(target.ownerInfo.workingCopyRoot, stored.ownerWorkingCopyRoot) ||
      target.ownerInfo.repositoryUuid !== stored.ownerRepositoryUuid ||
      !repositoryUrlsEqual(target.ownerInfo.repositoryRoot, stored.ownerRepositoryRoot) ||
      !repositoryUrlsEqual(target.ownerInfo.repositoryUrl, stored.ownerRepositoryUrl)
    ) {
      throw new Error(`Conflict target changed working-copy ownership after preview: ${stored.path}`);
    }
    ctx.assertWriteAllowed(target.ownerInfo, [target.absolutePath]);
    assertNonWorkingResolutionIsUnambiguous(request.accept, [target]);
    if (request.accept === "merge-directories") {
      await assertMergeDirectoriesTarget(ctx, target, localExecution);
    }
    const stateToken = await ctx.conflictTargetStateToken(target, localExecution);
    const currentStored = {
      ...stored,
      absolutePath: target.absolutePath,
      ownerScopePath: target.ownerInfo.scopePath,
      ownerWorkingCopyRoot: target.ownerInfo.workingCopyRoot,
      ownerRepositoryRoot: target.ownerInfo.repositoryRoot,
      ownerRepositoryUrl: target.ownerInfo.repositoryUrl,
      ownerRepositoryUuid: target.ownerInfo.repositoryUuid,
      stateToken,
    };
    currentStoredTargets.push(currentStored);
    currentTargets.push({ stored: currentStored, target });
  }
  const currentHash = resolvePreconditionHash({
    accept: request.accept,
    primaryInfo: scan.primaryInfo,
    targets: currentStoredTargets,
  });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Conflict metadata, artifacts, or working content changed after preview; resolution was cancelled.");
  }
  if (request.accept === "merge-directories") {
    const selectedDirectory = currentTargets[0]!.target.absolutePath;
    if (scan.targets.some((candidate) => (
      !nativePathsEqual(candidate.absolutePath, selectedDirectory)
      && isNativePathInside(selectedDirectory, candidate.absolutePath)
    ))) {
      throw new Error("Taking the incoming item was cancelled because the directory now contains another conflict.");
    }
  }

  const ownerGroups = new Map<string, {
    ownerInfo: WorkingCopyInfo;
    paths: string[];
    absolutePaths: string[];
  }>();
  for (const current of currentTargets) {
    const key = nativePathKey(current.target.ownerInfo.workingCopyRoot);
    const group = ownerGroups.get(key) ?? {
      ownerInfo: current.target.ownerInfo,
      paths: [],
      absolutePaths: [],
    };
    group.paths.push(current.stored.path);
    group.absolutePaths.push(current.target.absolutePath);
    ownerGroups.set(key, group);
  }

  const output: string[] = [];
  for (const group of ownerGroups.values()) {
    execution.onProgress?.({
      phase: "resolve",
      message: `Resolving ${group.paths.length} approved conflict${group.paths.length === 1 ? "" : "s"} in one working copy.`,
      ...(group.paths[0] ? { currentPath: group.paths[0] } : {}),
    });
    const groupOutput = request.accept === "merge-directories"
      ? await takeIncomingKeepingLocalFiles(ctx, group.ownerInfo, group.absolutePaths, localExecution)
      : await ctx.runPathOperation(
          "resolve",
          ["--accept", request.accept, "--depth", "empty"],
          group.ownerInfo.workingCopyRoot,
          group.absolutePaths,
          180_000,
          localExecution,
        );
    if (groupOutput) output.push(groupOutput);
    for (let index = 0; index < group.absolutePaths.length; index += 1) {
      if (await ctx.ownerStillReportsConflict(
        group.ownerInfo,
        group.absolutePaths[index]!,
        localExecution,
      )) {
        throw new Error(`SVN still reports the path as conflicted after resolve: ${group.paths[index]}`);
      }
    }
  }
  return {
    kind: "resolve" as const,
    paths: preview.paths,
    output: output.join(os.EOL),
  };
}

async function assertMergeDirectoriesTarget(
  ctx: OperationContext,
  target: InternalConflictTarget,
  execution: SvnExecutionOptions = {},
): Promise<void> {
  if (
    target.target.itemStatus === "conflicted"
    || target.target.propertyStatus === "conflicted"
    || !target.target.treeConflicted
  ) {
    throw new Error("Taking the incoming item requires one pure tree conflict.");
  }
  const result = await ctx.runner.run(
    ["info", "--xml", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(target.absolutePath)],
    {
      cwd: target.ownerInfo.workingCopyRoot,
      timeoutMs: 30_000,
      maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
      ...(execution.signal ? { signal: execution.signal } : {}),
    },
  );
  const snapshot = await loadConflictDocumentFromInfoXml(
    result.stdout,
    target.absolutePath,
    target.ownerInfo.workingCopyRoot,
    { maxTextBytes: DEFAULT_CONFLICT_TEXT_LIMIT_BYTES },
  );
  const treeConflict = snapshot.metadata.treeConflicts[0];
  if (
    snapshot.metadata.aspects.length !== 1
    || snapshot.metadata.aspects[0] !== "tree"
    || snapshot.metadata.treeConflicts.length !== 1
    || treeConflict?.operation !== "update"
    || treeConflict.action !== "add"
    || treeConflict.reason !== "unversioned"
  ) {
    throw new Error(
      "Taking the incoming item is only available when Update adds an item over an unversioned local one.",
    );
  }
}

/**
 * Finishes an Update that stopped at an unversioned local item: the incoming
 * item becomes versioned, as `svn update --force` would have made it, and
 * every local file keeps its bytes. SVN's revert writes the incoming text
 * over any file it finds, so the local files under the target are moved
 * aside first and put back afterwards; a file whose content differs from
 * the incoming version then reads as a local modification.
 */
async function takeIncomingKeepingLocalFiles(
  ctx: OperationContext,
  ownerInfo: WorkingCopyInfo,
  absolutePaths: readonly string[],
  execution: SvnExecutionOptions,
): Promise<string> {
  const holdingDirectory = path.join(ownerInfo.workingCopyRoot, `.sealsvn-kept-${randomUUID()}`);
  const heldFiles: { original: string; held: string }[] = [];
  let output = "";
  let failure: unknown;
  try {
    for (const absolutePath of absolutePaths) {
      const result = await ctx.runner.run(
        ["info", "--xml", "--depth", "infinity", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
        {
          cwd: ownerInfo.workingCopyRoot,
          timeoutMs: 120_000,
          maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
          ...(execution.signal ? { signal: execution.signal } : {}),
        },
      );
      for (const original of parseInfoFilePathsXml(result.stdout, ownerInfo.workingCopyRoot)) {
        const stats = await lstat(original).catch(() => undefined);
        if (!stats?.isFile()) continue;
        if (!heldFiles.length) await mkdir(holdingDirectory);
        const held = path.join(holdingDirectory, String(heldFiles.length));
        await rename(original, held);
        heldFiles.push({ original, held });
      }
    }
    output = await ctx.runPathOperation(
      "revert",
      ["--depth", "infinity"],
      ownerInfo.workingCopyRoot,
      absolutePaths,
      180_000,
      execution,
    );
  } catch (error) {
    failure = error;
  }
  const unrestored: string[] = [];
  for (const { original, held } of heldFiles) {
    try {
      await mkdir(path.dirname(original), { recursive: true });
      await rm(original, { force: true });
      await rename(held, original);
    } catch {
      unrestored.push(`${held} -> ${original}`);
    }
  }
  if (unrestored.length) {
    throw new Error(`Some local files could not be put back; they are kept here: ${unrestored.join("; ")}`);
  }
  if (heldFiles.length) await rm(holdingDirectory, { recursive: true, force: true });
  if (failure) throw failure;
  return output;
}
