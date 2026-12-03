import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SvnCredentials } from "./credentials.js";
import { isNativePathInside, toSvnPathArgument } from "./path-security.js";
import {
  parseRepositoryBrowserInfoXml,
  parseRepositoryRevision,
  type ParsedRepositoryInfo,
  type RepositoryBrowserIdentity,
  type RepositoryRevisionSpec,
} from "./repository-browser.js";
import {
  normalizeContainedWriteRepositoryUrl,
  normalizeRepositoryRootUrl,
  repositoryUrlsEqual,
  repositoryUrlIsWithinRoot,
} from "./repository-url.js";
import { SvnCommandError, SvnRunner, type RunSvnOptions, type SvnRunResult } from "./svn-runner.js";
import { parseInfoXml, parsePathInfoXml } from "./xml.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_DRY_RUN_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_CONFIGURED_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_COMMIT_MESSAGE_BYTES = 1024 * 1024;

export type BranchTagKind = "branch" | "tag";
export type MergeRevisionEndpoint = RepositoryRevisionSpec;

export interface BranchMergeExecution {
  signal?: AbortSignal;
  credentials?: SvnCredentials;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface BranchTagCopyRequest {
  kind: BranchTagKind;
  sourceUrl: string;
  targetUrl: string;
  sourceRevision?: string | number;
  message: string;
}

export interface RepositoryNodeSnapshot {
  kind: "file" | "dir";
  url: string;
  repositoryRoot: string;
  repositoryUuid: string;
  revision: number;
}

export interface BranchTagCopyPlan {
  kind: BranchTagKind;
  repositoryRoot: string;
  repositoryUuid: string;
  headRevision: number;
  sourceRevision: number;
  sourceUrl: string;
  targetUrl: string;
  targetParentUrl: string;
  message: string;
  source: RepositoryNodeSnapshot;
  targetParent: RepositoryNodeSnapshot;
  stateToken: string;
}

export interface BranchTagCopyResult {
  kind: BranchTagKind;
  sourceUrl: string;
  targetUrl: string;
  sourceRevision: number;
  repositoryRevision: number;
  committedRevision?: number;
  target: RepositoryNodeSnapshot;
  argv: string[];
  stdout: string;
  stderr: string;
}

export interface MergeRevisionRange {
  startRevision: MergeRevisionEndpoint;
  endRevision: MergeRevisionEndpoint;
}

export type MergeRevisionRangeInput = string | MergeRevisionRange;

export interface MergeRequest {
  sourceUrl: string;
  targetPath: string;
  revisionRange: MergeRevisionRangeInput;
}

export interface WorkingCopyMergeTargetSnapshot extends RepositoryNodeSnapshot {
  absolutePath: string;
  workingCopyRoot: string;
}

export interface MergePlan {
  repositoryRoot: string;
  repositoryUuid: string;
  headRevision: number;
  sourceUrl: string;
  targetPath: string;
  targetWorkingCopyRoot: string;
  startRevision: number;
  endRevision: number;
  source: RepositoryNodeSnapshot;
  target: WorkingCopyMergeTargetSnapshot;
  stateToken: string;
}

export interface MergeRunResult {
  dryRun: boolean;
  planStateToken: string;
  argv: string[];
  stdout: string;
  stderr: string;
  outputBytes: number;
  outputSha256: string;
  conflicted: boolean;
}

export interface BranchMergeOptions {
  timeoutMs?: number;
  maxDryRunOutputBytes?: number;
  maxCommandOutputBytes?: number;
}

export interface BranchMergeSvnRunner {
  readonly executable: string;
  run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult>;
}

function configuredPositiveInteger(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new Error(`${label} must be a positive integer.`);
  return resolved;
}

function configuredOutputLimit(value: number | undefined, fallback: number, label: string): number {
  const resolved = configuredPositiveInteger(value, fallback, label);
  if (resolved > MAX_CONFIGURED_OUTPUT_BYTES) {
    throw new Error(`${label} exceeds the maximum supported safety limit.`);
  }
  return resolved;
}

function validateIdentity(identityInput: RepositoryBrowserIdentity): RepositoryBrowserIdentity {
  const repositoryRoot = normalizeRepositoryRootUrl(identityInput.repositoryRoot);
  const repositoryUuid = identityInput.repositoryUuid.trim();
  if (!repositoryUuid || /[\0\r\n]/u.test(repositoryUuid)) throw new Error("Repository UUID is invalid.");
  return { repositoryRoot, repositoryUuid };
}

function assertCredentialScope(identity: RepositoryBrowserIdentity, credentials: SvnCredentials | undefined): void {
  if (
    credentials?.repositoryRoot &&
    !repositoryUrlsEqual(identity.repositoryRoot, credentials.repositoryRoot)
  ) {
    throw new Error("SVN credentials belong to a different repository root.");
  }
}

/**
 * Normalizes a URL and proves that it is a complete path-segment child of the
 * supplied repository root. The returned URL never contains a password,
 * query text, a fragment, or a trailing slash (except a protocol root).
 * Usernames remain valid for transports such as svn+ssh.
 */
export function normalizeContainedRepositoryUrl(
  repositoryRootInput: string,
  candidateInput: string,
  label = "Repository URL",
): string {
  return normalizeContainedWriteRepositoryUrl(repositoryRootInput, candidateInput, label);
}

function parentRepositoryUrl(repositoryRoot: string, targetUrl: string): string {
  if (repositoryUrlsEqual(repositoryRoot, targetUrl)) {
    throw new Error("Branch or tag target cannot replace the repository root.");
  }
  const parsed = new URL(targetUrl);
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  const separator = pathname.lastIndexOf("/");
  if (separator < 0) throw new Error("Branch or tag target URL has no repository parent.");
  parsed.pathname = pathname.slice(0, separator) || "/";
  return normalizeContainedRepositoryUrl(repositoryRoot, parsed.href, "Branch or tag target parent URL");
}

function targetIsInsideSource(sourceUrl: string, targetUrl: string): boolean {
  if (!repositoryUrlIsWithinRoot(sourceUrl, targetUrl)) return false;
  return !repositoryUrlsEqual(sourceUrl, targetUrl);
}

function formatPegTarget(value: string, revision: number | "HEAD"): string {
  return `${value}@${revision}`;
}

function validateMessage(messageInput: string): string {
  const message = messageInput.trim();
  if (!message) throw new Error("Branch or tag commit message is required.");
  if (message.includes("\0")) throw new Error("Branch or tag commit message contains an unsupported character.");
  if (Buffer.byteLength(message, "utf8") > MAX_COMMIT_MESSAGE_BYTES) {
    throw new Error("Branch or tag commit message is too large.");
  }
  return message;
}

function endpoint(value: unknown, label: string): MergeRevisionEndpoint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be HEAD or a non-negative integer.`);
    return value;
  }
  if (typeof value !== "string") throw new Error(`${label} must be HEAD or a non-negative integer.`);
  const normalized = value.trim().replace(/^r/iu, "").toUpperCase();
  if (normalized === "HEAD") return normalized;
  if (!/^\d+$/u.test(normalized)) throw new Error(`${label} must be HEAD or a non-negative integer.`);
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${label} must be HEAD or a non-negative integer.`);
  return parsed;
}

