import os from "node:os";
import path from "node:path";
import { lstat, stat } from "node:fs/promises";
import { updatePreconditionHash } from "../operation-preconditions.js";
import { normalizeWriteRevision } from "../operation-revision.js";
import { isNativePathInside, resolvePathWithin, toSvnPathArgument } from "../path-security.js";
import { repositoryUrlsEqual } from "../repository-url.js";
import { MAX_REPOSITORY_EXTERNAL_OWNERS, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "../status-limits.js";
import { SvnCommandError, type RunSvnOptions } from "../svn-runner.js";
import { compareText } from "../text-sort.js";
import type { OperationPreview, WorkingCopyInfo } from "../types.js";
import { parseExternalPathsXml, parsePropertyValuesXml, parseRepositoryInfoXml } from "../xml.js";
import { CHECKOUT_DEPTHS } from "./checkout.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
  StoredUpdateTarget,
} from "./context.js";
import {
  assertRemoteRevisionHasNoExternals,
  assertSessionCredentialTarget,
  chunkCommandPaths,
  cleanRelativePaths,
  externalDefinitionCount,
  nativePathKey,
  nativePathsEqual,
  OperationPostflightError,
  quietExecution,
  runnerOptions,
  sameCredentialRepository,
  singleInfoRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";
import { resolveOperationPaths } from "./working-copy-state.js";

/**
 * SVN Update: resolves one fixed revision per owning working copy (including
 * checked-out externals) at preview time and replays exactly that plan.
 */

export const UPDATE_DEPTHS = new Set(["working", ...CHECKOUT_DEPTHS]);

export async function previewUpdate(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"update">,
  scopeReference: string,
  verifiedScopeInfo: WorkingCopyInfo | undefined,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const info = verifiedScopeInfo ?? await ctx.info(scopeReference, execution.signal);
  ctx.assertWriteAllowed(info);
  const paths = request.paths?.length ? cleanRelativePaths(request.paths) : ["."];
  const absolutePaths = await Promise.all(
    paths.map((itemPath) => resolvePathWithin(itemPath, info.scopePath, info.workingCopyRoot)),
  );
  ctx.assertWriteAllowed(info, absolutePaths);
  const owners = await validateUpdateTargets(ctx, info, absolutePaths, quietExecution(execution));
  const revisionInput = normalizeWriteRevision(request.revision, "Update");
  const depth = request.depth ?? "working";
  if (!UPDATE_DEPTHS.has(depth)) throw new Error("Update depth is invalid.");
  const includeExternals = request.includeExternals ?? true;
  const updatePlan = await buildUpdateTargets(ctx,
    info,
    absolutePaths,
    owners,
    revisionInput,
    includeExternals,
    quietExecution(execution),
  );
  const primaryTarget = updatePlan.targets.find((target) => nativePathsEqual(target.workingCopyRoot, info.workingCopyRoot));
  const displayTarget = primaryTarget ?? updatePlan.targets[0];
  if (!displayTarget) throw new Error("Update plan did not contain a versioned target.");
  const stored: StoredOperationPreview = {
    ...common,
    kind: "update",
    scopePath: info.scopePath,
    request: { kind: "update", paths, revision: revisionInput, depth, includeExternals },
    preconditionHash: updatePreconditionHash({
      info,
      paths,
      targets: updatePlan.targets,
      externalRoots: updatePlan.externalRoots,
      depth,
      includeExternals,
    }),
    resolvedRevision: displayTarget.revision,
    repositoryUuid: info.repositoryUuid,
    updateTargets: updatePlan.targets,
    updateExternalRoots: updatePlan.externalRoots,
    title: "Confirm SVN Update",
    description: "Updates the active working-copy scope to this exact repository revision.",
    paths,
    details: [
      { label: "Revision", value: updatePlan.targets.length === 1
        ? `r${displayTarget.revision}`
        : updatePlan.targets.map((target) => `${target.repositoryUrl} · r${target.revision}`).join("; ") },
      { label: "Depth", value: depth },
      { label: "Externals", value: includeExternals ? "Included" : "Ignored" },
    ],
    warnings: ["Incoming conflicts are left unresolved (accept: postpone)."],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeUpdate(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"update">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (preview.resolvedRevision === undefined || !preview.repositoryUuid || !preview.updateTargets?.length) {
    throw new Error("Update preview is incomplete.");
  }
  const resolved = await resolveOperationPaths(ctx, info, preview.paths);
  const depth = request.depth ?? "working";
  const includeExternals = request.includeExternals ?? true;
  const currentExternalOwners: WorkingCopyInfo[] = [];
  if (includeExternals && !(await updatesOnlyFiles(resolved.absolutePaths))) {
    const discovered = await ctx.discoverCheckedOutExternals(info, quietExecution(execution));
    if (execution.credentials && discovered.definitionCount > discovered.owners.length) {
      throw new Error(
        "Some configured SVN externals are not checked out, so their repository identity cannot be verified before using session credentials. " +
        "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
      );
    }
    for (const external of discovered.owners) {
      if (!resolved.absolutePaths.some((selectedPath) => isNativePathInside(selectedPath, external.workingCopyRoot))) continue;
      assertSessionCredentialTarget(info, external, Boolean(execution.credentials));
      currentExternalOwners.push(external);
    }
  }
  const plannedExternalKeys = (preview.updateExternalRoots ?? []).map(nativePathKey).sort();
  const currentExternalKeys = currentExternalOwners.map((owner) => nativePathKey(owner.workingCopyRoot)).sort();
  if (JSON.stringify(currentExternalKeys) !== JSON.stringify(plannedExternalKeys)) {
    throw new Error("The checked-out SVN external set changed after preview; update was cancelled.");
  }

  const planOwners: WorkingCopyInfo[] = [...currentExternalOwners];
  for (const target of preview.updateTargets) {
    const owner = await ctx.info(target.workingCopyRoot, execution.signal);
    if (
      owner.repositoryUuid !== target.repositoryUuid ||
      !repositoryUrlsEqual(owner.repositoryUrl, target.repositoryUrl) ||
      !nativePathsEqual(owner.workingCopyRoot, target.workingCopyRoot)
    ) {
      throw new Error("An update target changed working-copy identity after preview.");
    }
    assertSessionCredentialTarget(info, owner, Boolean(execution.credentials));
    const remoteResult = await ctx.runner.run(
      ["info", "--xml", "-r", String(target.revision), "--non-interactive", "--", `${target.repositoryUrl}@HEAD`],
      singleInfoRunnerOptions(
        quietExecution(execution),
        { cwd: owner.scopePath, timeoutMs: 60_000 },
        sameCredentialRepository(info, owner),
      ),
    );
    const remote = parseRepositoryInfoXml(remoteResult.stdout);
    if (remote.repositoryUuid !== target.repositoryUuid) {
      throw new Error("An update target changed repository identity after preview.");
    }
    if (target.includeExternals) {
      await assertRemoteRevisionHasNoExternals(ctx, "update",
        target.repositoryUrl,
        target.revision,
        owner.scopePath,
        execution,
      );
    }
    if (!planOwners.some((candidate) => nativePathsEqual(candidate.workingCopyRoot, owner.workingCopyRoot))) {
      planOwners.push(owner);
    }
  }
  const currentOwners = await validateUpdateTargets(ctx, info, resolved.absolutePaths, quietExecution(execution));
  for (let index = 0; index < resolved.absolutePaths.length; index += 1) {
    const planned = preview.updateTargets.find((target) => target.absolutePaths.some((itemPath) => nativePathsEqual(itemPath, resolved.absolutePaths[index]!)));
    if (!planned || !nativePathsEqual(planned.workingCopyRoot, currentOwners[index]!.workingCopyRoot)) {
      throw new Error("An update path changed working-copy ownership after preview.");
    }
  }
  const currentHash = updatePreconditionHash({
    info,
    paths: resolved.paths,
    targets: preview.updateTargets,
    externalRoots: preview.updateExternalRoots ?? [],
    depth,
    includeExternals,
  });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Working-copy or repository state changed after preview; update was cancelled.");
  }
  const outputParts: string[] = [];
  for (const target of preview.updateTargets) {
    const targetOwner = planOwners.find((owner) => nativePathsEqual(owner.workingCopyRoot, target.workingCopyRoot));
    if (!targetOwner) throw new Error("An update target owner was not revalidated.");
    // --force takes over an unversioned local item where Update adds one, as
    // TortoiseSVN does: identical files simply become versioned, different
    // ones show as local modifications, and nothing local is overwritten.
    const updateOptions = ["--revision", String(target.revision), "--force", "--accept", "postpone"];
    if (depth !== "working") updateOptions.push("--depth", depth);
    if (!target.includeExternals) updateOptions.push("--ignore-externals");
    for (const chunk of chunkCommandPaths(target.absolutePaths)) {
      execution.onProgress?.({ phase: "update", message: `Updating ${target.repositoryUrl} to r${target.revision}.` });
      const result = await ctx.runner.run(
        ["update", ...updateOptions, "--non-interactive", "--", ...chunk.map(toSvnPathArgument)],
        // SVN prints paths relative to its cwd. Running from the scope keeps
        // them on the same base as the conflict list (relative to the scope),
        // so a conflicted row is matched instead of shown twice or "Resolved".
        runnerOptions(execution, {
          cwd: info.scopePath,
          timeoutMs: 15 * 60_000,
          outputEncoding: "native",
        }, sameCredentialRepository(info, targetOwner)),
      );
      if (result.stdout.trim()) outputParts.push(result.stdout.trim());
    }
  }
  const completion = {
    kind: "update" as const,
    paths: resolved.paths,
    output: outputParts.join(os.EOL),
  };
  try {
    const updatedInfo = await ctx.info(info.scopePath, execution.signal);
    if (updatedInfo.repositoryUuid !== preview.repositoryUuid) {
      throw new Error("Updated working copy identity did not match the previewed repository.");
    }
    return { ...completion, info: updatedInfo };
  } catch (error) {
    throw new OperationPostflightError(completion, error);
  }
}

async function validateUpdateTargets(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  absolutePaths: readonly string[],
  execution: SvnExecutionOptions = {},
): Promise<WorkingCopyInfo[]> {
  const owners: WorkingCopyInfo[] = [];
  for (const absolutePath of absolutePaths) {
    const targetDetails = await stat(absolutePath).catch(() => undefined);
    let candidate = targetDetails?.isDirectory() ? absolutePath : path.dirname(absolutePath);
    let owner: WorkingCopyInfo | undefined;
    while (isNativePathInside(info.scopePath, candidate)) {
      try {
        owner = await ctx.info(candidate, execution.signal);
        break;
      } catch (error) {
        if (!(error instanceof SvnCommandError) || nativePathsEqual(candidate, info.scopePath)) throw error;
        candidate = path.dirname(candidate);
      }
    }
    if (!owner) throw new Error(`Update target is not anchored by a versioned parent: ${absolutePath}`);
    if (!isNativePathInside(info.workingCopyRoot, owner.workingCopyRoot)) {
      throw new Error(`Update target belongs to a working copy outside the active scope: ${absolutePath}`);
    }
    owners.push(owner);
  }
  return owners;
}

/**
 * `svn:externals` is set on directories, so an update of files only can neither
 * fetch nor change an external. External discovery scans the whole scope, so
 * it is skipped for such an update rather than making one file wait for it.
 * A path that is not a file on disk (a directory, or missing) keeps it.
 */
async function updatesOnlyFiles(absolutePaths: readonly string[]): Promise<boolean> {
  const details = await Promise.all(absolutePaths.map((absolutePath) => lstat(absolutePath).catch(() => undefined)));
  return details.every((detail) => detail?.isFile() === true);
}

export async function discoverCheckedOutExternals(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
): Promise<{ owners: WorkingCopyInfo[]; definitionCount: number }> {
  const owners: WorkingCopyInfo[] = [];
  const queuedScopes: WorkingCopyInfo[] = [info];
  const visited = new Set<string>();
  let definitionCount = 0;

  while (queuedScopes.length) {
    const scope = queuedScopes.shift()!;
    const key = process.platform === "win32"
      ? scope.workingCopyRoot.toLocaleLowerCase("en-US")
      : scope.workingCopyRoot;
    if (visited.has(key)) continue;
    visited.add(key);

    const commandOptions: RunSvnOptions = {
      cwd: scope.scopePath,
      timeoutMs: 90_000,
      ...(execution.signal ? { signal: execution.signal } : {}),
    };
    const [statusResult, propertyResult] = await Promise.all([
      ctx.runner.run(
        ["status", "--xml", "--ignore-externals", "--non-interactive", "--", toSvnPathArgument(scope.scopePath)],
        { ...commandOptions, maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES },
      ),
      ctx.runner.run(
        ["propget", "svn:externals", "--xml", "--depth", "infinity", "--non-interactive", "--", toSvnPathArgument(scope.scopePath)],
        commandOptions,
      ),
    ]);
    definitionCount += externalDefinitionCount(parsePropertyValuesXml(propertyResult.stdout, "svn:externals"));

    for (const externalPath of parseExternalPathsXml(
      statusResult.stdout,
      scope,
      MAX_REPOSITORY_EXTERNAL_OWNERS,
    )) {
      if (!isNativePathInside(info.workingCopyRoot, externalPath)) {
        throw new Error("SVN status reported an external outside the active working-copy root.");
      }
      const externalPathKey = process.platform === "win32"
        ? path.resolve(externalPath).toLocaleLowerCase("en-US")
        : path.resolve(externalPath);
      const candidateAlreadyKnown = visited.has(externalPathKey)
        || queuedScopes.some((candidate) =>
          nativePathsEqual(candidate.scopePath, externalPath)
          || nativePathsEqual(candidate.workingCopyRoot, externalPath));
      if (candidateAlreadyKnown) continue;
      if (owners.length >= MAX_REPOSITORY_EXTERNAL_OWNERS) {
        throw new Error(
          `SVN external discovery exceeded the safety limit (${MAX_REPOSITORY_EXTERNAL_OWNERS} external owners).`,
        );
      }
      const externalInfo = await ctx.info(externalPath, execution.signal);
      const externalKey = process.platform === "win32"
        ? externalInfo.workingCopyRoot.toLocaleLowerCase("en-US")
        : externalInfo.workingCopyRoot;
      if (visited.has(externalKey) || queuedScopes.some((candidate) => nativePathsEqual(candidate.workingCopyRoot, externalInfo.workingCopyRoot))) {
        continue;
      }
      owners.push(externalInfo);
      queuedScopes.push(externalInfo);
    }
  }

  return { owners, definitionCount };
}

async function buildUpdateTargets(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  absolutePaths: readonly string[],
  owners: readonly WorkingCopyInfo[],
  revisionInput: string,
  includeExternals: boolean,
  execution: SvnExecutionOptions,
): Promise<{ targets: StoredUpdateTarget[]; externalRoots: string[] }> {
  const entries = absolutePaths.map((absolutePath, index) => ({ absolutePath, owner: owners[index]! }));
  const externalRoots: string[] = [];
  if (includeExternals && !(await updatesOnlyFiles(absolutePaths))) {
    const discovered = await ctx.discoverCheckedOutExternals(info, quietExecution(execution));
    if (execution.credentials && discovered.definitionCount > discovered.owners.length) {
      throw new Error(
        "Some configured SVN externals are not checked out, so their repository identity cannot be verified before using session credentials. " +
        "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
      );
    }
    for (const external of discovered.owners) {
      if (!absolutePaths.some((selectedPath) => isNativePathInside(selectedPath, external.workingCopyRoot))) continue;
      assertSessionCredentialTarget(info, external, Boolean(execution.credentials));
      externalRoots.push(external.workingCopyRoot);
    }
  }

  const grouped = new Map<string, { owner: WorkingCopyInfo; paths: Set<string> }>();
  for (const entry of entries) {
    const rootInfo = nativePathsEqual(entry.owner.scopePath, entry.owner.workingCopyRoot)
      ? entry.owner
      : await ctx.info(entry.owner.workingCopyRoot, execution.signal);
    const key = process.platform === "win32"
      ? rootInfo.workingCopyRoot.toLocaleLowerCase("en-US")
      : rootInfo.workingCopyRoot;
    let group = grouped.get(key);
    if (!group) {
      group = { owner: rootInfo, paths: new Set() };
      grouped.set(key, group);
    }
    group.paths.add(entry.absolutePath);
  }

  const targets: StoredUpdateTarget[] = [];
  for (const group of grouped.values()) {
    assertSessionCredentialTarget(info, group.owner, Boolean(execution.credentials));
    const remoteResult = await ctx.runner.run(
      ["info", "--xml", "-r", revisionInput, "--non-interactive", "--", `${group.owner.repositoryUrl}@HEAD`],
      singleInfoRunnerOptions(
        quietExecution(execution),
        { cwd: group.owner.scopePath, timeoutMs: 60_000 },
        sameCredentialRepository(info, group.owner),
      ),
    );
    const remote = parseRepositoryInfoXml(remoteResult.stdout);
    if (!remote.repositoryUuid || remote.repositoryUuid !== group.owner.repositoryUuid || !remote.url) {
      throw new Error(`Update target did not resolve to its working-copy repository: ${group.owner.scopePath}`);
    }
    const resolvedRevision = revisionInput === "HEAD" ? remote.revision : Number(revisionInput);
    if (includeExternals) {
      await assertRemoteRevisionHasNoExternals(ctx, "update",
        group.owner.repositoryUrl,
        resolvedRevision,
        group.owner.scopePath,
        execution,
      );
    }
    targets.push({
      workingCopyRoot: group.owner.workingCopyRoot,
      repositoryUrl: group.owner.repositoryUrl,
      repositoryUuid: group.owner.repositoryUuid,
      revision: resolvedRevision,
      absolutePaths: [...group.paths].sort(compareText),
      includeExternals,
    });
  }
  targets.sort((left, right) => compareText(left.workingCopyRoot, right.workingCopyRoot));
  externalRoots.sort(compareText);
  return { targets, externalRoots };
}
