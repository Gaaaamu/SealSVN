import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import { nativePathsEqual, pathsOverlap, quietExecution, type SvnExecutionOptions } from "./shared.js";
import { localStructureFingerprint, resolveOperationPaths } from "./working-copy-state.js";

/** SVN Delete: schedules exact versioned paths for deletion without --force. */

export async function previewDelete(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"delete">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const resolved = await resolveOperationPaths(ctx, snapshot.info, request.paths);
  if (resolved.absolutePaths.some((target) =>
    nativePathsEqual(target, snapshot.info.scopePath) || nativePathsEqual(target, snapshot.info.workingCopyRoot))) {
    throw new Error("Delete cannot target the active scope or working-copy root.");
  }
  for (let index = 0; index < resolved.absolutePaths.length; index += 1) {
    for (let other = index + 1; other < resolved.absolutePaths.length; other += 1) {
      if (pathsOverlap(resolved.absolutePaths[index]!, resolved.absolutePaths[other]!)) {
        throw new Error("Delete selection cannot contain both a directory and one of its descendants.");
      }
    }
  }
  ctx.assertWriteAllowed(snapshot.info, resolved.absolutePaths);
  const stored: StoredOperationPreview = {
    ...common,
    kind: "delete",
    scopePath: snapshot.info.scopePath,
    request: { kind: "delete", paths: resolved.paths },
    preconditionHash: await localStructureFingerprint(ctx, snapshot.info, resolved.absolutePaths, quietExecution(execution)),
    title: "Confirm SVN Delete",
    description: "Schedules these exact versioned paths for deletion without forcing locally unsafe changes.",
    paths: resolved.paths,
    details: [{ label: "Selection", value: `${resolved.paths.length} exact path(s)` }],
    warnings: ["SVN will remove clean local files and directories while scheduling their repository deletion."],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeDelete(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"delete">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  const resolved = await resolveOperationPaths(ctx, info, request.paths);
  ctx.assertWriteAllowed(info, resolved.absolutePaths);
  const currentHash = await localStructureFingerprint(ctx, info, resolved.absolutePaths, quietExecution(execution));
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Selected path status or content changed after preview; delete was cancelled.");
  }
  execution.onProgress?.({ phase: "delete", message: "Scheduling the approved paths for SVN deletion." });
  const output = await ctx.runPathOperation(
    "delete",
    [],
    info.scopePath,
    resolved.absolutePaths,
    180_000,
    execution,
  );
  return { kind: "delete" as const, paths: resolved.paths, output };
}