export function parseMergeRevisionRange(input: MergeRevisionRangeInput): MergeRevisionRange {
  if (typeof input === "string") {
    const match = /^\s*(r?(?:HEAD|\d+))\s*:\s*(r?(?:HEAD|\d+))\s*$/iu.exec(input);
    if (!match) throw new Error("Merge revision range must use START:END with numeric revisions or HEAD.");
    return {
      startRevision: endpoint(match[1], "Merge start revision"),
      endRevision: endpoint(match[2], "Merge end revision"),
    };
  }
  if (!input || typeof input !== "object") {
    throw new Error("Merge revision range must use START:END with numeric revisions or HEAD.");
  }
  return {
    startRevision: endpoint(input.startRevision, "Merge start revision"),
    endRevision: endpoint(input.endRevision, "Merge end revision"),
  };
}

function resolveMergeRange(rangeInput: MergeRevisionRangeInput, headRevision: number): {
  startRevision: number;
  endRevision: number;
} {
  const range = parseMergeRevisionRange(rangeInput);
  const startRevision = range.startRevision === "HEAD" ? headRevision : range.startRevision;
  const endRevision = range.endRevision === "HEAD" ? headRevision : range.endRevision;
  if (startRevision > headRevision || endRevision > headRevision) {
    throw new Error(`Merge revision range cannot exceed pinned HEAD r${headRevision}.`);
  }
  if (startRevision === endRevision) throw new Error("Merge revision range must change at least one revision.");
  return { startRevision, endRevision };
}

