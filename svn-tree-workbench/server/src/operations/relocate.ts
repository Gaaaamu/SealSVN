import { relocatePreconditionHash } from "../operation-preconditions.js";
import { toSvnPathArgument } from "../path-security.js";
import { normalizeWriteRepositoryUrl, repositoryUrlsEqual } from "../repository-url.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parseRepositoryInfoXml } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  nativePathsEqual,
  OperationPostflightError,
  quietExecution,
  runnerOptions,
  singleInfoRunnerOptions,
  targetScopedExecution,
  type SvnExecutionOptions,
} from "./shared.js";
import { localStructureFingerprint } from "./working-copy-state.js";

/**
 * SVN Relocate: rewrites the repository root of the actual working-copy root
 * when both roots prove to be the same repository UUID.
 */

export async function previewRelocate(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"relocate">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const fromRepositoryRoot = normalizeWriteRepositoryUrl(
    request.fromRepositoryRoot,
    "Relocate source repository root",
  );
  const toRepositoryRoot = normalizeWriteRepositoryUrl(
    request.toRepositoryRoot,
    "Relocate destination repository root",
  );
  if (!repositoryUrlsEqual(fromRepositoryRoot, snapshot.info.repositoryRoot)) {
    throw new Error("Relocate source must exactly match the current repository root.");
  }
  if (repositoryUrlsEqual(fromRepositoryRoot, toRepositoryRoot)) {
    throw new Error("Relocate source and destination repository roots must be different.");
  }
  const remoteResult = await ctx.runner.run(
    ["info", "--xml", "-r", "HEAD", "--non-interactive", "--", toSvnPathArgument(toRepositoryRoot)],
    singleInfoRunnerOptions(
      targetScopedExecution(quietExecution(execution), toRepositoryRoot),
      { cwd: snapshot.info.scopePath, timeoutMs: 60_000 },
      true,
    ),
  );
  const remote = parseRepositoryInfoXml(remoteResult.stdout);
  if (remote.repositoryUuid !== snapshot.info.repositoryUuid) {
    throw new Error("Relocate destination must identify the same SVN repository UUID.");
  }
  if (!repositoryUrlsEqual(remote.repositoryRoot, toRepositoryRoot)) {
    throw new Error("Relocate destination must identify the repository root, not a child URL.");
  }
  const localFingerprint = await localStructureFingerprint(ctx,
    snapshot.info,
    [snapshot.info.workingCopyRoot],
    quietExecution(execution),
  );
  const stored: StoredOperationPreview = {
    ...common,
    kind: "relocate",
    scopePath: snapshot.info.scopePath,
    repositoryUuid: snapshot.info.repositoryUuid,
    targetRepositoryRoot: remote.repositoryRoot,
    request: {
      kind: "relocate",
      fromRepositoryRoot: snapshot.info.repositoryRoot,
      toRepositoryRoot: remote.repositoryRoot,
    },
    preconditionHash: relocatePreconditionHash({
      info: snapshot.info,
      targetRoot: remote.repositoryRoot,
      targetUuid: remote.repositoryUuid,
      localFingerprint,
    }),
    title: "Confirm SVN Relocate",
    description: "Rewrites repository-root URLs for the actual working-copy root without moving local files.",
    paths: [snapshot.info.workingCopyRoot],
    details: [
      { label: "From", value: snapshot.info.repositoryRoot },
      { label: "To", value: remote.repositoryRoot },
      { label: "Working Copy Root", value: snapshot.info.workingCopyRoot },
    ],
    warnings: [
      "Relocate is only valid when both URLs identify the same repository UUID.",
      "SVN externals are ignored and keep their existing repository URLs.",
      "If a failed Relocate changes the working-copy root, the old general credential lease is cleared before later requests.",
    ],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeRelocate(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"relocate">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.repositoryUuid || !preview.targetRepositoryRoot) throw new Error("Relocate preview is incomplete.");
  if (!repositoryUrlsEqual(info.repositoryRoot, request.fromRepositoryRoot)) {
    throw new Error("Working-copy repository root changed after preview; relocate was cancelled.");
  }
  const remoteResult = await ctx.runner.run(
    ["info", "--xml", "-r", "HEAD", "--non-interactive", "--", toSvnPathArgument(request.toRepositoryRoot)],
    singleInfoRunnerOptions(
      targetScopedExecution(quietExecution(execution), request.toRepositoryRoot),
      { cwd: info.scopePath, timeoutMs: 60_000 },
      true,
    ),
  );
  const remote = parseRepositoryInfoXml(remoteResult.stdout);
  if (
    remote.repositoryUuid !== preview.repositoryUuid ||
    !repositoryUrlsEqual(remote.repositoryRoot, preview.targetRepositoryRoot) ||
    !repositoryUrlsEqual(remote.repositoryRoot, request.toRepositoryRoot)
  ) {
    throw new Error("Relocate repository target changed after preview.");
  }
  const localFingerprint = await localStructureFingerprint(ctx,
    info,
    [info.workingCopyRoot],
    quietExecution(execution),
  );
  const currentHash = relocatePreconditionHash({
    info,
    targetRoot: remote.repositoryRoot,
    targetUuid: remote.repositoryUuid,
    localFingerprint,
  });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Working-copy identity, status, or content changed after preview; relocate was cancelled.");
  }
  execution.onProgress?.({ phase: "relocate", message: "Relocating the approved working-copy repository root." });
  const relocateTargetExecution = targetScopedExecution(execution, request.toRepositoryRoot);
  const result = await ctx.runner.run(
    [
      "relocate",
      "--ignore-externals",
      "--non-interactive",
      "--",
      request.fromRepositoryRoot,
      request.toRepositoryRoot,
      toSvnPathArgument(info.workingCopyRoot),
    ],
    runnerOptions(
      relocateTargetExecution,
      { cwd: info.workingCopyRoot, timeoutMs: 5 * 60_000, outputEncoding: "native" },
      true,
    ),
  );
  const completion = {
    kind: "relocate" as const,
    paths: [info.workingCopyRoot],
    output: result.stdout.trim(),
  };
  try {
    const relocatedInfo = await ctx.info(
      preview.scopePath,
      execution.signal,
      relocateTargetExecution.credentials,
    );
    if (
      relocatedInfo.repositoryUuid !== preview.repositoryUuid ||
      !repositoryUrlsEqual(relocatedInfo.repositoryRoot, request.toRepositoryRoot) ||
      !nativePathsEqual(relocatedInfo.workingCopyRoot, info.workingCopyRoot) ||
      repositoryUrlsEqual(relocatedInfo.repositoryUrl, info.repositoryUrl)
    ) {
      throw new Error("Relocated working-copy identity did not match the approved repository root.");
    }
    return { ...completion, info: relocatedInfo };
  } catch (error) {
    throw new OperationPostflightError(completion, error);
  }
}
