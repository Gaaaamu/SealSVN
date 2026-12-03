import { randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { movePreconditionHash } from "../operation-preconditions.js";
import { isNativePathInside, resolvePathWithin, toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import type { RunSvnOptions } from "../svn-runner.js";
import type { OperationPreview, OperationRequest, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  cleanRelativePaths,
  nativePathsEqual,
  quietExecution,
  runnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";
import { assertSameWorkingCopy, localStructureFingerprint } from "./working-copy-state.js";

/**
 * SVN Move and Rename inside one working copy. A Windows case-only rename
 * goes through a reviewed temporary name and rolls back if the final step
 * fails.
 */

function isWindowsCaseOnlyPathChange(sourcePath: string, destinationPath: string): boolean {
  return process.platform === "win32" &&
    nativePathsEqual(sourcePath, destinationPath) &&
    path.resolve(sourcePath) !== path.resolve(destinationPath);
}

export async function previewMove(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"move" | "rename">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  if (path.isAbsolute(request.source)) throw new Error("Move source must be relative to the active scope.");
  const source = cleanRelativePaths([request.source])[0]!;
  const sourcePath = await resolvePathWithin(source, snapshot.info.scopePath, snapshot.info.workingCopyRoot);
  if (nativePathsEqual(sourcePath, snapshot.info.scopePath) || nativePathsEqual(sourcePath, snapshot.info.workingCopyRoot)) {
    throw new Error("Move cannot target the active scope or working-copy root.");
  }
  let destination: string;
  if (request.kind === "rename") {
    const name = request.name;
    if (!name || /[\\/\0\r\n]/.test(name) || name === "." || name === ".." || path.basename(name) !== name) {
      throw new Error("Rename name must be one filename without separators or control characters.");
    }
    const parent = path.posix.dirname(source);
    destination = parent === "." ? name : `${parent}/${name}`;
  } else {
    if (path.isAbsolute(request.destination)) throw new Error("Move destination must be relative to the active scope.");
    destination = cleanRelativePaths([request.destination])[0]!;
  }
  const destinationPath = await resolvePathWithin(destination, snapshot.info.scopePath, snapshot.info.workingCopyRoot);
  const caseOnlyRename = request.kind === "rename" && isWindowsCaseOnlyPathChange(sourcePath, destinationPath);
  if (nativePathsEqual(sourcePath, destinationPath) && !caseOnlyRename) {
    throw new Error("Move source and destination must be different.");
  }
  const sourceDetails = await lstat(sourcePath);
  if (!caseOnlyRename && sourceDetails.isDirectory() && isNativePathInside(sourcePath, destinationPath)) {
    throw new Error("A directory cannot be moved inside itself.");
  }
  const caseRenameIntermediatePath = caseOnlyRename
    ? path.join(path.dirname(sourcePath), `.svn-tree-workbench-case-rename-${randomUUID()}.tmp`)
    : undefined;
  ctx.assertWriteAllowed(snapshot.info, [
    sourcePath,
    destinationPath,
    ...(caseRenameIntermediatePath ? [caseRenameIntermediatePath] : []),
  ]);
  const sourceFingerprint = await localStructureFingerprint(ctx, snapshot.info, [sourcePath], quietExecution(execution));
  const destinationState = caseOnlyRename
    ? await caseOnlyRenameDestinationState(ctx, snapshot.info, sourcePath, destinationPath, quietExecution(execution))
    : await moveDestinationState(ctx, snapshot.info, destinationPath, quietExecution(execution));
  const intermediateState = caseRenameIntermediatePath
    ? await moveDestinationState(ctx, snapshot.info, caseRenameIntermediatePath, quietExecution(execution))
    : undefined;
  const normalizedRequest: OperationRequest = request.kind === "rename"
    ? { kind: "rename", source, name: request.name }
    : { kind: "move", source, destination };
  const stored: StoredOperationPreview = {
    ...common,
    kind: request.kind,
    scopePath: snapshot.info.scopePath,
    request: normalizedRequest,
    destinationPath,
    ...(caseRenameIntermediatePath ? { caseRenameIntermediatePath } : {}),
    preconditionHash: movePreconditionHash({
      info: snapshot.info,
      sourceFingerprint,
      destinationState,
      intermediateState,
    }),
    title: request.kind === "rename" ? "Confirm SVN Rename" : "Confirm SVN Move",
    description: request.kind === "rename"
      ? "Renames this versioned path within its current parent directory."
      : "Moves this versioned path to the exact destination in the same working copy.",
    paths: [source, destination],
    details: [
      { label: "Source", value: source },
      { label: "Destination", value: destination },
      ...(caseRenameIntermediatePath
        ? [{ label: "Temporary intermediate", value: toRelativeDisplayPath(snapshot.info.scopePath, caseRenameIntermediatePath) }]
        : []),
    ],
    warnings: caseRenameIntermediatePath
      ? ["Windows case-only renames use the displayed temporary path and automatically roll back if the final step fails."]
      : [],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeMove(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"move" | "rename">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.destinationPath) throw new Error("Move preview is incomplete.");
  const source = request.source;
  const sourcePath = await resolvePathWithin(source, info.scopePath, info.workingCopyRoot);
  const destination = request.kind === "move"
    ? request.destination
    : (() => {
        const parent = path.posix.dirname(source);
        return parent === "." ? request.name : `${parent}/${request.name}`;
      })();
  const destinationPath = await resolvePathWithin(destination, info.scopePath, info.workingCopyRoot);
  const caseOnlyRename = Boolean(preview.caseRenameIntermediatePath);
  if (
    !nativePathsEqual(destinationPath, preview.destinationPath) ||
    (caseOnlyRename && path.resolve(destinationPath) !== path.resolve(preview.destinationPath))
  ) {
    throw new Error("Move destination changed after preview.");
  }
  const intermediatePath = preview.caseRenameIntermediatePath;
  ctx.assertWriteAllowed(info, [sourcePath, destinationPath, ...(intermediatePath ? [intermediatePath] : [])]);
  const sourceFingerprint = await localStructureFingerprint(ctx, info, [sourcePath], quietExecution(execution));
  const destinationState = caseOnlyRename
    ? await caseOnlyRenameDestinationState(ctx, info, sourcePath, destinationPath, quietExecution(execution))
    : await moveDestinationState(ctx, info, destinationPath, quietExecution(execution));
  const intermediateState = intermediatePath
    ? await moveDestinationState(ctx, info, intermediatePath, quietExecution(execution))
    : undefined;
  const currentHash = movePreconditionHash({
    info,
    sourceFingerprint,
    destinationState,
    intermediateState,
  });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Move source, destination, or working-copy state changed after preview; move was cancelled.");
  }
  execution.onProgress?.({
    phase: request.kind,
    message: caseOnlyRename ? "Applying the approved case-only rename safely." : "Moving the approved versioned path.",
  });
  if (caseOnlyRename && intermediatePath) {
    const moveOptions = runnerOptions(execution, { cwd: info.scopePath, timeoutMs: 180_000, outputEncoding: "native" });
    const rollbackOptions: RunSvnOptions = { cwd: info.scopePath, timeoutMs: 180_000, outputEncoding: "native" };
    const output: string[] = [];
    try {
      const intermediateResult = await ctx.runner.run(
        ["move", "--non-interactive", "--", toSvnPathArgument(sourcePath), toSvnPathArgument(intermediatePath)],
        moveOptions,
      );
      if (intermediateResult.stdout.trim()) output.push(intermediateResult.stdout.trim());
      const finalResult = await ctx.runner.run(
        ["move", "--non-interactive", "--", toSvnPathArgument(intermediatePath), toSvnPathArgument(destinationPath)],
        moveOptions,
      );
      if (finalResult.stdout.trim()) output.push(finalResult.stdout.trim());
      const finalNames = await readdir(path.dirname(destinationPath));
      if (!finalNames.includes(path.basename(destinationPath))) {
        throw new Error("SVN completed the rename but the requested filename casing was not present on disk.");
      }
    } catch (renameError) {
      try {
        const parentPath = path.dirname(sourcePath);
        const names = await readdir(parentPath);
        const sourceName = path.basename(sourcePath);
        const destinationName = path.basename(destinationPath);
        const intermediateName = path.basename(intermediatePath);
        if (names.includes(destinationName)) {
          await ctx.runner.run(
            ["move", "--non-interactive", "--", toSvnPathArgument(destinationPath), toSvnPathArgument(intermediatePath)],
            rollbackOptions,
          );
        }
        const afterDestinationRollback = await readdir(parentPath);
        if (afterDestinationRollback.includes(intermediateName)) {
          await ctx.runner.run(
            ["move", "--non-interactive", "--", toSvnPathArgument(intermediatePath), toSvnPathArgument(sourcePath)],
            rollbackOptions,
          );
        }
        const restoredNames = await readdir(parentPath);
        if (!restoredNames.includes(sourceName) || restoredNames.includes(intermediateName)) {
          throw new Error("the original filename was not restored exactly");
        }
        const restoredSourceFingerprint = await localStructureFingerprint(ctx, info, [sourcePath]);
        const restoredDestinationState = await caseOnlyRenameDestinationState(ctx,
          info,
          sourcePath,
          destinationPath,
        );
        const restoredIntermediateState = await moveDestinationState(ctx, info, intermediatePath);
        const restoredHash = movePreconditionHash({
          info,
          sourceFingerprint: restoredSourceFingerprint,
          destinationState: restoredDestinationState,
          intermediateState: restoredIntermediateState,
        });
        if (restoredHash !== preview.preconditionHash) {
          throw new Error("the restored working-copy state no longer matches the approved preview");
        }
      } catch (rollbackError) {
        const originalMessage = renameError instanceof Error ? renameError.message : String(renameError);
        const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`Case-only rename failed and automatic rollback could not be verified. ${originalMessage} Rollback: ${rollbackMessage}`);
      }
      const originalMessage = renameError instanceof Error ? renameError.message : String(renameError);
      throw new Error(`Case-only rename failed; the original name was restored and revalidated. ${originalMessage}`);
    }
    return {
      kind: request.kind,
      paths: [source, destination],
      output: output.join(os.EOL),
    };
  }
  const result = await ctx.runner.run(
    ["move", "--non-interactive", "--", toSvnPathArgument(sourcePath), toSvnPathArgument(destinationPath)],
    runnerOptions(execution, { cwd: info.scopePath, timeoutMs: 180_000, outputEncoding: "native" }),
  );
  return {
    kind: request.kind,
    paths: [source, destination],
    output: result.stdout.trim(),
  };
}

async function moveDestinationState(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  destinationPath: string,
  execution: SvnExecutionOptions = {},
) {
  try {
    await lstat(destinationPath);
    throw new Error("Move destination already exists.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const parentPath = path.dirname(destinationPath);
  const parentDetails = await lstat(parentPath);
  if (!parentDetails.isDirectory()) throw new Error("Move destination parent must be an existing directory.");
  const parentInfo = await ctx.info(parentPath, execution.signal);
  assertSameWorkingCopy(info, parentInfo, "Move destination parent");
  return {
    destinationPath,
    parentPath,
    parentRepositoryUrl: parentInfo.repositoryUrl,
    parentRevision: parentInfo.revision,
    parentWorkingCopyRoot: parentInfo.workingCopyRoot,
  };
}

async function caseOnlyRenameDestinationState(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  sourcePath: string,
  destinationPath: string,
  execution: SvnExecutionOptions = {},
) {
  if (!isWindowsCaseOnlyPathChange(sourcePath, destinationPath)) {
    throw new Error("Case-only rename paths no longer identify the same Windows filesystem entry.");
  }
  const sourceRealPath = await realpath(sourcePath);
  const parentPath = path.dirname(destinationPath);
  const parentDetails = await lstat(parentPath);
  if (!parentDetails.isDirectory()) throw new Error("Rename destination parent must be an existing directory.");
  const parentInfo = await ctx.info(parentPath, execution.signal);
  assertSameWorkingCopy(info, parentInfo, "Rename destination parent");
  return {
    destinationPath,
    sourceRealPath,
    parentPath,
    parentRepositoryUrl: parentInfo.repositoryUrl,
    parentRevision: parentInfo.revision,
    parentWorkingCopyRoot: parentInfo.workingCopyRoot,
    caseOnlySourcePath: sourcePath,
  };
}