function nodeSnapshot(info: ParsedRepositoryInfo): RepositoryNodeSnapshot {
  return {
    kind: info.kind,
    url: normalizeRepositoryRootUrl(info.url),
    repositoryRoot: normalizeRepositoryRootUrl(info.repositoryRoot),
    repositoryUuid: info.repositoryUuid,
    revision: info.revision,
  };
}

function assertRemoteInfo(
  identity: RepositoryBrowserIdentity,
  info: ParsedRepositoryInfo,
  expectedUrl: string,
  label: string,
): RepositoryNodeSnapshot {
  if (!repositoryUrlsEqual(identity.repositoryRoot, info.repositoryRoot)) {
    throw new Error(`${label} returned a different repository root.`);
  }
  if (identity.repositoryUuid !== info.repositoryUuid) {
    throw new Error(`${label} returned a different repository UUID.`);
  }
  if (!repositoryUrlIsWithinRoot(identity.repositoryRoot, info.url)) {
    throw new Error(`${label} resolved outside the active repository root.`);
  }
  if (!repositoryUrlsEqual(expectedUrl, info.url)) {
    throw new Error(`${label} resolved to an unexpected repository URL.`);
  }
  return nodeSnapshot(info);
}

function runOptions(
  execution: BranchMergeExecution,
  timeoutMs: number,
  maxOutputBytes: number,
  cwd?: string,
  streamOutput = false,
): RunSvnOptions {
  return {
    timeoutMs,
    maxOutputBytes,
    ...(cwd ? { cwd } : {}),
    ...(execution.signal ? { signal: execution.signal } : {}),
    ...(execution.credentials ? { credentials: execution.credentials } : {}),
    ...(streamOutput && execution.onStdoutLine ? { onStdoutLine: execution.onStdoutLine } : {}),
    ...(streamOutput && execution.onStderrLine ? { onStderrLine: execution.onStderrLine } : {}),
  };
}

function missingRepositoryNode(error: unknown): boolean {
  if (!(error instanceof SvnCommandError)) return false;
  const diagnostic = `${error.message}\n${error.stderr}`;
  return /(?:W160013|E160013|W170000|non-existent|does not exist|not found in revision)/iu.test(diagnostic);
}

function copyStateToken(input: Omit<BranchTagCopyPlan, "stateToken">): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function mergeStateToken(input: Omit<MergePlan, "stateToken">): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function assertCopyPlan(plan: BranchTagCopyPlan): void {
  const { stateToken: _stateToken, ...state } = plan;
  if (copyStateToken(state) !== plan.stateToken) throw new Error("Branch or tag plan state token is invalid.");
}

function assertMergePlan(plan: MergePlan): void {
  const { stateToken: _stateToken, ...state } = plan;
  if (mergeStateToken(state) !== plan.stateToken) throw new Error("Merge plan state token is invalid.");
}

export function buildBranchTagCopyArguments(plan: BranchTagCopyPlan, messageFilePath: string): string[] {
  assertCopyPlan(plan);
  if (!path.isAbsolute(messageFilePath) || /[\0\r\n]/u.test(messageFilePath)) {
    throw new Error("Branch or tag commit message file must be an absolute safe path.");
  }
  return [
    "copy",
    "--revision",
    String(plan.sourceRevision),
    "--file",
    messageFilePath,
    "--encoding",
    "UTF-8",
    "--non-interactive",
    "--",
    formatPegTarget(plan.sourceUrl, plan.sourceRevision),
    `${plan.targetUrl}@`,
  ];
}

