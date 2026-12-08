import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import {
  DEFAULT_CONFLICT_TEXT_LIMIT_BYTES,
  loadConflictDocumentFromInfoXml,
  parseConflictMarkerHunks,
  type ConflictDocumentSnapshot,
} from "../conflicts.js";
import { WorkbenchHttpError } from "../http-errors.js";
import { resolvePathWithin, toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import { runLocalStatusScan, runTargetedStatusScan } from "../local-status-scan.js";
import { repositoryUrlsEqual } from "../repository-url.js";
import { MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "../status-limits.js";
import type { RunSvnOptions } from "../svn-runner.js";
import { compareCaseInsensitiveText } from "../text-sort.js";
import type {
  ConflictDocument,
  ConflictOwner,
  ConflictScanIssue,
  ConflictTarget,
  WorkingCopyInfo,
} from "../types.js";
import { parseConflictStatusXml, parseExternalPathsXml } from "../xml.js";
import type {
  ConflictOwnerRecord,
  InternalConflictInventory,
  InternalConflictTarget,
  OperationContext,
} from "./context.js";
import {
  canonicalPolicyPath,
  hashFile,
  nativePathKey,
  nativePathsEqual,
  quietExecution,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * The conflict inventory shared by the read API, conflict resolution, and the
 * conflict editor: every verified owner is scanned separately, and each target
 * is bound to a state token that covers metadata, content, and properties.
 */

export const MAX_CONFLICT_OWNER_SCANS = 512;
export const MAX_CONFLICT_TARGETS = 10_000;

function conflictScanIssue(
  ownerKind: ConflictOwner["kind"],
  ownerPath: string,
  stage: ConflictScanIssue["stage"],
  error: unknown,
): ConflictScanIssue {
  const message = (error instanceof Error ? error.message : String(error || "Unknown conflict scan failure."))
    .trim()
    .slice(0, 1_200);
  return {
    ownerKind,
    ownerPath,
    stage,
    message: message || "Unknown conflict scan failure.",
  };
}

/**
 * Enumerates conflicts one verified working-copy owner at a time. SVN is
 * always invoked with `--ignore-externals`; checked-out external scopes are
 * discovered from the returned placeholders and then inspected separately.
 *
 * This method deliberately does not forward a session credential. All
 * commands are local working-copy reads, and one primary repository lease
 * must never be reused for an external with a different authority.
 */
export async function scanConflictInventory(
  ctx: OperationContext,
  scopeReference: string,
  execution: SvnExecutionOptions = {},
  expectedIdentity?: RepositorySessionIdentity,
): Promise<InternalConflictInventory> {
  const primaryInfo = await ctx.info(scopeReference, execution.signal);
  ctx.assertRepositorySessionIdentity(primaryInfo, expectedIdentity);
  const primaryOwner: ConflictOwnerRecord = {
    owner: {
      kind: "working-copy",
      path: ".",
      scopePath: primaryInfo.scopePath,
      workingCopyRoot: primaryInfo.workingCopyRoot,
    },
    info: primaryInfo,
  };
  const queue: ConflictOwnerRecord[] = [primaryOwner];
  const queuedKeys = new Set<string>([nativePathKey(canonicalPolicyPath(primaryInfo.scopePath))]);
  const visited = new Set<string>();
  const issues: ConflictScanIssue[] = [];
  const targets: InternalConflictTarget[] = [];
  const targetKeys = new Set<string>();

  while (queue.length) {
    if (visited.size >= MAX_CONFLICT_OWNER_SCANS) {
      issues.push(conflictScanIssue(
        "working-copy",
        ".",
        "limit",
        new Error(`Conflict inventory exceeded the ${MAX_CONFLICT_OWNER_SCANS}-owner safety limit.`),
      ));
      break;
    }
    const record = queue.shift()!;
    const recordKey = nativePathKey(canonicalPolicyPath(record.info.scopePath));
    if (visited.has(recordKey)) continue;
    visited.add(recordKey);

    let statusXml: string;
    try {
      const statusResult = await runLocalStatusScan(ctx.runner, record.info.scopePath, {
        cwd: record.info.workingCopyRoot,
        ...(execution.signal ? { signal: execution.signal } : {}),
      });
      statusXml = statusResult.stdout;
    } catch (error) {
      if (execution.signal?.aborted) throw error;
      issues.push(conflictScanIssue(record.owner.kind, record.owner.path, "status", error));
      continue;
    }

    let parsedTargets: ReturnType<typeof parseConflictStatusXml>;
    let externalPaths: string[];
    try {
      parsedTargets = parseConflictStatusXml(statusXml, record.info);
      externalPaths = parseExternalPathsXml(statusXml, record.info);
    } catch (error) {
      if (execution.signal?.aborted) throw error;
      issues.push(conflictScanIssue(record.owner.kind, record.owner.path, "status", error));
      continue;
    }

    for (const parsedTarget of parsedTargets) {
      if (targets.length >= MAX_CONFLICT_TARGETS) {
        issues.push(conflictScanIssue(
          record.owner.kind,
          record.owner.path,
          "limit",
          new Error(`Conflict inventory exceeded the ${MAX_CONFLICT_TARGETS}-target safety limit.`),
        ));
        break;
      }
      try {
        const primaryValidated = await resolvePathWithin(
          parsedTarget.absolutePath,
          primaryInfo.scopePath,
          primaryInfo.workingCopyRoot,
        );
        const ownerValidated = await resolvePathWithin(
          primaryValidated,
          record.info.scopePath,
          record.info.workingCopyRoot,
        );
        const targetKey = nativePathKey(canonicalPolicyPath(ownerValidated));
        if (targetKeys.has(targetKey)) continue;
        targetKeys.add(targetKey);
        const target: ConflictTarget = {
          path: toRelativeDisplayPath(primaryInfo.scopePath, ownerValidated),
          itemStatus: parsedTarget.itemStatus,
          propertyStatus: parsedTarget.propertyStatus,
          treeConflicted: parsedTarget.treeConflicted,
          owner: { ...record.owner },
        };
        targets.push({
          target,
          absolutePath: ownerValidated,
          ownerInfo: { ...record.info },
        });
      } catch (error) {
        if (execution.signal?.aborted) throw error;
        issues.push(conflictScanIssue(record.owner.kind, record.owner.path, "path-validation", error));
      }
    }

    for (const externalPath of externalPaths) {
      const externalDisplayPath = toRelativeDisplayPath(primaryInfo.scopePath, externalPath);
      try {
        const validatedExternalPath = await resolvePathWithin(
          externalPath,
          primaryInfo.scopePath,
          primaryInfo.workingCopyRoot,
        );
        const externalInfo = await ctx.info(validatedExternalPath, execution.signal);
        await resolvePathWithin(validatedExternalPath, externalInfo.scopePath, externalInfo.workingCopyRoot);
        const externalKey = nativePathKey(canonicalPolicyPath(externalInfo.scopePath));
        if (visited.has(externalKey) || queuedKeys.has(externalKey)) continue;
        queuedKeys.add(externalKey);
        queue.push({
          owner: {
            kind: "external",
            path: toRelativeDisplayPath(primaryInfo.scopePath, externalInfo.scopePath),
            scopePath: externalInfo.scopePath,
            workingCopyRoot: externalInfo.workingCopyRoot,
          },
          info: externalInfo,
        });
      } catch (error) {
        if (execution.signal?.aborted) throw error;
        issues.push(conflictScanIssue("external", externalDisplayPath, "identity", error));
      }
    }
  }

  targets.sort((left, right) => compareCaseInsensitiveText(left.target.path, right.target.path));
  issues.sort((left, right) =>
    compareCaseInsensitiveText(`${left.ownerPath}\0${left.stage}`, `${right.ownerPath}\0${right.stage}`));
  return {
    primaryInfo,
    inventory: {
      generatedAt: new Date().toISOString(),
      state: issues.length ? "partial" : "complete",
      conflicts: targets.map(({ target }) => ({
        ...target,
        owner: { ...target.owner },
      })),
      issues,
    },
    targets,
  };
}

/**
 * The conflict inventory of exact paths only, for a caller that inspects or
 * resolves those paths: it reads their status instead of scanning every file
 * of every owner, which on a large working copy is what made checking or
 * resolving one conflict take as long as opening the whole copy.
 *
 * Only paths of the primary working copy are read this way. When any path
 * lies in an external or a nested checkout, or SVN cannot answer the narrow
 * read, the full inventory answers instead, because only that scan
 * establishes which verified owner a path belongs to.
 *
 * `targets` holds the requested paths SVN reports as conflicted, and nothing
 * else; a requested path missing from it is definitely not conflicted.
 */
export async function locateConflictTargets(
  ctx: OperationContext,
  scopeReference: string,
  references: readonly string[],
  execution: SvnExecutionOptions = {},
  expectedIdentity?: RepositorySessionIdentity,
): Promise<InternalConflictInventory> {
  const primaryInfo = await ctx.info(scopeReference, execution.signal);
  ctx.assertRepositorySessionIdentity(primaryInfo, expectedIdentity);
  const located = await locatePrimaryConflictTargets(ctx, primaryInfo, references, execution);
  if (!located) return ctx.scanConflictInventory(scopeReference, execution, expectedIdentity);
  return {
    primaryInfo,
    inventory: {
      generatedAt: new Date().toISOString(),
      state: "complete",
      conflicts: located.map(({ target }) => ({ ...target, owner: { ...target.owner } })),
      issues: [],
    },
    targets: located,
  };
}

async function locatePrimaryConflictTargets(
  ctx: OperationContext,
  primaryInfo: WorkingCopyInfo,
  references: readonly string[],
  execution: SvnExecutionOptions,
): Promise<InternalConflictTarget[] | undefined> {
  let absolutePaths: string[];
  try {
    absolutePaths = await Promise.all(references.map((reference) =>
      resolvePathWithin(reference, primaryInfo.scopePath, primaryInfo.workingCopyRoot)));
  } catch (error) {
    if (execution.signal?.aborted) throw error;
    return undefined;
  }
  const outputs = await runTargetedStatusScan(ctx.runner, primaryInfo, absolutePaths, {
    depth: "empty",
    ...(execution.signal ? { signal: execution.signal } : {}),
  });
  if (!outputs) return undefined;
  const entries = outputs.flatMap((output) => parseConflictStatusXml(output, primaryInfo));
  const owner: ConflictOwner = {
    kind: "working-copy",
    path: ".",
    scopePath: primaryInfo.scopePath,
    workingCopyRoot: primaryInfo.workingCopyRoot,
  };
  const targets: InternalConflictTarget[] = [];
  const targetKeys = new Set<string>();
  for (const absolutePath of absolutePaths) {
    const key = nativePathKey(absolutePath);
    if (targetKeys.has(key)) continue;
    const entry = entries.find((candidate) => nativePathsEqual(candidate.absolutePath, absolutePath));
    if (!entry) continue;
    targetKeys.add(key);
    targets.push({
      target: {
        path: toRelativeDisplayPath(primaryInfo.scopePath, absolutePath),
        itemStatus: entry.itemStatus,
        propertyStatus: entry.propertyStatus,
        treeConflicted: entry.treeConflicted,
        owner: { ...owner },
      },
      absolutePath,
      ownerInfo: { ...primaryInfo },
    });
  }
  targets.sort((left, right) => compareCaseInsensitiveText(left.target.path, right.target.path));
  return targets;
}

export async function conflictSnapshot(
  ctx: OperationContext,
  scopeReference: string,
  fileReference: string,
  execution: SvnExecutionOptions = {},
  expectedIdentity?: RepositorySessionIdentity,
): Promise<{
  primaryInfo: WorkingCopyInfo;
  ownerInfo: WorkingCopyInfo;
  absolutePath: string;
  snapshot: ConflictDocumentSnapshot;
  document: ConflictDocument;
}> {
  const scan = await ctx.locateConflictTargets(
    scopeReference,
    [fileReference],
    quietExecution(execution),
    expectedIdentity,
  );
  const absolutePath = await resolvePathWithin(
    fileReference,
    scan.primaryInfo.scopePath,
    scan.primaryInfo.workingCopyRoot,
  );
  const target = scan.targets.find((candidate) => nativePathsEqual(candidate.absolutePath, absolutePath));
  if (!target) {
    if (scan.inventory.state === "partial") {
      throw new Error("Conflict inventory is incomplete; retry the scan before opening this path.");
    }
    // Resolved since the list was read, often outside SealSVN (`svn resolve`,
    // another client): a state the editor explains rather than an error.
    throw new WorkbenchHttpError("CONFLICT_RESOLVED", "SVN no longer reports conflict metadata for the requested path.");
  }
  const ownerInfo = await ctx.info(target.ownerInfo.scopePath, execution.signal);
  if (
    !nativePathsEqual(ownerInfo.scopePath, target.ownerInfo.scopePath) ||
    !nativePathsEqual(ownerInfo.workingCopyRoot, target.ownerInfo.workingCopyRoot) ||
    ownerInfo.repositoryUuid !== target.ownerInfo.repositoryUuid ||
    !repositoryUrlsEqual(ownerInfo.repositoryRoot, target.ownerInfo.repositoryRoot) ||
    !repositoryUrlsEqual(ownerInfo.repositoryUrl, target.ownerInfo.repositoryUrl)
  ) {
    throw new Error("The conflicted path changed working-copy ownership during inspection.");
  }
  await resolvePathWithin(absolutePath, ownerInfo.scopePath, ownerInfo.workingCopyRoot);
  const result = await ctx.runner.run(
    ["info", "--xml", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
    {
      cwd: ownerInfo.workingCopyRoot,
      timeoutMs: 30_000,
      maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
      ...(execution.signal ? { signal: execution.signal } : {}),
    },
  );
  const snapshot = await loadConflictDocumentFromInfoXml(
    result.stdout,
    absolutePath,
    ownerInfo.workingCopyRoot,
    { maxTextBytes: DEFAULT_CONFLICT_TEXT_LIMIT_BYTES },
  );
  return {
    primaryInfo: scan.primaryInfo,
    ownerInfo,
    absolutePath,
    snapshot,
    document: publicConflictDocument(snapshot, scan.primaryInfo.scopePath),
  };
}

export async function ownerStillReportsConflict(
  ctx: OperationContext,
  ownerInfo: WorkingCopyInfo,
  absolutePath: string,
  execution: SvnExecutionOptions = {},
): Promise<boolean> {
  await resolvePathWithin(absolutePath, ownerInfo.scopePath, ownerInfo.workingCopyRoot);
  const result = await ctx.runner.run(
    [
      "status",
      "--xml",
      "--verbose",
      "--ignore-externals",
      "--depth",
      "empty",
      "--non-interactive",
      "--",
      toSvnPathArgument(absolutePath),
    ],
    {
      cwd: ownerInfo.workingCopyRoot,
      timeoutMs: 60_000,
      maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
      ...(execution.signal ? { signal: execution.signal } : {}),
    },
  );
  // `--depth empty` with one exact target cannot report a descendant. Avoid
  // inferring path ownership from SVN's platform-dependent XML path form;
  // the exact target was canonically validated above.
  return parseConflictStatusXml(result.stdout, ownerInfo).length > 0;
}

export async function conflictTargetStateToken(
  ctx: OperationContext,
  target: InternalConflictTarget,
  execution: SvnExecutionOptions = {},
): Promise<string> {
  await resolvePathWithin(
    target.absolutePath,
    target.ownerInfo.scopePath,
    target.ownerInfo.workingCopyRoot,
  );
  const commandOptions: RunSvnOptions = {
    cwd: target.ownerInfo.workingCopyRoot,
    timeoutMs: 30_000,
    ...(execution.signal ? { signal: execution.signal } : {}),
  };
  const [infoResult, propertyResult] = await Promise.all([
    ctx.runner.run(
      [
        "info",
        "--xml",
        "--depth",
        "empty",
        "--non-interactive",
        "--",
        toSvnPathArgument(target.absolutePath),
      ],
      { ...commandOptions, maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES },
    ),
    ctx.runner.run(
      [
        "diff",
        "--properties-only",
        "--depth",
        "empty",
        "--non-interactive",
        "--",
        toSvnPathArgument(target.absolutePath),
      ],
      { ...commandOptions, outputEncoding: "native" },
    ),
  ]);
  const conflictStateToken = (
    await loadConflictDocumentFromInfoXml(
      infoResult.stdout,
      target.absolutePath,
      target.ownerInfo.workingCopyRoot,
      { maxTextBytes: DEFAULT_CONFLICT_TEXT_LIMIT_BYTES },
    )
  ).stateToken;
  const filesystemState = await lstat(target.absolutePath)
    .then(async (details) => ({
      kind: details.isFile() ? "file" : details.isDirectory() ? "directory" : details.isSymbolicLink() ? "symlink" : "other",
      size: details.size,
      // A file's content hash already says whether it changed; its time alone
      // changes when a scanner or sync tool only touches it.
      ...(details.isFile() ? { contentHash: await hashFile(target.absolutePath) } : { mtimeMs: details.mtimeMs }),
      ...(details.isDirectory()
        ? {
            entries: (await readdir(target.absolutePath, { withFileTypes: true }))
              .map((entry) => ({
                name: entry.name,
                kind: entry.isFile() ? "file" : entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "other",
              }))
              .sort((left, right) => left.name.localeCompare(right.name)),
          }
        : {}),
    }))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return { kind: "missing" as const };
      throw error;
    });
  return createHash("sha256")
    .update(JSON.stringify({
      conflictStateToken,
      target: target.target,
      filesystemState,
      propertyDiff: propertyResult.stdout,
    }))
    .digest("hex");
}

function publicConflictDocument(snapshot: ConflictDocumentSnapshot, scopePath: string): ConflictDocument {
  const requiredRoles = ["working", "base", "mine", "incoming"] as const;
  const requiredArtifacts = requiredRoles.map((role) => snapshot.artifacts.find((artifact) => artifact.role === role));
  const hasTextAspect = snapshot.metadata.aspects.includes("text");
  const unsupportedEolArtifact = requiredArtifacts.find((artifact) => artifact?.state === "text" && artifact.eol === "mixed");
  const editable = hasTextAspect && !unsupportedEolArtifact && requiredArtifacts.every((artifact) => artifact?.state === "text");
  let unavailableReason: string | undefined;
  if (!hasTextAspect) {
    unavailableReason = "This conflict does not have an editable text aspect.";
  } else if (unsupportedEolArtifact) {
    unavailableReason = unsupportedEolArtifact.reason
      ?? "Mixed or CR-only line endings cannot be edited safely in the built-in browser editor; use an external merge editor.";
  } else if (!editable) {
    const missingRoleIndex = requiredArtifacts.findIndex((artifact) => !artifact);
    if (missingRoleIndex >= 0) {
      unavailableReason = `SVN did not provide the ${requiredRoles[missingRoleIndex]} conflict artifact.`;
    } else {
      unavailableReason = requiredArtifacts.find((artifact) => artifact?.state !== "text")?.reason
        ?? "One or more conflict artifacts cannot be edited safely.";
    }
  }
  const workingText = snapshot.artifacts.find((artifact) => artifact.role === "working" && artifact.state === "text")?.text;
  let markerHunks: ConflictDocument["markerHunks"] = [];
  if (workingText !== undefined) {
    try {
      markerHunks = parseConflictMarkerHunks(workingText);
    } catch {
      // The raw working text remains editable even when markers are malformed;
      // the UI must not invent hunk boundaries in that state.
    }
  }
  const propertyRejectArtifacts = snapshot.artifacts.filter((artifact) => artifact.role === "property-reject");
  return {
    path: toRelativeDisplayPath(scopePath, snapshot.metadata.victimPath),
    token: snapshot.stateToken,
    aspects: [...snapshot.metadata.aspects],
    classification: snapshot.metadata.classification,
    editable,
    ...(unavailableReason ? { unavailableReason } : {}),
    artifacts: snapshot.artifacts.map((artifact) => ({
      role: artifact.role,
      relativePath: artifact.relativePath,
      state: artifact.state,
      byteLength: artifact.byteLength,
      ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
      ...(artifact.encoding ? { encoding: artifact.encoding } : {}),
      ...(artifact.eol ? { eol: artifact.eol } : {}),
      ...(artifact.text !== undefined ? { text: artifact.text } : {}),
      ...(artifact.reason ? { reason: artifact.reason } : {}),
    })),
    markerHunks,
    propertyConflicts: snapshot.metadata.propertyConflicts.map((conflict, index) => ({
      operation: conflict.operation,
      versions: conflict.versions.map((version) => ({ ...version })),
      ...(propertyRejectArtifacts[index]?.relativePath
        ? { rejectArtifact: propertyRejectArtifacts[index].relativePath }
        : {}),
    })),
    treeConflicts: snapshot.metadata.treeConflicts.map((conflict) => ({
      operation: conflict.operation,
      action: conflict.action,
      reason: conflict.reason,
      kind: conflict.kind,
      victim: conflict.victim,
      versions: conflict.versions.map((version) => ({ ...version })),
    })),
  };
}
