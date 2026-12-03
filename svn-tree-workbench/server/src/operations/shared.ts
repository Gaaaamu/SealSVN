import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { lstat, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isNativePathInside, toSvnPathArgument } from "../path-security.js";
import { repositoryTransportKey, repositoryUrlsEqual } from "../repository-url.js";
import { mapWithConcurrencyLimit, MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES, MAX_STATUS_COMMAND_OUTPUT_BYTES } from "../status-limits.js";
import type { RunSvnOptions } from "../svn-runner.js";
import type { SvnCredentials } from "../credentials.js";
import { compareText } from "../text-sort.js";
import type { StatusItem, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { canEncodeNativeText, encodeNativeText } from "../windows-encoding.js";
import { parsePropertyValuesXml } from "../xml.js";
import type { OperationContext } from "./context.js";

/**
 * Helpers shared by `SvnService` and the per-operation modules. Everything here
 * is free of service state; the operation context is only passed where a
 * helper has to run SVN.
 */

export interface CompletedOperationBeforePostflight {
  kind: "checkout" | "update" | "switch" | "relocate";
  paths: string[];
  output: string;
}

export class OperationPostflightError extends Error {
  constructor(
    readonly completion: CompletedOperationBeforePostflight,
    cause: unknown,
  ) {
    const diagnostic = cause instanceof Error ? cause.message : String(cause);
    super(
      `SVN ${completion.kind} completed, but working-copy identity verification failed: ${diagnostic}`,
      { cause },
    );
    this.name = "OperationPostflightError";
  }
}

export const MAX_EXACT_OPERATION_TARGETS = 256;
export const MAX_APPROVAL_TEXT_REVIEW_CHARACTERS = 4_096;
export const MAX_SVN_MESSAGE_BYTES = 1024 * 1024;
export const PREVIEW_TTL_MS = 5 * 60_000;

export type RepositorySessionIdentity = Pick<
  WorkingCopyInfo,
  "workingCopyRoot" | "repositoryRoot" | "repositoryUuid" | "repositoryUrl"
>;

export function repositorySessionIdentity(info: WorkingCopyInfo): RepositorySessionIdentity {
  return {
    workingCopyRoot: info.workingCopyRoot,
    repositoryRoot: info.repositoryRoot,
    repositoryUuid: info.repositoryUuid,
    repositoryUrl: info.repositoryUrl,
  };
}

export interface SvnExecutionProgress {
  phase: string;
  message: string;
  currentPath?: string;
}

export interface SvnExecutionOptions {
  signal?: AbortSignal;
  credentials?: SvnCredentials;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  onProgress?: (update: SvnExecutionProgress) => void;
}

export type SvnExecutionInput = SvnExecutionOptions | AbortSignal | undefined;

export function normalizeExecution(input: SvnExecutionInput): SvnExecutionOptions {
  if (!input) return {};
  if (typeof (input as AbortSignal).addEventListener === "function" && "aborted" in input) {
    return { signal: input as AbortSignal };
  }
  return input as SvnExecutionOptions;
}

export function runnerOptions(
  execution: SvnExecutionOptions,
  base: RunSvnOptions,
  useCredentials = false,
): RunSvnOptions {
  return {
    ...base,
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(useCredentials && execution.credentials ? { credentials: execution.credentials } : {}),
    ...(execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
  };
}

export function statusRunnerOptions(
  execution: SvnExecutionOptions,
  base: RunSvnOptions,
  useCredentials = false,
): RunSvnOptions {
  return runnerOptions(
    execution,
    { ...base, maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES },
    useCredentials,
  );
}

export function singleInfoRunnerOptions(
  execution: SvnExecutionOptions,
  base: RunSvnOptions,
  useCredentials = false,
): RunSvnOptions {
  return runnerOptions(
    execution,
    { ...base, maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES },
    useCredentials,
  );
}

export function quietExecution(execution: SvnExecutionOptions): SvnExecutionOptions {
  return {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
  };
}

export function streamingExecution(execution: SvnExecutionOptions): Omit<SvnExecutionOptions, "onProgress"> {
  return {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
    ...(execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
  };
}

export function credentialFreeExecution(execution: SvnExecutionOptions): SvnExecutionOptions {
  return {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
    ...(execution.onProgress ? { onProgress: execution.onProgress } : {}),
  };
}

export function pathsOverlap(left: string, right: string): boolean {
  return isNativePathInside(left, right) || isNativePathInside(right, left);
}

export function nativePathsEqual(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === "win32"
    ? resolvedLeft.toLocaleLowerCase("en-US") === resolvedRight.toLocaleLowerCase("en-US")
    : resolvedLeft === resolvedRight;
}

export function nativePathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

export function canonicalPolicyPath(value: string): string {
  let current = path.resolve(value);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return path.resolve(realpathSync.native(current), ...missingSegments);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const parent = path.dirname(current);
      if ((code !== "ENOENT" && code !== "ENOTDIR") || nativePathsEqual(parent, current)) throw error;
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function targetScopedExecution(
  execution: SvnExecutionOptions,
  repositoryRoot: string,
): SvnExecutionOptions {
  const credentials = execution.credentials;
  return {
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
    ...(execution.onProgress ? { onProgress: execution.onProgress } : {}),
    ...(credentials?.repositoryRoot && repositoryUrlsEqual(credentials.repositoryRoot, repositoryRoot)
      ? { credentials }
      : {}),
  };
}

export function sameCredentialRepository(primary: WorkingCopyInfo, target: WorkingCopyInfo): boolean {
  try {
    return primary.repositoryUuid === target.repositoryUuid &&
      repositoryTransportKey(primary.repositoryRoot || primary.repositoryUrl) ===
        repositoryTransportKey(target.repositoryRoot || target.repositoryUrl);
  } catch {
    return false;
  }
}

export function assertSessionCredentialTarget(primary: WorkingCopyInfo, target: WorkingCopyInfo, hasCredentials: boolean): void {
  if (!hasCredentials || sameCredentialRepository(primary, target)) return;
  throw new Error(
    "Session credentials are scoped to the active repository and cannot be sent to an external from a different repository or host. " +
    "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
  );
}

export function externalDefinitionCount(values: readonly string[]): number {
  return values.reduce(
    (count, value) => count + value.split(/\r?\n/u).filter((line) => {
      const trimmed = line.trim();
      return Boolean(trimmed) && !trimmed.startsWith("#");
    }).length,
    0,
  );
}

/**
 * With a session credential, refuses a target revision that defines externals:
 * the update or switch would forward that one credential to every external's
 * repository. Without a credential, SVN uses its own per-repository cache.
 */
export async function assertRemoteRevisionHasNoExternals(
  ctx: OperationContext,
  operation: "update" | "switch",
  repositoryUrl: string,
  revision: number,
  cwd: string,
  execution: SvnExecutionOptions,
): Promise<void> {
  if (!execution.credentials) return;
  const externalProperties = await ctx.runner.run(
    [
      "propget",
      "svn:externals",
      "--xml",
      "--depth",
      "infinity",
      "-r",
      String(revision),
      "--non-interactive",
      "--",
      `${repositoryUrl}@${revision}`,
    ],
    runnerOptions(quietExecution(execution), { cwd, timeoutMs: 90_000 }, true),
  );
  if (externalDefinitionCount(parsePropertyValuesXml(externalProperties.stdout, "svn:externals")) > 0) {
    throw new Error(
      `The approved ${operation} revision contains SVN externals, so one session credential cannot be forwarded safely. ` +
      "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
    );
  }
}

export async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

// Content hashing is disk-bound; a few parallel readers saturate the disk
// without opening one stream per selected file.
export const SELECTION_HASH_CONCURRENCY = 8;

export async function selectionHash(items: readonly StatusItem[]): Promise<string> {
  const fingerprints = await mapWithConcurrencyLimit(
    items,
    SELECTION_HASH_CONCURRENCY,
    async ({ path: itemPath, absolutePath, itemStatus, propertyStatus, revision, size, isDirectory, treeConflicted, lock }) => {
      let disk: { size: number; mtimeMs?: number; contentHash?: string } | undefined;
      try {
        const details = await stat(absolutePath);
        disk = {
          size: details.size,
          ...(!isDirectory && details.isFile()
            ? { contentHash: await hashFile(absolutePath) }
            : { mtimeMs: details.mtimeMs }),
        };
      } catch {
        disk = undefined;
      }
      return {
        path: itemPath,
        itemStatus,
        propertyStatus,
        revision,
        size,
        treeConflicted,
        lockOwner: lock?.owner,
        disk,
      };
    },
  );
  return createHash("sha256")
    .update(
      JSON.stringify(
        fingerprints.sort((left, right) => compareText(left.path, right.path)),
      ),
    )
    .digest("hex");
}

export function cleanRelativePaths(paths: readonly string[]): string[] {
  const normalized = paths.map((value) => {
    if (!value || /[\0\r\n]/.test(value)) throw new Error("Paths cannot be empty or contain control characters.");
    return value.replaceAll("\\", "/").replace(/^\.\//, "");
  });
  const unique = [...new Set(normalized)];
  if (unique.length === 0) throw new Error("Select at least one changed path.");
  return unique.sort(compareText);
}

export function chunkCommandPaths(paths: readonly string[], maximumCharacters = 24_000): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentCharacters = 0;
  for (const itemPath of paths) {
    const characters = itemPath.length + 3;
    if (current.length && currentCharacters + characters > maximumCharacters) {
      chunks.push(current);
      current = [];
      currentCharacters = 0;
    }
    current.push(itemPath);
    currentCharacters += characters;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function requireSelectedItems(snapshot: StatusSnapshot, selectedPaths: readonly string[]): StatusItem[] {
  const byPath = new Map(snapshot.items.map((item) => [item.path, item]));
  return selectedPaths.map((selectedPath) => {
    const item = byPath.get(selectedPath);
    if (!item) throw new Error(`Selected path is no longer present in SVN status: ${selectedPath}`);
    return item;
  });
}

export function relativeTargetPaths(baseDirectory: string, absolutePaths: readonly string[]): string[] {
  return absolutePaths.map((absolutePath) =>
    toSvnPathArgument(path.relative(baseDirectory, absolutePath).split(path.sep).join("/")),
  );
}

export async function writeTargetsFile(directory: string, relativeTargets: readonly string[]): Promise<string> {
  const targetsFile = path.join(directory, "targets.txt");
  await writeFile(targetsFile, encodeNativeText(`${relativeTargets.join(os.EOL)}${os.EOL}`));
  return targetsFile;
}

export async function fileExists(candidate: string): Promise<boolean> {
  return lstat(candidate).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}

/**
 * Reports each command chunk that finished successfully. A target list that
 * does not fit into one bounded command is split, and in the chunked branch
 * every chunk is its own SVN command, so a later failure must not erase the
 * chunks that already mutated the working copy. Revert is the only caller
 * that needs this.
 */
export async function runPathOperation(
  ctx: Pick<OperationContext, "runner">,
  command: string,
  options: readonly string[],
  cwd: string,
  absolutePaths: readonly string[],
  timeoutMs: number,
  execution: SvnExecutionOptions = {},
  useCredentials = false,
  onChunkSucceeded?: (chunkAbsolutePaths: readonly string[]) => void,
): Promise<string> {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), `svn-tree-workbench-${command}-`));
  try {
    const relativeTargets = relativeTargetPaths(cwd, absolutePaths);
    if (canEncodeNativeText(relativeTargets.join(os.EOL))) {
      const output: string[] = [];
      // The targets file removes the command-line length limit but still has
      // to be bounded, so an oversized selection is split into several
      // commands instead of one unbounded one. Both arrays are chunked with
      // the same rule, so each chunk keeps its absolute targets at the same
      // offset.
      let offset = 0;
      for (const chunk of chunkCommandPaths(relativeTargets)) {
        const targetsFile = await writeTargetsFile(temporaryDirectory, chunk);
        const result = await ctx.runner.run(
          [command, ...options, "--targets", targetsFile, "--non-interactive"],
          runnerOptions(execution, { cwd, timeoutMs, outputEncoding: "native" }, useCredentials),
        );
        if (result.stdout.trim()) output.push(result.stdout.trim());
        onChunkSucceeded?.(absolutePaths.slice(offset, offset + chunk.length));
        offset += chunk.length;
      }
      return output.join(os.EOL);
    }
    const output: string[] = [];
    for (const chunk of chunkCommandPaths(absolutePaths)) {
      const result = await ctx.runner.run(
        [command, ...options, "--non-interactive", "--", ...chunk.map(toSvnPathArgument)],
        runnerOptions(execution, { cwd, timeoutMs, outputEncoding: "native" }, useCredentials),
      );
      if (result.stdout.trim()) output.push(result.stdout.trim());
      onChunkSucceeded?.(chunk);
    }
    return output.join(os.EOL);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export function storeBoundedWritePreview<T extends { previewId: string; expiresAt: string }>(
  previews: Map<string, T>,
  preview: T,
  limit: number,
): void {
  const now = Date.now();
  for (const [previewId, stored] of previews) {
    if (Date.parse(stored.expiresAt) <= now) previews.delete(previewId);
  }
  while (previews.size >= limit) {
    const oldestPreviewId = previews.keys().next().value as string | undefined;
    if (!oldestPreviewId) break;
    previews.delete(oldestPreviewId);
  }
  previews.set(preview.previewId, preview);
}
