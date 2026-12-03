import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readFile, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  createOperationPresentation,
  presentationDetails,
} from "../../../shared/operation-presentation.js";
import {
  DEFAULT_CONFLICT_TEXT_LIMIT_BYTES,
  encodeConflictText,
  normalizeConflictResultEol,
} from "../conflicts.js";
import { isNativePathInside, toSvnPathArgument } from "../path-security.js";
import { repositoryUrlsEqual } from "../repository-url.js";
import { SvnCommandError } from "../svn-runner.js";
import type { ConflictEditRequest, OperationPreview } from "../types.js";
import { windowsPowerShellExecutable } from "../windows-powershell.js";
import { conflictSnapshot } from "./conflict-inventory.js";
import type { OperationContext, StoredConflictPreview } from "./context.js";
import {
  fileExists,
  nativePathsEqual,
  PREVIEW_TTL_MS,
  quietExecution,
  repositorySessionIdentity,
  runnerOptions,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * Conflict editor: the reviewed result replaces the exact conflicted working
 * file atomically (metadata-preserving on Windows), optionally followed by
 * `svn resolve --accept working` on that one path.
 */

function conflictHasMarkerLines(value: string): boolean {
  return /^(?:<{7}(?!<)|\|{7}(?!\|)|={7}(?!=)|>{7}(?!>))(?:[ \t].*)?$/mu.test(value);
}

const MAX_CONFLICT_APPROVAL_REVIEW_BYTES = 64 * 1024;

function lineStart(value: string, offset: number): number {
  return value.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
}

function lineEnd(value: string, offset: number): number {
  const newline = value.indexOf("\n", Math.min(value.length, offset));
  return newline < 0 ? value.length : newline + 1;
}

function buildConflictApprovalReview(current: string, approved: string): Buffer {
  let review: string;
  if (current === approved) {
    review = "No text bytes change. This approval only confirms the reviewed conflict state transition.";
  } else {
    let prefix = 0;
    while (prefix < current.length && prefix < approved.length && current[prefix] === approved[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < current.length - prefix && suffix < approved.length - prefix &&
      current[current.length - suffix - 1] === approved[approved.length - suffix - 1]
    ) suffix += 1;
    const currentChangedEnd = current.length - suffix;
    const approvedChangedEnd = approved.length - suffix;
    const currentStart = lineStart(current, prefix);
    const approvedStart = lineStart(approved, prefix);
    const currentEnd = lineEnd(current, currentChangedEnd);
    const approvedEnd = lineEnd(approved, approvedChangedEnd);
    review = [
      "--- current working text",
      "+++ approved result",
      `@@ current chars ${currentStart}-${currentEnd}; result chars ${approvedStart}-${approvedEnd} @@`,
      "[CURRENT CHANGED REGION]",
      current.slice(currentStart, currentEnd),
      "[APPROVED CHANGED REGION]",
      approved.slice(approvedStart, approvedEnd),
    ].join("\n");
  }
  const encoded = Buffer.from(review, "utf8");
  if (encoded.length > MAX_CONFLICT_APPROVAL_REVIEW_BYTES) {
    encoded.fill(0);
    throw new Error(
      `The exact conflict change review exceeds ${MAX_CONFLICT_APPROVAL_REVIEW_BYTES} bytes; use an external merge editor for this change.`,
    );
  }
  return encoded;
}

async function replaceFilePreservingWindowsMetadata(sourcePath: string, destinationPath: string): Promise<string> {
  const backupPath = path.join(path.dirname(destinationPath), `.svn-tree-workbench-${randomUUID()}.backup`);
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "$source = [Environment]::GetEnvironmentVariable('SVN_TREE_WORKBENCH_REPLACEMENT_SOURCE', 'Process')",
    "$destination = [Environment]::GetEnvironmentVariable('SVN_TREE_WORKBENCH_REPLACEMENT_DESTINATION', 'Process')",
    "$backup = [Environment]::GetEnvironmentVariable('SVN_TREE_WORKBENCH_REPLACEMENT_BACKUP', 'Process')",
    "if ([string]::IsNullOrEmpty($source) -or [string]::IsNullOrEmpty($destination) -or [string]::IsNullOrEmpty($backup)) { throw 'Replacement paths are unavailable.' }",
    "[System.IO.File]::Replace($source, $destination, $backup, $false)",
  ].join("; ");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        windowsPowerShellExecutable(),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
        {
          shell: false,
          windowsHide: true,
          timeout: 30_000,
          env: {
            ...process.env,
            SVN_TREE_WORKBENCH_REPLACEMENT_SOURCE: sourcePath,
            SVN_TREE_WORKBENCH_REPLACEMENT_DESTINATION: destinationPath,
            SVN_TREE_WORKBENCH_REPLACEMENT_BACKUP: backupPath,
          },
        },
        (error) => {
          if (error) {
            reject(new Error(
              "Windows could not atomically replace the conflict result while preserving the original file attributes, ACL, and metadata; use an external merge editor.",
              { cause: error },
            ));
            return;
          }
          resolve();
        },
      );
    });
  } catch (error) {
    const recovery = await fileExists(backupPath)
      ? ` The original file is preserved at this recovery path: ${backupPath}`
      : "";
    throw new Error(
      `Windows could not complete the metadata-preserving atomic replacement.${recovery}`,
      { cause: error },
    );
  }
  // Ownership intentionally transfers to the caller. It must retain the
  // original until every mode/content postcondition has passed.
  return backupPath;
}