export function buildMergeArguments(plan: MergePlan, dryRun: boolean): string[] {
  assertMergePlan(plan);
  return [
    "merge",
    ...(dryRun ? ["--dry-run"] : []),
    "--revision",
    `${plan.startRevision}:${plan.endRevision}`,
    "--accept",
    "postpone",
    "--non-interactive",
    "--",
    formatPegTarget(plan.sourceUrl, plan.headRevision),
    toSvnPathArgument(plan.targetPath),
  ];
}

function parseCommittedRevision(stdout: string): number | undefined {
  const match = /(?:Committed|commit)\s+(?:revision\s+)?r?(\d+)/iu.exec(stdout);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function mergeOutputHasConflict(output: string): boolean {
  return output.split(/\r?\n/u).some((line) => {
    if (line.length < 2) return false;
    const status = line.slice(0, Math.min(4, line.length));
    return status.includes("C") && /\s/u.test(line[Math.min(4, line.length - 1)] ?? " ");
  });
}

export class BranchMergeOperations {
  private readonly runner: BranchMergeSvnRunner;
  private readonly timeoutMs: number;
  private readonly maxDryRunOutputBytes: number;
  private readonly maxCommandOutputBytes: number;

  constructor(runner: BranchMergeSvnRunner = new SvnRunner(), options: BranchMergeOptions = {}) {
    this.runner = runner;
    this.timeoutMs = configuredPositiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "Branch and merge timeout");
    this.maxDryRunOutputBytes = configuredOutputLimit(
      options.maxDryRunOutputBytes,
      DEFAULT_DRY_RUN_OUTPUT_BYTES,
      "Merge dry-run output limit",
    );
    this.maxCommandOutputBytes = configuredOutputLimit(
      options.maxCommandOutputBytes,
      DEFAULT_COMMAND_OUTPUT_BYTES,
      "Branch and merge command output limit",
    );
  }

  async prepareCopy(
    identityInput: RepositoryBrowserIdentity,
    request: BranchTagCopyRequest,
    execution: BranchMergeExecution = {},
  ): Promise<BranchTagCopyPlan> {
    const identity = validateIdentity(identityInput);
    assertCredentialScope(identity, execution.credentials);
    if (request.kind !== "branch" && request.kind !== "tag") {
      throw new Error("Copy kind must be branch or tag.");
    }
    const sourceUrl = normalizeContainedRepositoryUrl(identity.repositoryRoot, request.sourceUrl, "Branch or tag source URL");
    const targetUrl = normalizeContainedRepositoryUrl(identity.repositoryRoot, request.targetUrl, "Branch or tag target URL");
    if (repositoryUrlsEqual(sourceUrl, targetUrl)) throw new Error("Branch or tag source and target URLs must differ.");
    if (targetIsInsideSource(sourceUrl, targetUrl)) {
      throw new Error("Branch or tag target cannot be created inside its own source subtree.");
    }
    const targetParentUrl = parentRepositoryUrl(identity.repositoryRoot, targetUrl);
    const message = validateMessage(request.message);
    const requestedSourceRevision = parseRepositoryRevision(request.sourceRevision);

    const head = await this.readRemoteInfo(identity, identity.repositoryRoot, "HEAD", execution, "Repository root");
    const headRevision = head.revision;
    const sourceRevision = requestedSourceRevision === "HEAD" ? headRevision : requestedSourceRevision;
    if (sourceRevision > headRevision) {
      throw new Error(`Branch or tag source revision cannot exceed pinned HEAD r${headRevision}.`);
    }
    const source = await this.readRemoteInfo(identity, sourceUrl, sourceRevision, execution, "Branch or tag source");
    if (source.kind !== "dir") throw new Error("Branch or tag source must be a repository directory.");
    const targetParent = await this.readRemoteInfo(
      identity,
      targetParentUrl,
      headRevision,
      execution,
      "Branch or tag target parent",
    );
    if (targetParent.kind !== "dir") throw new Error("Branch or tag target parent must be a repository directory.");
    await this.assertRemoteTargetMissing(identity, targetUrl, headRevision, execution);

    const state = {
      kind: request.kind,
      repositoryRoot: identity.repositoryRoot,
      repositoryUuid: identity.repositoryUuid,
      headRevision,
      sourceRevision,
      sourceUrl,
      targetUrl,
      targetParentUrl,
      message,
      source,
      targetParent,
    } satisfies Omit<BranchTagCopyPlan, "stateToken">;
    return { ...state, stateToken: copyStateToken(state) };
  }

  /**
   * Executes an already approved plan. This host-neutral primitive deliberately
   * does not make an approval decision: the caller must re-prepare and compare
   * stateToken, then pass the plan through the server-owned preview confirmation path.
   */
  async executeCopy(
    plan: BranchTagCopyPlan,
    execution: BranchMergeExecution = {},
  ): Promise<BranchTagCopyResult> {
    assertCopyPlan(plan);
    const identity = validateIdentity({ repositoryRoot: plan.repositoryRoot, repositoryUuid: plan.repositoryUuid });
    assertCredentialScope(identity, execution.credentials);
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-copy-message-"));
    const { argv, result } = await (async () => {
      try {
        await chmod(temporaryDirectory, 0o700);
        const messageFile = path.join(temporaryDirectory, "message.txt");
        await writeFile(messageFile, plan.message, { encoding: "utf8", flag: "wx", mode: 0o600 });
        const copyArguments = buildBranchTagCopyArguments(plan, messageFile);
        const copyResult = await this.runner.run(
          copyArguments,
          runOptions(execution, this.timeoutMs, this.maxCommandOutputBytes, undefined, true),
        );
        return { argv: copyArguments, result: copyResult };
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    })();
    const target = await this.readRemoteInfo(identity, plan.targetUrl, "HEAD", execution, "Created branch or tag");
    if (target.kind !== "dir") throw new Error("Created branch or tag is not a repository directory.");
    const committedRevision = parseCommittedRevision(result.stdout);
    return {
      kind: plan.kind,
      sourceUrl: plan.sourceUrl,
      targetUrl: plan.targetUrl,
      sourceRevision: plan.sourceRevision,
      repositoryRevision: target.revision,
      ...(committedRevision === undefined ? {} : { committedRevision }),
      target,
      argv,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  async prepareMerge(
    identityInput: RepositoryBrowserIdentity,
    request: MergeRequest,
    execution: BranchMergeExecution = {},
  ): Promise<MergePlan> {
    const identity = validateIdentity(identityInput);
    assertCredentialScope(identity, execution.credentials);
    const sourceUrl = normalizeContainedRepositoryUrl(identity.repositoryRoot, request.sourceUrl, "Merge source URL");
    if (!request.targetPath || !path.isAbsolute(request.targetPath) || /[\0\r\n]/u.test(request.targetPath)) {
      throw new Error("Merge target must be an absolute working-copy path without control characters.");
    }
    const targetPath = path.resolve(request.targetPath);
    const head = await this.readRemoteInfo(identity, identity.repositoryRoot, "HEAD", execution, "Repository root");
    const headRevision = head.revision;
    const { startRevision, endRevision } = resolveMergeRange(request.revisionRange, headRevision);
    const source = await this.readRemoteInfo(identity, sourceUrl, headRevision, execution, "Merge source");
    if (source.kind !== "dir") throw new Error("Merge source must be a repository directory.");

    const localResult = await this.runner.run(
      ["info", "--xml", "--non-interactive", "--", toSvnPathArgument(targetPath)],
      runOptions(execution, this.timeoutMs, this.maxCommandOutputBytes, targetPath),
    );
    const workingCopy = parseInfoXml(localResult.stdout, targetPath);
    const localNode = parsePathInfoXml(localResult.stdout);
    if (localNode.kind !== "dir") throw new Error("Merge target must be a versioned working-copy directory.");
    if (!repositoryUrlsEqual(identity.repositoryRoot, workingCopy.repositoryRoot)) {
      throw new Error("Merge target belongs to a different repository root.");
    }
    if (identity.repositoryUuid !== workingCopy.repositoryUuid) {
      throw new Error("Merge target belongs to a different repository UUID.");
    }
    if (!repositoryUrlIsWithinRoot(identity.repositoryRoot, workingCopy.repositoryUrl)) {
      throw new Error("Merge target URL is outside the active repository root.");
    }
    if (!isNativePathInside(workingCopy.workingCopyRoot, targetPath)) {
      throw new Error("Merge target is outside the reported working-copy root.");
    }
    const targetUrl = normalizeContainedRepositoryUrl(identity.repositoryRoot, workingCopy.repositoryUrl, "Merge target URL");
    if (repositoryUrlsEqual(sourceUrl, targetUrl)) {
      throw new Error("Merge source and working-copy target URL must differ.");
    }
    const target: WorkingCopyMergeTargetSnapshot = {
      kind: "dir",
      url: targetUrl,
      repositoryRoot: normalizeRepositoryRootUrl(workingCopy.repositoryRoot),
      repositoryUuid: workingCopy.repositoryUuid,
      revision: localNode.revision,
      absolutePath: targetPath,
      workingCopyRoot: path.resolve(workingCopy.workingCopyRoot),
    };
    const state = {
      repositoryRoot: identity.repositoryRoot,
      repositoryUuid: identity.repositoryUuid,
      headRevision,
      sourceUrl,
      targetPath,
      targetWorkingCopyRoot: target.workingCopyRoot,
      startRevision,
      endRevision,
      source,
      target,
    } satisfies Omit<MergePlan, "stateToken">;
    return { ...state, stateToken: mergeStateToken(state) };
  }

  dryRunMerge(plan: MergePlan, execution: BranchMergeExecution = {}): Promise<MergeRunResult> {
    return this.runMerge(plan, true, execution);
  }

  /**
   * Executes an already approved merge plan. The caller owns scope policy,
   * working-copy fingerprint revalidation, one-time preview consumption, and
   * the confirmation path; this method only enforces the immutable plan shape.
   */
  executeMerge(plan: MergePlan, execution: BranchMergeExecution = {}): Promise<MergeRunResult> {
    return this.runMerge(plan, false, execution);
  }

  private async runMerge(
    plan: MergePlan,
    dryRun: boolean,
    execution: BranchMergeExecution,
  ): Promise<MergeRunResult> {
    assertMergePlan(plan);
    const identity = validateIdentity({ repositoryRoot: plan.repositoryRoot, repositoryUuid: plan.repositoryUuid });
    assertCredentialScope(identity, execution.credentials);
    const argv = buildMergeArguments(plan, dryRun);
    const result = await this.runner.run(
      argv,
      {
        ...runOptions(
          execution,
          this.timeoutMs,
          dryRun ? this.maxDryRunOutputBytes : this.maxCommandOutputBytes,
          plan.targetPath,
          !dryRun,
        ),
        outputEncoding: "native",
      },
    );
    const output = `${result.stdout}\0${result.stderr}`;
    return {
      dryRun,
      planStateToken: plan.stateToken,
      argv,
      stdout: result.stdout,
      stderr: result.stderr,
      outputBytes: Buffer.byteLength(result.stdout, "utf8") + Buffer.byteLength(result.stderr, "utf8"),
      outputSha256: createHash("sha256").update(output).digest("hex"),
      conflicted: mergeOutputHasConflict(`${result.stdout}\n${result.stderr}`),
    };
  }

  private async readRemoteInfo(
    identity: RepositoryBrowserIdentity,
    url: string,
    revision: number | "HEAD",
    execution: BranchMergeExecution,
    label: string,
  ): Promise<RepositoryNodeSnapshot> {
    const result = await this.runner.run(
      [
        "info",
        "--xml",
        "--revision",
        String(revision),
        "--non-interactive",
        "--",
        formatPegTarget(url, revision),
      ],
      runOptions(execution, this.timeoutMs, this.maxCommandOutputBytes),
    );
    return assertRemoteInfo(identity, parseRepositoryBrowserInfoXml(result.stdout), url, label);
  }

  private async assertRemoteTargetMissing(
    identity: RepositoryBrowserIdentity,
    targetUrl: string,
    headRevision: number,
    execution: BranchMergeExecution,
  ): Promise<void> {
    try {
      await this.readRemoteInfo(identity, targetUrl, headRevision, execution, "Branch or tag target");
    } catch (error) {
      if (missingRepositoryNode(error)) return;
      throw error;
    }
    throw new Error("Branch or tag target already exists at pinned HEAD.");
  }
}
