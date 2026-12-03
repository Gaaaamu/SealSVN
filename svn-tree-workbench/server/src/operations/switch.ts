import { lstat } from "node:fs/promises";
import path from "node:path";
import { switchPreconditionHash } from "../operation-preconditions.js";
import { normalizeWriteRevision } from "../operation-revision.js";
import { resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import { normalizeWriteRepositoryUrl, repositoryUrlIsWithinRoot, repositoryUrlsEqual } from "../repository-url.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parsePropertyValuesXml, parseRepositoryInfoXml } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  assertRemoteRevisionHasNoExternals,
  cleanRelativePaths,
  externalDefinitionCount,
  nativePathsEqual,
  OperationPostflightError,
  quietExecution,
  runnerOptions,
  singleInfoRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";
import { UPDATE_DEPTHS } from "./update.js";
import { assertSameWorkingCopy, localStructureFingerprint } from "./working-copy-state.js";

/**
 * SVN Switch: moves one exact working-copy path to a reviewed URL inside the
 * same repository at a fixed revision.
 */

export async function previewSwitch(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"switch">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const switchPath = request.path === undefined ? "." : cleanRelativePaths([request.path])[0]!;
  if (path.isAbsolute(switchPath)) throw new Error("Switch path must be relative to the active scope.");
  const absolutePath = await resolvePathWithin(switchPath, snapshot.info.scopePath, snapshot.info.workingCopyRoot);
  const owner = await ctx.info(absolutePath, execution.signal);
  assertSameWorkingCopy(snapshot.info, owner, "Switch target");
  const localDetails = await lstat(absolutePath);
  const localKind = localDetails.isDirectory() ? "dir" : localDetails.isFile() ? "file" : "other";
  const repositoryUrl = normalizeWriteRepositoryUrl(request.repositoryUrl, "Switch repository URL");
  if (execution.credentials && !repositoryUrlIsWithinRoot(snapshot.info.repositoryRoot, repositoryUrl)) {
    throw new Error("Session credentials cannot be sent until the Switch URL is proven to be inside the active repository root.");
  }
  const revisionInput = normalizeWriteRevision(request.revision, "Switch");
  const depth = request.depth ?? "working";
  if (!UPDATE_DEPTHS.has(depth)) throw new Error("Switch depth is invalid.");
  const includeExternals = request.includeExternals ?? true;
  if (includeExternals) {
    await assertLocalSwitchCredentialSafety(ctx, absolutePath, snapshot.info.scopePath, execution);
  }
  const remoteResult = await ctx.runner.run(
    ["info", "--xml", "-r", revisionInput, "--non-interactive", "--", toSvnPathArgument(repositoryUrl)],
    singleInfoRunnerOptions(quietExecution(execution), { cwd: snapshot.info.scopePath, timeoutMs: 60_000 }, true),
  );
  const remote = parseRepositoryInfoXml(remoteResult.stdout);
  if (!remote.repositoryUuid || remote.repositoryUuid !== snapshot.info.repositoryUuid || !remote.url) {
    throw new Error("Switch URL must belong to the active working copy repository.");
  }
  if (remote.kind !== localKind) throw new Error("Switch URL node kind must match the local target kind.");
  const resolvedRevision = revisionInput === "HEAD" ? remote.revision : Number(revisionInput);
  if (repositoryUrlsEqual(owner.repositoryUrl, remote.url) && owner.revision === resolvedRevision) {
    throw new Error("Switch target is already using this repository URL and revision.");
  }
  if (includeExternals) {
    await assertRemoteRevisionHasNoExternals(ctx, "switch", remote.url, resolvedRevision, snapshot.info.scopePath, execution);
  }
  const localFingerprint = await localStructureFingerprint(ctx, snapshot.info, [absolutePath], quietExecution(execution));
  const stored: StoredOperationPreview = {
    ...common,
    kind: "switch",
    scopePath: snapshot.info.scopePath,
    destinationPath: absolutePath,
    originalRepositoryUrl: owner.repositoryUrl,
    targetRepositoryRoot: remote.repositoryRoot,
    resolvedRevision,
    repositoryUuid: snapshot.info.repositoryUuid,
    request: {
      kind: "switch",
      path: switchPath,
      repositoryUrl: remote.url,
      revision: String(resolvedRevision),
      depth,
      includeExternals,
    },
    preconditionHash: switchPreconditionHash({
      info: snapshot.info,
      localPath: absolutePath,
      localUrl: owner.repositoryUrl,
      localKind,
      localFingerprint,
      targetUrl: remote.url,
      targetRoot: remote.repositoryRoot,
      targetKind: remote.kind,
      revision: resolvedRevision,
      depth,
      includeExternals,
    }),
    title: "Confirm SVN Switch",
    description: "Switches this exact working-copy path to the reviewed URL and fixed revision.",
    paths: [switchPath],
    details: [
      { label: "From", value: owner.repositoryUrl },
      { label: "To", value: remote.url },
      { label: "Revision", value: `r${resolvedRevision}` },
      { label: "Depth", value: depth },
      { label: "Externals", value: includeExternals ? "Included" : "Ignored" },
    ],
    warnings: ["Incoming conflicts are left unresolved (accept: postpone)."],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeSwitch(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"switch">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (
    !preview.destinationPath ||
    !preview.originalRepositoryUrl ||
    preview.resolvedRevision === undefined ||
    !preview.repositoryUuid ||
    !preview.targetRepositoryRoot
  ) {
    throw new Error("Switch preview is incomplete.");
  }
  const switchPath = request.path ?? ".";
  const absolutePath = await resolvePathWithin(switchPath, info.scopePath, info.workingCopyRoot);
  if (!nativePathsEqual(absolutePath, preview.destinationPath)) throw new Error("Switch path changed after preview.");
  const owner = await ctx.info(absolutePath, execution.signal);
  assertSameWorkingCopy(info, owner, "Switch target");
  if (!repositoryUrlsEqual(owner.repositoryUrl, preview.originalRepositoryUrl)) {
    throw new Error("Switch target URL changed after preview.");
  }
  if (execution.credentials && !repositoryUrlIsWithinRoot(info.repositoryRoot, request.repositoryUrl)) {
    throw new Error("Session credentials cannot be sent until the Switch URL is proven to be inside the active repository root.");
  }
  const localDetails = await lstat(absolutePath);
  const localKind = localDetails.isDirectory() ? "dir" : localDetails.isFile() ? "file" : "other";
  const depth = request.depth ?? "working";
  const includeExternals = request.includeExternals ?? true;
  if (includeExternals) {
    await assertLocalSwitchCredentialSafety(ctx, absolutePath, info.scopePath, execution);
  }
  const remoteResult = await ctx.runner.run(
    [
      "info",
      "--xml",
      "-r",
      String(preview.resolvedRevision),
      "--non-interactive",
      "--",
      `${request.repositoryUrl}@${preview.resolvedRevision}`,
    ],
    singleInfoRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 60_000 }, true),
  );
  const remote = parseRepositoryInfoXml(remoteResult.stdout);
  if (
    remote.repositoryUuid !== preview.repositoryUuid ||
    remote.kind !== localKind ||
    !repositoryUrlsEqual(remote.url, request.repositoryUrl) ||
    !repositoryUrlsEqual(remote.repositoryRoot, preview.targetRepositoryRoot)
  ) {
    throw new Error("Switch repository target changed after preview.");
  }
  if (includeExternals) {
    await assertRemoteRevisionHasNoExternals(ctx, "switch",
      request.repositoryUrl,
      preview.resolvedRevision,
      info.scopePath,
      execution,
    );
  }
  const localFingerprint = await localStructureFingerprint(ctx, info, [absolutePath], quietExecution(execution));
  const currentHash = switchPreconditionHash({
    info,
    localPath: absolutePath,
    localUrl: owner.repositoryUrl,
    localKind,
    localFingerprint,
    targetUrl: remote.url,
    targetRoot: remote.repositoryRoot,
    targetKind: remote.kind,
    revision: preview.resolvedRevision,
    depth,
    includeExternals,
  });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Switch path, repository target, or local content changed after preview; switch was cancelled.");
  }
  const switchArguments = [
    "switch",
    "--revision",
    String(preview.resolvedRevision),
    "--accept",
    "postpone",
  ];
  if (depth !== "working") switchArguments.push("--depth", depth);
  if (!includeExternals) switchArguments.push("--ignore-externals");
  switchArguments.push(
    "--non-interactive",
    "--",
    `${request.repositoryUrl}@${preview.resolvedRevision}`,
    toSvnPathArgument(absolutePath),
  );
  execution.onProgress?.({ phase: "switch", message: `Switching the approved path to r${preview.resolvedRevision}.` });
  const result = await ctx.runner.run(
    switchArguments,
    runnerOptions(execution, { cwd: info.scopePath, timeoutMs: 15 * 60_000, outputEncoding: "native" }, true),
  );
  const completion = {
    kind: "switch" as const,
    paths: [switchPath],
    output: result.stdout.trim(),
  };
  try {
    const switchedInfo = await ctx.info(absolutePath, execution.signal);
    if (
      switchedInfo.repositoryUuid !== preview.repositoryUuid ||
      !repositoryUrlsEqual(switchedInfo.repositoryUrl, request.repositoryUrl) ||
      !nativePathsEqual(switchedInfo.workingCopyRoot, info.workingCopyRoot)
    ) {
      throw new Error("Switched working-copy identity did not match the approved repository target.");
    }
    const refreshedScopeInfo = await ctx.info(info.scopePath, execution.signal);
    assertSameWorkingCopy(info, refreshedScopeInfo, "Refreshed Switch scope");
    return { ...completion, info: refreshedScopeInfo };
  } catch (error) {
    throw new OperationPostflightError(completion, error);
  }
}

async function assertLocalSwitchCredentialSafety(
  ctx: OperationContext,
  absolutePath: string,
  cwd: string,
  execution: SvnExecutionOptions,
): Promise<void> {
  if (!execution.credentials) return;
  const localProperties = await ctx.runner.run(
    [
      "propget",
      "svn:externals",
      "--xml",
      "--depth",
      "infinity",
      "--non-interactive",
      "--",
      toSvnPathArgument(absolutePath),
    ],
    runnerOptions(
      execution.signal ? { signal: execution.signal } : {},
      { cwd, timeoutMs: 90_000 },
      false,
    ),
  );
  if (externalDefinitionCount(parsePropertyValuesXml(localProperties.stdout, "svn:externals")) > 0) {
    throw new Error(
      "The local Switch path contains SVN externals, so one session credential cannot be forwarded safely. " +
      "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
    );
  }
}
