import { cleanupPreconditionHash } from "../operation-preconditions.js";
import { toSvnPathArgument } from "../path-security.js";
import type { OperationPreview, WorkingCopyInfo } from "../types.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import { runnerOptions, type SvnExecutionOptions } from "./shared.js";

/** SVN Cleanup: plain `svn cleanup` on the active scope, nothing deleted. */

export async function previewCleanup(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"cleanup">,
  scopeReference: string,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const info = await ctx.info(scopeReference, execution.signal);
  ctx.assertWriteAllowed(info);
  const stored: StoredOperationPreview = {
    ...common,
    kind: "cleanup",
    scopePath: info.scopePath,
    request,
    preconditionHash: cleanupPreconditionHash(info),
    title: "Confirm Working Copy Cleanup",
    description: "Runs plain svn cleanup on the active scope without deleting unversioned or ignored files.",
    paths: [info.scopePath],
    details: [{ label: "Working Copy Root", value: info.workingCopyRoot }],
    warnings: ["Do not continue if another SVN client is currently writing to this working copy."],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeCleanup(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  const currentHash = cleanupPreconditionHash(info);
  if (currentHash !== preview.preconditionHash) throw new Error("Working-copy identity changed after preview; cleanup was cancelled.");
  execution.onProgress?.({ phase: "cleanup", message: "Cleaning the approved working-copy scope." });
  const result = await ctx.runner.run(
    ["cleanup", "--non-interactive", "--", toSvnPathArgument(info.scopePath)],
    runnerOptions(execution, { cwd: info.scopePath, timeoutMs: 180_000, outputEncoding: "native" }),
  );
  return { kind: "cleanup" as const, paths: [info.scopePath], output: result.stdout.trim() };
}