async function replaceConflictFileAtomically(
  filePath: string,
  bytes: Buffer,
  expectedCurrentSha256: string,
  expectedResultSha256: string,
): Promise<void> {
  const before = await lstat(filePath, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error("The conflicted working file is no longer a regular file.");
  const originalRealPath = await realpath(filePath);
  const temporaryPath = path.join(path.dirname(filePath), `.svn-tree-workbench-${randomUUID()}.tmp`);
  const originalMode = before.mode & 0o7777n;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let windowsBackupPath: string | undefined;
  try {
    handle = await open(temporaryPath, "wx", Number(originalMode));
    await handle.writeFile(bytes);
    if (process.platform !== "win32") {
      // open(2) applies the process umask to a creation mode. fchmod restores
      // the exact original permission and special-mode bits on the staged inode.
      await handle.chmod(Number(originalMode));
      const staged = await handle.stat({ bigint: true });
      if ((staged.mode & 0o7777n) !== originalMode) {
        throw new Error("The staged conflict result could not preserve the original file mode exactly.");
      }
    }
    await handle.sync();
    if (process.platform === "win32") {
      await handle.close();
      handle = undefined;
    }

    // Narrow the token-check-to-rename race: a user or another SVN client may
    // edit the victim while the temporary result is being written and synced.
    const currentBefore = await lstat(filePath, { bigint: true });
    const currentRealPath = await realpath(filePath);
    if (
      !currentBefore.isFile() || currentBefore.isSymbolicLink() ||
      currentBefore.dev !== before.dev || currentBefore.ino !== before.ino ||
      !nativePathsEqual(currentRealPath, originalRealPath)
    ) {
      throw new Error("The conflicted working file changed while the approved result was being prepared.");
    }
    const currentBytes = await readFile(filePath);
    const currentAfter = await lstat(filePath, { bigint: true });
    if (
      currentAfter.dev !== currentBefore.dev || currentAfter.ino !== currentBefore.ino ||
      currentAfter.size !== currentBefore.size || currentAfter.mtimeNs !== currentBefore.mtimeNs ||
      currentAfter.ctimeNs !== currentBefore.ctimeNs ||
      createHash("sha256").update(currentBytes).digest("hex") !== expectedCurrentSha256
    ) {
      throw new Error("The conflicted working file changed while the approved result was being prepared.");
    }
    if (process.platform === "win32") {
      // Node's rename uses MoveFileEx on Windows, which replaces the file object
      // and can discard destination ACLs, attributes, alternate streams, and
      // other metadata. File.Replace uses ReplaceFile semantics and preserves
      // destination metadata. There is deliberately no lossy rename fallback.
      windowsBackupPath = await replaceFilePreservingWindowsMetadata(temporaryPath, filePath);
    } else {
      if (!handle) throw new Error("The staged conflict result file was closed unexpectedly.");
      await rename(temporaryPath, filePath);
      await handle.close();
      handle = undefined;
    }
    const replacedBefore = await lstat(filePath, { bigint: true });
    const writtenBytes = await readFile(filePath);
    const replacedAfter = await lstat(filePath, { bigint: true });
    if (
      !replacedBefore.isFile() || replacedBefore.isSymbolicLink() ||
      replacedBefore.dev !== replacedAfter.dev || replacedBefore.ino !== replacedAfter.ino ||
      replacedBefore.size !== replacedAfter.size || replacedBefore.mtimeNs !== replacedAfter.mtimeNs ||
      replacedBefore.ctimeNs !== replacedAfter.ctimeNs ||
      (replacedAfter.mode & 0o7777n) !== originalMode ||
      createHash("sha256").update(writtenBytes).digest("hex") !== expectedResultSha256
    ) {
      const recovery = windowsBackupPath
        ? ` The original file is preserved at this recovery path: ${windowsBackupPath}`
        : "";
      throw new Error(`The replaced conflict result failed its exact mode or SHA-256 postcondition.${recovery}`);
    }
    if (windowsBackupPath) {
      // Cleanup is deliberately best-effort. A cleanup problem must not turn a
      // fully verified save into a false failure; the uniquely named backup is
      // still the pre-write original if it remains.
      await rm(windowsBackupPath, { force: true }).catch(() => undefined);
      windowsBackupPath = undefined;
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function previewConflictEdit(
  ctx: OperationContext,
  sessionId: string,
  scopeReference: string,
  request: ConflictEditRequest,
  execution: SvnExecutionOptions = {},
  expectedIdentity?: RepositorySessionIdentity,
): Promise<OperationPreview> {
  if (!request || typeof request !== "object") throw new Error("Conflict edit request is required.");
  if (!/^[a-f0-9]{64}$/u.test(request.token)) throw new Error("Conflict state token is invalid.");
  if (request.mode !== "save" && request.mode !== "save-and-resolve") {
    throw new Error("Conflict edit mode is invalid.");
  }
  if (typeof request.result !== "string") throw new Error("Conflict result must be text.");
  const loaded = await conflictSnapshot(ctx,
    scopeReference,
    request.path,
    quietExecution(execution),
    expectedIdentity,
  );
  ctx.assertWriteAllowed(loaded.ownerInfo, [loaded.absolutePath]);
  if (loaded.snapshot.stateToken !== request.token) {
    throw new Error("Conflict metadata or content changed after it was opened; reload the conflict before saving.");
  }
  if (!loaded.document.editable) {
    throw new Error(loaded.document.unavailableReason ?? "This conflict cannot be edited safely.");
  }
  const working = loaded.snapshot.artifacts.find((artifact) => artifact.role === "working" && artifact.state === "text");
  if (!working?.encoding) throw new Error("The conflicted working file encoding is unavailable.");
  const normalizedResult = normalizeConflictResultEol(request.result, working.eol ?? "none");
  const resultBytes = encodeConflictText(normalizedResult, working.encoding);
  if (resultBytes.length > DEFAULT_CONFLICT_TEXT_LIMIT_BYTES) {
    resultBytes.fill(0);
    throw new Error(`Conflict result exceeds the ${DEFAULT_CONFLICT_TEXT_LIMIT_BYTES}-byte editor limit.`);
  }
  const additionalAspects = loaded.snapshot.metadata.aspects.filter((aspect) => aspect !== "text");
  const hasConflictMarkers = conflictHasMarkerLines(normalizedResult);
  const acknowledgeAdditionalAspects = request.acknowledgeAdditionalAspects === true;
  const acknowledgeMarkers = request.acknowledgeMarkers === true;
  if (request.mode === "save-and-resolve" && additionalAspects.length && !acknowledgeAdditionalAspects) {
    resultBytes.fill(0);
    throw new Error("Marking this combined conflict resolved requires acknowledging its property or tree conflict aspects.");
  }
  if (request.mode === "save-and-resolve" && hasConflictMarkers && !acknowledgeMarkers) {
    resultBytes.fill(0);
    throw new Error("The result still contains conflict marker lines; acknowledge them explicitly before marking resolved.");
  }

  let approvalReviewBytes: Buffer | undefined;
  let canonicalWorkingCopyRoot: string;
  let canonicalVictimPath: string;
  try {
    approvalReviewBytes = buildConflictApprovalReview(working.text ?? "", normalizedResult);
    [canonicalWorkingCopyRoot, canonicalVictimPath] = await Promise.all([
      realpath(loaded.ownerInfo.workingCopyRoot),
      realpath(loaded.absolutePath),
    ]);
  } catch (error) {
    resultBytes.fill(0);
    approvalReviewBytes?.fill(0);
    throw error;
  }
  for (const [id, existing] of ctx.conflictPreviews) {
    if (existing.sessionId !== sessionId) continue;
    existing.resultBytes.fill(0);
    existing.approvalReviewBytes.fill(0);
    ctx.conflictPreviews.delete(id);
  }
  const resultSha256 = createHash("sha256").update(resultBytes).digest("hex");
  const preview: StoredConflictPreview = {
    previewId: randomUUID(),
    sessionId,
    scopePath: loaded.primaryInfo.scopePath,
    primaryRepositoryIdentity: repositorySessionIdentity(loaded.primaryInfo),
    ownerScopePath: loaded.ownerInfo.scopePath,
    ownerWorkingCopyRoot: loaded.ownerInfo.workingCopyRoot,
    ownerRepositoryRoot: loaded.ownerInfo.repositoryRoot,
    ownerRepositoryUrl: loaded.ownerInfo.repositoryUrl,
    ownerRepositoryUuid: loaded.ownerInfo.repositoryUuid,
    absolutePath: loaded.absolutePath,
    stateToken: loaded.snapshot.stateToken,
    resultBytes,
    approvalReviewBytes,
    canonicalWorkingCopyRoot,
    canonicalVictimPath,
    resultSha256,
    resultEncoding: working.encoding,
    mode: request.mode,
    acknowledgeAdditionalAspects,
    acknowledgeMarkers,
    hasConflictMarkers,
    aspects: [...loaded.snapshot.metadata.aspects],
    kind: "conflict-edit",
    expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    title: request.mode === "save-and-resolve" ? "Approve Conflict Result and Resolve" : "Approve Conflict Result Save",
    description: request.mode === "save-and-resolve"
      ? "Replaces the exact conflicted working file with the reviewed result, then marks all conflict aspects on that path resolved."
      : "Replaces the exact conflicted working file with the reviewed result without marking it resolved.",
    paths: [loaded.document.path],
    details: [
      { label: "Mode", value: request.mode === "save-and-resolve" ? "Save and mark resolved" : "Save result only" },
      { label: "Conflict aspects", value: loaded.snapshot.metadata.aspects.join(", ") },
      { label: "Result bytes", value: String(resultBytes.length) },
      { label: "Result SHA-256", value: resultSha256 },
      { label: "Encoding", value: working.encoding },
    ],
    warnings: [
      ...(request.mode === "save" ? ["The path remains conflicted until it is explicitly resolved."] : []),
      ...(additionalAspects.length
        ? [`SVN will mark these additional conflict aspects resolved too: ${additionalAspects.join(", ")}.`]
        : []),
      ...(hasConflictMarkers ? ["The saved result still contains conflict marker lines."] : []),
    ],
  };
  ctx.conflictPreviews.set(preview.previewId, preview);
  const presentation = createOperationPresentation(
    preview.kind,
    preview.title,
    preview.description,
    preview.details,
    preview.warnings,
    request.mode,
  );
  return {
    previewId: preview.previewId,
    kind: preview.kind,
    expiresAt: preview.expiresAt,
    title: preview.title,
    description: preview.description,
    paths: [...preview.paths],
    details: presentationDetails(presentation),
    warnings: [...preview.warnings],
    presentation,
  };
}

export async function executeConflictEdit(
  ctx: OperationContext,
  sessionId: string,
  previewId: string,
  execution: SvnExecutionOptions = {},
): Promise<{ kind: "conflict-edit"; paths: string[]; output: string; resolved: boolean }> {
  const preview = ctx.conflictPreviews.get(previewId);
  if (!preview || preview.sessionId !== sessionId) throw new Error("Conflict edit preview is invalid or has already been used.");
  ctx.conflictPreviews.delete(previewId);
  try {
    if (Date.parse(preview.expiresAt) <= Date.now()) throw new Error("Conflict edit preview expired; reopen the conflict.");
    const primaryInfo = await ctx.info(preview.scopePath, execution.signal);
    ctx.assertRepositorySessionIdentity(primaryInfo, preview.primaryRepositoryIdentity);
    const lockInfo = await ctx.info(preview.ownerScopePath, execution.signal);
    if (
      !nativePathsEqual(lockInfo.scopePath, preview.ownerScopePath) ||
      !nativePathsEqual(lockInfo.workingCopyRoot, preview.ownerWorkingCopyRoot) ||
      lockInfo.repositoryUuid !== preview.ownerRepositoryUuid ||
      !repositoryUrlsEqual(lockInfo.repositoryRoot, preview.ownerRepositoryRoot) ||
      !repositoryUrlsEqual(lockInfo.repositoryUrl, preview.ownerRepositoryUrl)
    ) {
      throw new Error("The conflict owner changed working-copy identity after preview.");
    }
    ctx.assertWriteAllowed(lockInfo, [preview.absolutePath]);
    return await ctx.withResourceWrite(sessionId, lockInfo.workingCopyRoot, async () => {
      execution.onProgress?.({ phase: "validating", message: "Revalidating conflict metadata and artifacts." });
      const loaded = await conflictSnapshot(ctx,
        preview.scopePath,
        preview.absolutePath,
        quietExecution(execution),
        preview.primaryRepositoryIdentity,
      );
      ctx.assertWriteAllowed(loaded.ownerInfo, [loaded.absolutePath]);
      const [currentCanonicalWorkingCopyRoot, currentCanonicalVictimPath] = await Promise.all([
        realpath(loaded.ownerInfo.workingCopyRoot),
        realpath(loaded.absolutePath),
      ]);
      if (
        !nativePathsEqual(loaded.absolutePath, preview.absolutePath) ||
        !nativePathsEqual(loaded.ownerInfo.scopePath, preview.ownerScopePath) ||
        !nativePathsEqual(loaded.ownerInfo.workingCopyRoot, preview.ownerWorkingCopyRoot) ||
        loaded.ownerInfo.repositoryUuid !== preview.ownerRepositoryUuid ||
        !repositoryUrlsEqual(loaded.ownerInfo.repositoryRoot, preview.ownerRepositoryRoot) ||
        !repositoryUrlsEqual(loaded.ownerInfo.repositoryUrl, preview.ownerRepositoryUrl) ||
        !nativePathsEqual(currentCanonicalWorkingCopyRoot, preview.canonicalWorkingCopyRoot) ||
        !nativePathsEqual(currentCanonicalVictimPath, preview.canonicalVictimPath) ||
        !isNativePathInside(currentCanonicalWorkingCopyRoot, currentCanonicalVictimPath) ||
        loaded.snapshot.stateToken !== preview.stateToken
      ) {
        throw new Error("The canonical conflict target, metadata, or content changed after preview; the edit was cancelled.");
      }
      const working = loaded.snapshot.artifacts.find((artifact) => artifact.role === "working" && artifact.state === "text");
      if (!loaded.document.editable || working?.encoding !== preview.resultEncoding || !working.sha256) {
        throw new Error("The conflict is no longer safely editable using the reviewed encoding.");
      }
      const additionalAspects = loaded.snapshot.metadata.aspects.filter((aspect) => aspect !== "text");
      if (
        preview.mode === "save-and-resolve" &&
        additionalAspects.length &&
        !preview.acknowledgeAdditionalAspects
      ) {
        throw new Error("Additional conflict aspects were not acknowledged.");
      }
      if (preview.mode === "save-and-resolve" && preview.hasConflictMarkers && !preview.acknowledgeMarkers) {
        throw new Error("Remaining conflict markers were not acknowledged.");
      }
      if (execution.signal?.aborted) throw new SvnCommandError("SVN command was cancelled.", null, "");
      execution.onProgress?.({ phase: "saving", message: "Writing the approved conflict result atomically." });
      await replaceConflictFileAtomically(
        preview.absolutePath,
        preview.resultBytes,
        working.sha256,
        preview.resultSha256,
      );
      if (execution.signal?.aborted) throw new SvnCommandError("SVN command was cancelled after saving the conflict result.", null, "");

      let output = "";
      if (preview.mode === "save-and-resolve") {
        execution.onProgress?.({ phase: "resolving", message: "Marking the approved conflict path resolved." });
        const result = await ctx.runner.run(
          ["resolve", "--accept", "working", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(preview.absolutePath)],
          runnerOptions(execution, { cwd: loaded.ownerInfo.workingCopyRoot, timeoutMs: 60_000, outputEncoding: "native" }),
        );
        output = result.stdout.trim();
        if (await ctx.ownerStillReportsConflict(loaded.ownerInfo, preview.absolutePath, quietExecution(execution))) {
          throw new Error("SVN still reports the path as conflicted after resolve.");
        }
      }
      return {
        kind: "conflict-edit" as const,
        paths: [...preview.paths],
        output,
        resolved: preview.mode === "save-and-resolve",
      };
    });
  } finally {
    preview.resultBytes.fill(0);
    preview.approvalReviewBytes.fill(0);
  }
}
