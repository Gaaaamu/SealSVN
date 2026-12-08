import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { buildChangedPathsTree } from "./tree.js";
import { MAX_DIFF_COMMAND_OUTPUT_BYTES, parseUnifiedDiff } from "./diff.js";
import { MAX_LOG_COMMAND_OUTPUT_BYTES } from "./log-limits.js";
import { isNativePathInside, resolvePathWithin, toRelativeDisplayPath, toSvnPathArgument } from "./path-security.js";
import { SvnRunner, type SvnRunnerClient, type SvnRunResult } from "./svn-runner.js";
import {
  applyStatusPathKinds,
  parseConflictStatusXml,
  parseExternalPathsXml,
  parseInfoXml,
  parseLogXml,
  parsePropertyValuesXml,
  parseRepositoryStatusXml,
  parseStatusPathKindsXml,
  parseConflictArtifactPathsXml,
  applyConflictArtifacts,
  parseStatusXml,
  statusHash,
} from "./xml.js";
import { runDynamicOwnerQueue } from "./dynamic-owner-queue.js";
import { compareCaseInsensitiveText } from "./text-sort.js";
import { compileDeclaredOperationPlan } from "./operation-consequences.js";
import { RecoveryStore, type RecoveryReconciliation } from "./recovery-store.js";
import { listLocalDirectory, type LocalPathListing } from "./local-path-browser.js";
import type { OperationOutcome, OperationPlan, OperationRiskFactor } from "../../shared/operation-plan.js";
import {
  assertRefreshOverviewXmlWithinLimits,
  assertStatusResultWithinLimits,
  mapWithConcurrencyLimit,
  MAX_REPOSITORY_EXTERNAL_OWNERS,
  MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
  MAX_STATUS_COMMAND_OUTPUT_BYTES,
  MAX_EXPANDED_STATUS_ITEMS,
  MAX_STATUS_RESULT_ITEMS,
} from "./status-limits.js";
import { invalidateLocalStatusScans, runLocalStatusScan, runTargetedStatusScan } from "./local-status-scan.js";
import {
  canonicalOperationPresentation,
  createOperationPresentation,
  presentationDetails,
} from "../../shared/operation-presentation.js";
import {
  RepositoryBrowser,
  type RepositoryBrowseRequest,
  type RepositoryFilePreview,
  type RepositoryListing,
} from "./repository-browser.js";
import { repositoryUrlsEqual } from "./repository-url.js";
import { BranchMergeOperations } from "./branch-merge.js";
import {
  SvnInspectionTools,
  type BlameRequest,
  type BlameResult,
  type PatchExportResult,
  type SvnPropertyTarget,
} from "./inspection-tools.js";
import type { SvnCredentials } from "./credentials.js";
import { detectSvnEnvironment, type SvnEnvironment } from "./svn-environment.js";
import {
  enumerateUnversionedDescendants,
  readSvnClientGlobalIgnores,
  splitSvnGlobalIgnoreProperties,
  UnversionedExpansionLimitError,
} from "./unversioned-tree.js";
import type {
  AddPreview,
  CommitPreview,
  ConflictDocument,
  ConflictEditRequest,
  ConflictInventory,
  ConflictOwner,
  ConflictScanIssue,
  ConflictTarget,
  FileDiff,
  LogEntry,
  LogPage,
  OperationPreview,
  OperationRequest,
  RecoveryOverview,
  RecoveryRecordSummary,
  RepositoryStatusOptions,
  RepositoryStatusSnapshot,
  RefreshOverview,
  RefreshOverviewIssue,
  StatusItem,
  StatusSnapshot,
  WriteApprovalRequest,
  WritePreviewCategory,
  WorkingCopyInfo,
} from "./types.js";
import {
  canonicalPolicyPath,
  chunkCommandPaths,
  cleanRelativePaths,
  MAX_EXACT_OPERATION_TARGETS,
  nativePathKey,
  nativePathsEqual,
  normalizeExecution,
  pathsOverlap,
  PREVIEW_TTL_MS,
  quietExecution,
  repositorySessionIdentity,
  requireSelectedItems,
  runnerOptions,
  runPathOperation,
  sameCredentialRepository,
  statusRunnerOptions,
  type RepositorySessionIdentity,
  type SvnExecutionInput,
  type SvnExecutionOptions,
} from "./operations/shared.js";
import type {
  InternalConflictInventory,
  InternalConflictTarget,
  OperationContext,
  StoredAddPreview,
  StoredCommitPreview,
  StoredConflictPreview,
  StoredOperationPreview,
} from "./operations/context.js";
import { hasOperationScope } from "./operations/context.js";
import {
  assertSameWorkingCopy,
  resolveOperationPaths,
} from "./operations/working-copy-state.js";
import { executeCheckout, previewCheckout } from "./operations/checkout.js";
import { discoverCheckedOutExternals, executeUpdate, previewUpdate } from "./operations/update.js";
import { executeSwitch, previewSwitch } from "./operations/switch.js";
import { executeRelocate, previewRelocate } from "./operations/relocate.js";
import { executeCleanup, previewCleanup } from "./operations/cleanup.js";
import { executeResolve, previewResolve } from "./operations/resolve.js";
import { executeDelete, previewDelete } from "./operations/delete.js";
import { executeMove, previewMove } from "./operations/move.js";
import { executeLock, normalizeLockMessage, previewLock } from "./operations/lock.js";
import { executeBranchTag, previewBranchTag } from "./operations/branch-tag.js";
import { executeMerge, previewMerge } from "./operations/merge.js";
import { executeProperty, previewProperty } from "./operations/property.js";
import { executePatch, previewPatch } from "./operations/patch.js";
import { executeRecoveryRestore, previewRecoveryRestore, readRecoveryRestorePlan } from "./operations/restore.js";
import { executeRevert, previewRevert } from "./operations/revert.js";
import { executeIgnore, previewIgnore } from "./operations/ignore.js";
import { executeCommit, previewCommit } from "./operations/commit.js";
import { executeAdd, previewAdd, previewAddExact } from "./operations/add.js";
import {
  conflictSnapshot,
  conflictTargetStateToken,
  MAX_CONFLICT_TARGETS,
  ownerStillReportsConflict,
  locateConflictTargets,
  scanConflictInventory,
} from "./operations/conflict-inventory.js";
import { executeConflictEdit, previewConflictEdit } from "./operations/conflict-edit.js";

export {
  OperationPostflightError,
  type CompletedOperationBeforePostflight,
  type RepositorySessionIdentity,
  type SvnExecutionOptions,
  type SvnExecutionProgress,
} from "./operations/shared.js";
export {
  CONFLICT_RESOLUTION_CHOICE_SET,
  CONFLICT_RESOLUTION_CHOICES,
  isConflictResolutionChoice,
} from "./operations/resolve.js";
export { mergeDryRunNotifications } from "./operations/merge.js";

const MAX_STORED_OPERATION_PREVIEWS = 64;
const MAX_STORED_OPERATION_PREVIEW_BYTES = 32 * 1024 * 1024;
const REFRESH_OVERVIEW_EXTERNAL_CONCURRENCY = 4;

export interface SvnServiceOptions {
  /**
   * Optional host policy. Production code never assumes a particular project;
   * hosts may mark any local roots read-only for their own session or QA needs.
   */
  readOnlyRoots?: readonly string[];
  /**
   * where the independent recovery copies live. Omitting it disables
   * protected discard, and a revert then proceeds exactly as it did before
   * the production host always passes the store.
   */
  recoveryStore?: RecoveryStore;
}


/**
 * The result of an executed write with its measured per-target outcome.
 *
 * The union members keep their own shape, and each one may additionally carry
 * the outcome measured for it. Declaring this explicitly is what keeps a caller
 * able to read `result.outcome` and `result.kind` without a cast; the inferred
 * union from the method body loses the discriminant once it grows this large.
 */
export type SvnOperationExecutionResult<Result> = Result extends unknown
  ? Result extends { outcome: OperationOutcome } ? Result : Result & { outcome?: OperationOutcome }
  : never;

function assertPositiveSafeRevision(revision: number, label = "Revision"): void {
  if (!Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
}


function configuredReadOnlyRoots(): string[] {
  return (process.env.SVN_TREE_WORKBENCH_READ_ONLY_ROOTS ?? "")
    .split(path.delimiter)
    .map((value) => value.trim())
    .filter(Boolean);
}

// Each inherited svn:global-ignores lookup is a separate svn.exe process.
const GLOBAL_IGNORE_LOOKUP_CONCURRENCY = 4;

export interface StatusOptions {
  /** `false` skips walking unversioned directories (commit acts on versioned nodes only). */
  expandUnversioned?: boolean;
  /**
   * Absolute folders the user does not follow in the Changes view. Their
   * changes are left out and the unversioned walk never enters them. Only the
   * Changes view passes this; operations and Agent tools see the full status.
   */
  unfollowedPaths?: readonly string[];
  /**
   * Scope-relative paths the caller reads, and nothing else: only these, their
   * subtrees and their ancestors are scanned instead of the whole scope. Items
   * outside them may be missing from the snapshot.
   */
  targets?: readonly string[];
  /** How deep each of `targets` is read; omitted, its whole subtree. */
  targetDepth?: "empty" | "immediates";
}

/** Lets a caller see parts of a Refresh before the whole overview is ready. */
export interface RefreshOverviewProgress {
  /** The primary local snapshot, before conflicts and the remote scan finish. */
  onLocal?: (snapshot: StatusSnapshot) => void;
  /** The conflict inventory of every owner's local scan, before the remote scan finishes. */
  onConflicts?: (conflicts: ConflictInventory) => void;
}

/**
 * The Incoming scan. Without `--verbose` SVN lists only what changed on
 * either side or carries a lock, which is all Incoming shows; listing every
 * clean file made a large working copy slow and hit the XML safety limits.
 */
function repositoryStatusArgs(scopePath: string): string[] {
  return ["status", "--xml", "--show-updates", "--ignore-externals", "--non-interactive", "--", toSvnPathArgument(scopePath)];
}

/** Runs at most `limit` tasks at once, in the order they were requested. */
function concurrencyLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (task) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

function settle<T>(pending: Promise<T>): Promise<PromiseSettledResult<T>> {
  return pending.then(
    (value) => ({ status: "fulfilled", value }),
    (reason: unknown) => ({ status: "rejected", reason }),
  );
}

function unfollowedPredicate(paths: readonly string[] | undefined): (absolutePath: string) => boolean {
  if (!paths?.length) return () => false;
  return (absolutePath) => paths.some((folder) => isNativePathInside(folder, absolutePath));
}

function withoutUnfollowed(snapshot: StatusSnapshot, isUnfollowed: (absolutePath: string) => boolean): StatusSnapshot {
  const items = snapshot.items.filter((item) => !isUnfollowed(item.absolutePath));
  if (items.length === snapshot.items.length) return snapshot;
  return { ...snapshot, items, hash: statusHash(items) };
}


export class SvnService {
  readonly runner: SvnRunnerClient;
  private readonly readOnlyRoots: string[];
  private readonly recoveryStore: RecoveryStore | undefined;
  private recoveryReconciliation: Promise<Map<string, RecoveryReconciliation>> | undefined;
  private readonly commitPreviews = new Map<string, StoredCommitPreview>();
  private readonly intentRevisions = new Map<string, number>();
  private readonly addPreviews = new Map<string, StoredAddPreview>();
  private readonly conflictPreviews = new Map<string, StoredConflictPreview>();
  private readonly operationPreviews = new Map<string, StoredOperationPreview>();
  private readonly activeWrites = new Set<string>();
  private readonly repositoryBrowser: RepositoryBrowser;
  private readonly branchMerge: BranchMergeOperations;
  private readonly inspectionTools: SvnInspectionTools;
  private readonly operations: OperationContext;

  constructor(runner: SvnRunnerClient = new SvnRunner(), options: SvnServiceOptions = {}) {
    this.runner = runner;
    this.repositoryBrowser = new RepositoryBrowser(runner);
    this.branchMerge = new BranchMergeOperations(runner);
    this.inspectionTools = new SvnInspectionTools(runner);
    this.readOnlyRoots = [...new Set((options.readOnlyRoots ?? configuredReadOnlyRoots()).flatMap((root) => [
      nativePathKey(root),
      nativePathKey(canonicalPolicyPath(root)),
    ]))];
    this.recoveryStore = options.recoveryStore;
    this.operations = this.createOperationContext();
  }

  /**
   * The capabilities the per-operation modules share with the service. Each
   * member forwards at call time, so policy, locking, and preview storage stay
   * owned by this instance.
   */
  private createOperationContext(): OperationContext {
    const service = this;
    return {
      get runner() { return service.runner; },
      get inspectionTools() { return service.inspectionTools; },
      get branchMerge() { return service.branchMerge; },
      get recoveryStore() { return service.recoveryStore; },
      get commitPreviews() { return service.commitPreviews; },
      get addPreviews() { return service.addPreviews; },
      get conflictPreviews() { return service.conflictPreviews; },
      info: (...args) => this.info(...args),
      status: (...args) => this.status(...args),
      isPathWriteProtected: (candidate) => this.isPathWriteProtected(candidate),
      assertWriteAllowed: (...args) => this.assertWriteAllowed(...args),
      assertRepositorySessionIdentity: (...args) => this.assertRepositorySessionIdentity(...args),
      withResourceWrite: <T>(sessionId: string, resourcePath: string, action: () => Promise<T>) =>
        this.withResourceWrite(sessionId, resourcePath, action),
      storeOperationPreview: (preview) => this.storeOperationPreview(preview),
      allocateIntentRevision: (sessionId) => {
        const intentRevision = (this.intentRevisions.get(sessionId) ?? 0) + 1;
        this.intentRevisions.set(sessionId, intentRevision);
        return intentRevision;
      },
      runPathOperation: (...args) => this.runPathOperation(...args),
      scanConflictInventory: (...args) => this.scanConflictInventory(...args),
      locateConflictTargets: (...args) => this.locateConflictTargets(...args),
      conflictTargetStateToken: (...args) => this.conflictTargetStateToken(...args),
      ownerStillReportsConflict: (...args) => this.ownerStillReportsConflict(...args),
      discoverCheckedOutExternals: (...args) => this.discoverCheckedOutExternals(...args),
    };
  }

  /** the independent recovery copies this service can read and restore. */
  get recovery(): RecoveryStore | undefined {
    return this.recoveryStore;
  }

  /**
   * checks every stored recovery record against the disk once per
   * process. The manifest is an index, not evidence — a record only counts as
   * usable when its blobs still hash to what it recorded, and an interrupted
   * lifecycle is reported as such instead of being presented as a backup.
   */
  async reconcileRecoveryRecords(): Promise<Map<string, RecoveryReconciliation>> {
    if (!this.recoveryStore) return new Map();
    if (!this.recoveryReconciliation) {
      this.recoveryReconciliation = this.recoveryStore.reconcileAll().catch(() => new Map());
    }
    return this.recoveryReconciliation;
  }

  /**
   * the stored copies as the interface may see them.
   *
   * The startup check runs first, so a record whose copy was interrupted or
   * whose bytes no longer match is reported as such rather than being offered
   * as restorable. Absolute paths and the owning session stay server-side.
   */
  async recoveryOverview(): Promise<RecoveryOverview> {
    const store = this.recoveryStore;
    if (!store) {
      return {
        directory: "",
        usedBytes: 0,
        limitBytes: undefined,
        reclaimableBytes: 0,
        recordCount: 0,
        protectedCount: 0,
        records: [],
      };
    }
    await this.reconcileRecoveryRecords();
    const usage = await store.usage();
    const records = await store.list();
    const summaries: RecoveryRecordSummary[] = [];
    for (const record of records) {
      const bytes = record.targets.reduce((total, target) => total + (target.byteLength ?? 0), 0);
      const verdicts = await this.info(record.scopePath)
        .then((info) => readRecoveryRestorePlan(this.operations, record, info))
        .catch(() => ({ restorable: false }));
      summaries.push({
        id: record.id,
        operationKind: record.operationKind,
        planId: record.planId,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        state: record.state,
        reconciled: record.reconciled,
        scopePath: record.scopePath,
        bytes,
        // A restore is offered only when the record finished cleanly and every
        // captured target still holds exactly what the write produced.
        restorable: record.state === "recovered" && verdicts.restorable,
        targets: record.targets.map((target) => ({
          path: target.path,
          state: target.state,
          byteLength: target.byteLength,
          sha256: target.sha256,
          captureMode: target.captureMode,
          properties: Object.keys(target.properties),
          ...(target.failedReason === undefined ? {} : { failedReason: target.failedReason }),
        })),
      });
    }
    return {
      directory: usage.directory,
      usedBytes: usage.usedBytes,
      limitBytes: usage.limitBytes,
      reclaimableBytes: usage.reclaimableBytes,
      recordCount: usage.recordCount,
      protectedCount: usage.protectedCount,
      records: summaries,
    };
  }

  private async expandUnversionedDirectories(
    snapshot: StatusSnapshot,
    execution: SvnExecutionOptions = {},
    isUnfollowed: (absolutePath: string) => boolean = () => false,
  ): Promise<StatusSnapshot> {
    const roots = snapshot.items.filter((item) => item.itemStatus === "unversioned" && item.isDirectory);
    if (roots.length === 0) return snapshot;
    const clientPatterns = await readSvnClientGlobalIgnores();
    // One inherited-ignores lookup per distinct parent, run in parallel: these
    // are independent local reads and used to dominate every status call.
    const parentPaths = [...new Set(roots.map((root) => path.dirname(root.absolutePath)))];
    const inheritedResults = await mapWithConcurrencyLimit(
      parentPaths,
      GLOBAL_IGNORE_LOOKUP_CONCURRENCY,
      async (parentPath) => {
        try {
          const result = await this.runner.run(
            [
              "propget",
              "svn:global-ignores",
              "--show-inherited-props",
              "--xml",
              "--non-interactive",
              "--",
              toSvnPathArgument(parentPath),
            ],
            runnerOptions(quietExecution(execution), {
              cwd: snapshot.info.scopePath,
              timeoutMs: 30_000,
              maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
            }),
          );
          return { patterns: splitSvnGlobalIgnoreProperties(parsePropertyValuesXml(result.stdout, "svn:global-ignores")) };
        } catch (error) {
          if (execution.signal?.aborted) throw error;
          return { error };
        }
      },
    );
    const parentPatterns = new Map(parentPaths.map((parentPath, index) => [parentPath, inheritedResults[index]!]));
    const descendants: StatusItem[] = [];
    const expansionIssues = [...(snapshot.unversionedExpansionIssues ?? [])];
    for (const root of roots) {
      try {
        const inherited = parentPatterns.get(path.dirname(root.absolutePath))!;
        if ("error" in inherited) throw inherited.error;
        const patterns = [...new Set([...clientPatterns, ...inherited.patterns])];
        descendants.push(...await enumerateUnversionedDescendants(
          root,
          snapshot.info,
          patterns,
          MAX_EXPANDED_STATUS_ITEMS - snapshot.items.length - descendants.length,
          isUnfollowed,
        ));
      } catch (error) {
        if (execution.signal?.aborted) throw error;
        expansionIssues.push({
          path: root.path,
          reason: error instanceof UnversionedExpansionLimitError ? "limit" : "read-failed",
        });
      }
    }
    if (descendants.length === 0 && expansionIssues.length === 0) return snapshot;
    const byPath = new Map(snapshot.items.map((item) => [item.path, item]));
    for (const item of descendants) if (!byPath.has(item.path)) byPath.set(item.path, item);
    const items = [...byPath.values()].sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
    assertStatusResultWithinLimits(items.length, "SVN status result", MAX_EXPANDED_STATUS_ITEMS);
    return {
      ...snapshot,
      items,
      hash: statusHash(items),
      ...(expansionIssues.length > 0 ? { unversionedExpansionIssues: expansionIssues } : {}),
    };
  }

  isPathWriteProtected(candidate: string): boolean {
    const candidates = [nativePathKey(candidate), nativePathKey(canonicalPolicyPath(candidate))];
    return this.readOnlyRoots.some((protectedRoot) => candidates.some((candidatePath) => pathsOverlap(protectedRoot, candidatePath)));
  }

  isWorkingCopyWriteProtected(info: WorkingCopyInfo): boolean {
    return this.isPathWriteProtected(info.workingCopyRoot) || this.isPathWriteProtected(info.scopePath);
  }

  private assertWriteAllowed(info: WorkingCopyInfo, targets: readonly string[] = []): void {
    if (this.isWorkingCopyWriteProtected(info) || targets.some((target) => this.isPathWriteProtected(target))) {
      throw new Error("This working copy is protected as read-only by SVN Tree Workbench.");
    }
  }

  async validateCheckoutBase(basePathInput: string): Promise<string> {
    if (!basePathInput || /[\0\r\n]/.test(basePathInput)) throw new Error("Checkout base path is required.");
    const basePath = path.resolve(basePathInput);
    const details = await stat(basePath);
    if (!details.isDirectory()) throw new Error("Checkout base path must be an existing directory.");
    return realpath(basePath);
  }

  async checkoutBaseForWorkingCopy(info: WorkingCopyInfo): Promise<string> {
    return this.validateCheckoutBase(path.dirname(info.workingCopyRoot));
  }

  private async canonicalWriteResource(resourcePath: string): Promise<string> {
    const resolved = path.resolve(resourcePath);
    let canonical: string;
    try {
      canonical = await realpath(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      canonical = path.join(await realpath(path.dirname(resolved)), path.basename(resolved));
    }
    return process.platform === "win32" ? canonical.toLocaleLowerCase("en-US") : canonical;
  }

  private async withResourceWrite<T>(sessionId: string, resourcePath: string, action: () => Promise<T>): Promise<T> {
    const resourceKey = await this.canonicalWriteResource(resourcePath);
    if ([...this.activeWrites].some((activePath) => pathsOverlap(activePath, resourceKey))) {
      throw new Error("Another SVN write operation is already running for this working copy or an overlapping destination.");
    }
    this.activeWrites.add(resourceKey);
    invalidateLocalStatusScans();
    try {
      return await action();
    } finally {
      invalidateLocalStatusScans();
      this.activeWrites.delete(resourceKey);
      this.clearSessionPreviews(sessionId);
    }
  }

  /**
   * one directory level of the active working copy, for choosing a
   * path that the change list cannot show because SVN reports it as clean.
   *
   * It is read-only and on-demand, and it grants nothing: the paths it returns
   * are re-resolved and re-validated by whichever write operation is approved
   * later. `/api/local-paths` wraps it for the picker.
   */
  async listLocalPaths(
    scopePath: string,
    relativePath: string,
    execution: SvnExecutionOptions = {},
    knownInfo?: WorkingCopyInfo,
  ): Promise<LocalPathListing> {
    // One level is listed, so the folder is read at depth immediates instead
    // of scanning the whole scope.
    const snapshot = await this.status(
      scopePath,
      quietExecution(execution),
      knownInfo === undefined ? undefined : repositorySessionIdentity(knownInfo),
      { targets: [relativePath.trim() || "."], targetDepth: "immediates" },
    );
    const unversionedPaths = new Set<string>();
    const changedPaths = new Set<string>();
    for (const item of snapshot.items) {
      if (item.itemStatus === "unversioned") unversionedPaths.add(item.path);
      else changedPaths.add(item.path);
    }
    // Ignored paths are deliberately not separated here. `svn status` reports
    // them as unversioned unless the client config ignores them, and the
    // workbench does not read that config: a path it cannot prove is ignored is
    // reported as "not under version control", which is true and actionable.
    return listLocalDirectory({
      info: snapshot.info,
      relativePath,
      unversionedPaths,
      changedPaths,
    });
  }

  private clearSessionPreviews(sessionId: string): void {
    for (const [id, preview] of this.commitPreviews) if (preview.sessionId === sessionId) this.commitPreviews.delete(id);
    for (const [id, preview] of this.addPreviews) if (preview.sessionId === sessionId) this.addPreviews.delete(id);
    for (const [id, preview] of this.conflictPreviews) {
      if (preview.sessionId !== sessionId) continue;
      preview.resultBytes.fill(0);
      preview.approvalReviewBytes.fill(0);
      this.conflictPreviews.delete(id);
    }
    for (const [id, preview] of this.operationPreviews) {
      if (preview.sessionId !== sessionId) continue;
      this.disposeOperationPreview(preview);
      this.operationPreviews.delete(id);
    }
  }

  private disposeOperationPreview(preview: StoredOperationPreview): void {
    preview.propertyBytes?.fill(0);
    preview.patchBytes?.fill(0);
  }

  writeApprovalRequest(sessionId: string, previewId: string, category: WritePreviewCategory): WriteApprovalRequest {
    const ensureActive = <T extends { sessionId: string; expiresAt: string }>(
      preview: T | undefined,
      discardExpired?: () => void,
    ): T => {
      if (!preview || preview.sessionId !== sessionId) throw new Error("SVN write preview is invalid or belongs to another session.");
      if (Date.parse(preview.expiresAt) <= Date.now()) {
        discardExpired?.();
        throw new Error("SVN write preview expired; review the operation again.");
      }
      return preview;
    };
    const createRequest = (
      input: Omit<WriteApprovalRequest, "sessionId" | "previewId" | "operationDigest">,
    ): WriteApprovalRequest => {
      const presentation = input.presentation ?? createOperationPresentation(
        input.kind,
        input.title,
        input.description,
        input.details,
        input.warnings,
      );
      const canonical = JSON.stringify({
        sessionId,
        previewId,
        expiresAt: input.expiresAt,
        category: input.category,
        kind: input.kind,
        paths: input.paths,
        presentation: canonicalOperationPresentation(presentation),
      });
      return {
        sessionId,
        previewId,
        operationDigest: createHash("sha256").update(canonical).digest("hex"),
        ...input,
        details: presentationDetails(presentation),
        presentation,
      };
    };
    if (category === "commit") {
      const preview = ensureActive(
        this.commitPreviews.get(previewId),
        () => this.commitPreviews.delete(previewId),
      );
      return createRequest({
        expiresAt: preview.expiresAt,
        category,
        kind: "commit",
        title: "Approve SVN Commit",
        description: "Commit these exact versioned paths using the reviewed message.",
        paths: [...preview.paths],
        details: [
          { label: "Working copy scope", value: preview.scopePath },
          { label: "Commit message", value: preview.message },
        ],
        warnings: [],
      });
    }
    if (category === "add") {
      const preview = ensureActive(
        this.addPreviews.get(previewId),
        () => this.addPreviews.delete(previewId),
      );
      return createRequest({
        expiresAt: preview.expiresAt,
        category,
        kind: "add",
        title: "Approve Add to SVN",
        description: "Schedule these exact unversioned paths for addition to the working copy.",
        paths: [...preview.paths],
        details: [{ label: "Working copy scope", value: preview.scopePath }],
        warnings: ["This does not commit the paths automatically."],
      });
    }
    if (category === "conflict") {
      const stored = this.conflictPreviews.get(previewId);
      if (stored && Date.parse(stored.expiresAt) <= Date.now()) {
        stored.resultBytes.fill(0);
        stored.approvalReviewBytes.fill(0);
        this.conflictPreviews.delete(previewId);
        throw new Error("SVN write preview expired; review the operation again.");
      }
      const preview = ensureActive(stored);
      return createRequest({
        expiresAt: preview.expiresAt,
        category,
        kind: "conflict-edit",
        title: preview.title,
        description: preview.description,
        paths: [...preview.paths],
        details: [
          { label: "Primary working copy scope", value: preview.scopePath },
          { label: "Conflict owner scope", value: preview.ownerScopePath },
          { label: "Canonical working copy root", value: preview.canonicalWorkingCopyRoot },
          { label: "Canonical absolute victim", value: preview.canonicalVictimPath },
          ...preview.details.map((detail) => ({ ...detail })),
          { label: "Exact working-to-result review", value: preview.approvalReviewBytes.toString("utf8") },
        ],
        warnings: [...preview.warnings],
        presentation: createOperationPresentation(
          "conflict-edit",
          preview.title,
          preview.description,
          [
            { label: "Primary working copy scope", value: preview.scopePath },
            { label: "Conflict owner scope", value: preview.ownerScopePath },
            { label: "Canonical working copy root", value: preview.canonicalWorkingCopyRoot },
            { label: "Canonical absolute victim", value: preview.canonicalVictimPath },
            ...preview.details.map((detail) => ({ ...detail })),
            { label: "Exact working-to-result review", value: preview.approvalReviewBytes.toString("utf8") },
          ],
          preview.warnings,
          preview.mode,
        ),
      });
    }
    const preview = ensureActive(this.operationPreviews.get(previewId));
    return createRequest({
      expiresAt: preview.expiresAt,
      category,
      kind: preview.kind,
      title: preview.title,
      description: preview.description,
      paths: [...preview.paths],
      details: preview.details.map((detail) => ({ ...detail })),
      warnings: [...preview.warnings],
    });
  }

  discardWritePreview(sessionId: string, previewId: string): void {
    const discard = <T extends { sessionId: string }>(previews: Map<string, T>) => {
      const preview = previews.get(previewId);
      if (preview?.sessionId === sessionId) previews.delete(previewId);
    };
    discard(this.commitPreviews);
    discard(this.addPreviews);
    const conflictPreview = this.conflictPreviews.get(previewId);
    if (conflictPreview?.sessionId === sessionId) {
      conflictPreview.resultBytes.fill(0);
      conflictPreview.approvalReviewBytes.fill(0);
      this.conflictPreviews.delete(previewId);
    }
    const operationPreview = this.operationPreviews.get(previewId);
    if (operationPreview?.sessionId === sessionId) {
      this.disposeOperationPreview(operationPreview);
      this.operationPreviews.delete(previewId);
    }
  }

  operationCredentialRepositoryRoot(sessionId: string, previewId: string): string | undefined {
    const preview = this.operationPreviews.get(previewId);
    if (!preview || preview.sessionId !== sessionId || Date.parse(preview.expiresAt) <= Date.now()) return undefined;
    return preview.request.kind === "relocate" ? preview.request.toRepositoryRoot : undefined;
  }

  async health(): Promise<{ svnExecutable: string; svnVersion: string }> {
    const result = await this.runner.run(["--version", "--quiet"], { timeoutMs: 10_000, maxOutputBytes: 1024 * 1024 });
    return { svnExecutable: this.runner.executable, svnVersion: result.stdout.trim() };
  }

  environment(): Promise<SvnEnvironment> {
    return detectSvnEnvironment(this.runner);
  }

  async info(scopeReference: string, signal?: AbortSignal, credentials?: SvnCredentials): Promise<WorkingCopyInfo> {
    const scopePath = path.resolve(scopeReference);
    const scopeDetails = await stat(scopePath).catch(() => undefined);
    const commandCwd = scopeDetails?.isDirectory() ? scopePath : path.dirname(scopePath);
    const result = await this.runner.run(
      ["info", "--xml", "--non-interactive", "--", toSvnPathArgument(scopePath)],
      {
        cwd: commandCwd,
        timeoutMs: 30_000,
        maxOutputBytes: MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
        ...(signal ? { signal } : {}),
        ...(credentials ? { credentials } : {}),
      },
    );
    const info = parseInfoXml(result.stdout, scopePath);
    if (!isNativePathInside(info.workingCopyRoot, info.scopePath)) {
      throw new Error("svn info returned a scope outside its working-copy root.");
    }
    await resolvePathWithin(info.scopePath, info.scopePath, info.workingCopyRoot);
    return info;
  }

  /**
   * Local changes of the scope. `--verbose` is deliberately not used: it lists
   * every clean versioned node, which `parseStatusXml` discards anyway, and on
   * a large working copy it costs more to transfer and parse than the scan.
   *
   * `expandUnversioned: false` skips walking unversioned directories for
   * callers that only act on versioned nodes (commit), where the walk and its
   * ignore lookups are pure overhead.
   */
  async status(
    scopeReference: string,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
    options: StatusOptions = {},
  ): Promise<StatusSnapshot> {
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    let snapshot = options.targets
      ? await this.targetedStatusSnapshot(info, options.targets, options.targetDepth, execution)
      : undefined;
    if (!snapshot) {
      const result = await runLocalStatusScan(this.runner, info.scopePath, {
        cwd: info.scopePath,
        ...(execution.signal ? { signal: execution.signal } : {}),
      });
      snapshot = await parseStatusXml(result.stdout, info);
    }
    snapshot = await this.withVersionedPathKinds(snapshot, info, execution);
    snapshot = await this.annotateConflictArtifacts(snapshot, execution);
    const isUnfollowed = unfollowedPredicate(options.unfollowedPaths);
    snapshot = withoutUnfollowed(snapshot, isUnfollowed);
    return options.expandUnversioned === false ? snapshot : this.expandUnversionedDirectories(snapshot, execution, isUnfollowed);
  }

  /**
   * A deleted, missing or conflicted item may not be on disk to stat; SVN
   * says whether it is a directory. Every status path (Refresh included)
   * applies this, so a deleted folder is never shown as a file.
   */
  private async withVersionedPathKinds(
    snapshot: StatusSnapshot,
    info: WorkingCopyInfo,
    execution: SvnExecutionOptions,
  ): Promise<StatusSnapshot> {
    const unresolvedKinds = snapshot.items
      .filter((item) => item.isVersioned && !item.isDirectory && ["deleted", "missing", "conflicted"].includes(item.itemStatus))
      .map((item) => item.absolutePath);
    if (unresolvedKinds.length > 0) {
      const kinds = new Map<string, boolean>();
      for (const chunk of chunkCommandPaths(unresolvedKinds)) {
        const kindResult = await this.runner.run(
          [
            "info",
            "--xml",
            "--depth",
            "empty",
            "--non-interactive",
            "--",
            ...chunk.map(toSvnPathArgument),
          ],
          runnerOptions(execution, {
            cwd: info.scopePath,
            timeoutMs: 90_000,
            maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
          }),
        );
        for (const [itemPath, isDirectory] of parseStatusPathKindsXml(kindResult.stdout, info)) {
          kinds.set(itemPath, isDirectory);
        }
      }
      return applyStatusPathKinds(snapshot, kinds);
    }
    return snapshot;
  }

  /**
   * The parsed status of exact targets, or `undefined` when the scope scan
   * has to answer instead. A path that does not resolve inside the scope is
   * left to the scope scan, so the caller reports it exactly as before.
   */
  private async targetedStatusSnapshot(
    info: WorkingCopyInfo,
    targets: readonly string[],
    depth: StatusOptions["targetDepth"],
    execution: SvnExecutionOptions,
  ): Promise<StatusSnapshot | undefined> {
    let absoluteTargets: string[];
    try {
      absoluteTargets = await Promise.all(targets.map((target) =>
        resolvePathWithin(target, info.scopePath, info.workingCopyRoot)));
    } catch {
      return undefined;
    }
    const outputs = await runTargetedStatusScan(this.runner, info, absoluteTargets, {
      ...(depth ? { depth } : {}),
      ...(execution.signal ? { signal: execution.signal } : {}),
    });
    if (!outputs) return undefined;
    const byPath = new Map<string, StatusItem>();
    for (const output of outputs) {
      for (const item of (await parseStatusXml(output, info)).items) {
        if (!byPath.has(item.path)) byPath.set(item.path, item);
      }
    }
    const items = [...byPath.values()].sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
    return { info, generatedAt: new Date().toISOString(), hash: statusHash(items), items };
  }

  /**
   * Attaches the artifact files SVN reports for each text- or property-
   * conflicted node, so a client can tell them apart from genuinely new files.
   * The names come only from `svn info --xml`. A failed lookup leaves the
   * snapshot unannotated: every file then stays visible as before.
   */
  private async annotateConflictArtifacts(
    snapshot: StatusSnapshot,
    execution: SvnExecutionOptions,
  ): Promise<StatusSnapshot> {
    const victims = snapshot.items
      .filter((item) => item.isVersioned && (item.itemStatus === "conflicted" || item.propertyStatus === "conflicted"))
      .map((item) => item.absolutePath);
    if (victims.length === 0) return snapshot;
    const artifactsByVictim = new Map<string, string[]>();
    try {
      for (const chunk of chunkCommandPaths(victims)) {
        const result = await this.runner.run(
          ["info", "--xml", "--depth", "empty", "--non-interactive", "--", ...chunk.map(toSvnPathArgument)],
          runnerOptions(quietExecution(execution), {
            cwd: snapshot.info.scopePath,
            timeoutMs: 90_000,
            maxOutputBytes: MAX_STATUS_COMMAND_OUTPUT_BYTES,
          }),
        );
        for (const [victim, artifacts] of parseConflictArtifactPathsXml(result.stdout, snapshot.info)) {
          artifactsByVictim.set(victim, artifacts);
        }
      }
    } catch (error) {
      if (execution.signal?.aborted) throw error;
      return snapshot;
    }
    return applyConflictArtifacts(snapshot, artifactsByVictim);
  }

  async repositoryStatus(
    scopeReference: string,
    options: RepositoryStatusOptions = {},
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<RepositoryStatusSnapshot> {
    const execution = normalizeExecution(executionInput);
    const includeExternals = options.includeExternals ?? false;
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    // Discovery must never let one command recurse into externals: doing so
    // would also forward the active repository's explicit credentials to every
    // external before we have established its repository identity.
    const result = await this.runner.run(repositoryStatusArgs(info.scopePath), statusRunnerOptions(execution, {
      cwd: info.scopePath,
      timeoutMs: 5 * 60_000,
    }, true));
    const snapshot = await parseRepositoryStatusXml(result.stdout, info, includeExternals);
    if (!includeExternals) return snapshot;

    // The parent status XML can contain external target blocks, but those blocks
    // do not carry enough repository identity to describe cross-repository
    // externals safely. Keep only the primary group and replace each external
    // placeholder with a dedicated status/info query below.
    const groups = snapshot.groups.filter((group) => group.kind === "working-copy");
    let totalItemCount = groups.reduce((count, group) => count + group.items.length, 0);
    assertStatusResultWithinLimits(totalItemCount, "SVN repository status aggregate result");
    const queued: string[] = [];
    const visited = new Set<string>();
    const queuedKeys = new Set<string>();
    const enqueueExternalPaths = (externalPaths: readonly string[]) => {
      for (const candidate of externalPaths) {
        const externalPath = path.resolve(candidate);
        const key = process.platform === "win32" ? externalPath.toLocaleLowerCase("en-US") : externalPath;
        if (visited.has(key) || queuedKeys.has(key)) continue;
        if (queuedKeys.size + visited.size >= MAX_REPOSITORY_EXTERNAL_OWNERS) {
          throw new Error(
            `SVN repository status external owners exceeded the safety limit (${MAX_REPOSITORY_EXTERNAL_OWNERS} owners).`,
          );
        }
        queuedKeys.add(key);
        queued.push(externalPath);
      }
    };
    enqueueExternalPaths(parseExternalPathsXml(result.stdout, info, MAX_REPOSITORY_EXTERNAL_OWNERS));
    while (queued.length) {
      const externalPath = path.resolve(queued.shift()!);
      const key = process.platform === "win32" ? externalPath.toLocaleLowerCase("en-US") : externalPath;
      queuedKeys.delete(key);
      if (visited.has(key)) continue;
      if (visited.size >= MAX_REPOSITORY_EXTERNAL_OWNERS) {
        throw new Error(
          `SVN repository status external owners exceeded the safety limit (${MAX_REPOSITORY_EXTERNAL_OWNERS} owners).`,
        );
      }
      visited.add(key);
      if (!isNativePathInside(info.workingCopyRoot, externalPath)) {
        throw new Error("SVN status reported an external outside the active working-copy root.");
      }
      const externalInfo = await this.info(externalPath, execution.signal);
      const externalResult = await this.runner.run(
        repositoryStatusArgs(externalPath),
        statusRunnerOptions(execution, {
          cwd: externalInfo.scopePath,
          timeoutMs: 5 * 60_000,
        }, sameCredentialRepository(info, externalInfo)),
      );
      const externalSnapshot = await parseRepositoryStatusXml(
        externalResult.stdout,
        info,
        true,
        externalInfo,
        {
          maxResultItems: MAX_STATUS_RESULT_ITEMS - totalItemCount,
          resultSubject: "SVN repository status aggregate result",
        },
      );
      const externalGroup = externalSnapshot.groups.find((group) =>
        group.kind === "external" && nativePathsEqual(group.scopePath, externalInfo.scopePath));
      if (!externalGroup) throw new Error("SVN external status did not describe its requested working-copy scope.");
      totalItemCount += externalGroup.items.length;
      assertStatusResultWithinLimits(totalItemCount, "SVN repository status aggregate result");
      groups.push(externalGroup);
      enqueueExternalPaths(
        parseExternalPathsXml(externalResult.stdout, externalInfo, MAX_REPOSITORY_EXTERNAL_OWNERS),
      );
    }
    return {
      ...snapshot,
      groups,
      hasRemoteChanges: groups.some((group) => group.items.some((item) => item.outOfDate)),
    };
  }

  /**
   * Performs the normal Refresh fan-in without sharing data across HTTP
   * requests. Each verified owner contributes one local status scan (for local
   * changes, conflicts, and nested-external discovery) and, when Incoming
   * includes it, one remote status scan. The primary owner identity is always
   * checked before any component is returned.
   *
   * Local results never wait for the repository: the local snapshot goes to
   * `progress.onLocal` as soon as it is parsed, and the conflict inventory to
   * `progress.onConflicts` as soon as every owner's local scan is in. A slow or
   * unreachable repository then only holds back Incoming.
   */
  async refreshOverview(
    scopeReference: string,
    options: RepositoryStatusOptions & Pick<StatusOptions, "unfollowedPaths"> = {},
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
    progress: RefreshOverviewProgress = {},
  ): Promise<RefreshOverview> {
    const execution = normalizeExecution(executionInput);
    const includeExternals = options.includeExternals ?? false;
    const primaryInfo = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(primaryInfo, expectedIdentity);
    // Remote scans have their own controller so a failed local scan stops them
    // at once instead of leaving them to run until their timeout.
    const remoteController = new AbortController();
    const abortRemote = () => remoteController.abort();
    execution.signal?.addEventListener("abort", abortRemote, { once: true });
    if (execution.signal?.aborted) remoteController.abort();
    const remoteExecution: SvnExecutionOptions = { ...execution, signal: remoteController.signal };
    const primaryRemote = settle(this.runner.run(
      repositoryStatusArgs(primaryInfo.scopePath),
      statusRunnerOptions(remoteExecution, { cwd: primaryInfo.scopePath, timeoutMs: 5 * 60_000 }, true),
    ));
    try {
      return await this.completeRefreshOverview(primaryInfo, includeExternals, options, execution, remoteExecution, primaryRemote, progress);
    } catch (error) {
      remoteController.abort();
      throw error;
    } finally {
      execution.signal?.removeEventListener("abort", abortRemote);
    }
  }

  private async completeRefreshOverview(
    primaryInfo: WorkingCopyInfo,
    includeExternals: boolean,
    options: Pick<StatusOptions, "unfollowedPaths">,
    execution: SvnExecutionOptions,
    remoteExecution: SvnExecutionOptions,
    primaryRemotePending: Promise<PromiseSettledResult<SvnRunResult>>,
    progress: RefreshOverviewProgress,
  ): Promise<RefreshOverview> {
    const primaryLocal = await runLocalStatusScan(this.runner, primaryInfo.scopePath, {
      cwd: primaryInfo.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
    });
    if (execution.signal?.aborted) throw new DOMException("Aborted", "AbortError");

    let localStatusXmlBytes = Buffer.byteLength(primaryLocal.stdout, "utf8");
    assertRefreshOverviewXmlWithinLimits(localStatusXmlBytes);

    const isUnfollowed = unfollowedPredicate(options.unfollowedPaths);
    const localSnapshot = await this.expandUnversionedDirectories(
      withoutUnfollowed(
        await this.annotateConflictArtifacts(
          await this.withVersionedPathKinds(await parseStatusXml(primaryLocal.stdout, primaryInfo), primaryInfo, execution),
          execution,
        ),
        isUnfollowed,
      ),
      execution,
      isUnfollowed,
    );
    if (execution.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    progress.onLocal?.(localSnapshot);
    const primaryOwner: ConflictOwner = {
      kind: "working-copy",
      path: ".",
      scopePath: primaryInfo.scopePath,
      workingCopyRoot: primaryInfo.workingCopyRoot,
    };
    type OverviewOwnerRecord = {
      owner: ConflictOwner;
      info?: WorkingCopyInfo;
      localXml?: string;
      identityError?: unknown;
      localError?: unknown;
      remote?: Promise<PromiseSettledResult<SvnRunResult>>;
    };
    const externalRecords: OverviewOwnerRecord[] = [];
    const conflictIssues: ConflictScanIssue[] = [];
    const repositoryIssues: RefreshOverviewIssue[] = [];
    const describeError = (error: unknown) => (
      (error instanceof Error ? error.message : String(error || "Unknown refresh failure.")).trim().slice(0, 1_200)
        || "Unknown refresh failure."
    );
    const addConflictIssue = (owner: ConflictOwner, stage: ConflictScanIssue["stage"], error: unknown) => {
      conflictIssues.push({ ownerKind: owner.kind, ownerPath: owner.path, stage, message: describeError(error) });
    };
    const addRepositoryIssue = (owner: ConflictOwner, stage: RefreshOverviewIssue["stage"], error: unknown) => {
      repositoryIssues.push({ component: "repository", ownerKind: owner.kind, ownerPath: owner.path, stage, message: describeError(error) });
    };
    const remoteSlot = concurrencyLimiter(REFRESH_OVERVIEW_EXTERNAL_CONCURRENCY);

    // Externals are always inspected for conflicts, as the conflict inventory
    // does: whether Incoming includes externals is a repository-view choice,
    // and a conflict must never drop out of the list because of it.
    const initialExternalPaths = parseExternalPathsXml(primaryLocal.stdout, primaryInfo, MAX_REPOSITORY_EXTERNAL_OWNERS);
    await runDynamicOwnerQueue<string>({
      initial: initialExternalPaths,
      concurrency: REFRESH_OVERVIEW_EXTERNAL_CONCURRENCY,
      maxItems: MAX_REPOSITORY_EXTERNAL_OWNERS,
      key: (candidate) => nativePathKey(canonicalPolicyPath(path.resolve(candidate))),
      ...(execution.signal ? { signal: execution.signal } : {}),
      worker: async (candidate, enqueue) => {
        const candidatePath = path.resolve(candidate);
        const provisionalOwner: ConflictOwner = {
          kind: "external",
          path: toRelativeDisplayPath(primaryInfo.scopePath, candidatePath),
          scopePath: candidatePath,
          workingCopyRoot: candidatePath,
        };
        let externalInfo: WorkingCopyInfo;
        try {
          const validatedPath = await resolvePathWithin(candidatePath, primaryInfo.scopePath, primaryInfo.workingCopyRoot);
          externalInfo = await this.info(validatedPath, execution.signal);
          await resolvePathWithin(validatedPath, externalInfo.scopePath, externalInfo.workingCopyRoot);
        } catch (error) {
          if (execution.signal?.aborted) throw error;
          externalRecords.push({ owner: provisionalOwner, identityError: error });
          return;
        }
        const owner: ConflictOwner = {
          kind: "external",
          path: toRelativeDisplayPath(primaryInfo.scopePath, externalInfo.scopePath),
          scopePath: externalInfo.scopePath,
          workingCopyRoot: externalInfo.workingCopyRoot,
        };
        // Started here, awaited only after the conflict inventory is out.
        const remote = includeExternals
          ? settle(remoteSlot(() => this.runner.run(repositoryStatusArgs(externalInfo.scopePath), statusRunnerOptions(remoteExecution, {
            cwd: externalInfo.scopePath,
            timeoutMs: 5 * 60_000,
          }, sameCredentialRepository(primaryInfo, externalInfo)))))
          : undefined;
        const record: OverviewOwnerRecord = { owner, info: externalInfo, ...(remote ? { remote } : {}) };
        try {
          record.localXml = (await runLocalStatusScan(this.runner, externalInfo.scopePath, {
            cwd: externalInfo.scopePath,
            ...(execution.signal ? { signal: execution.signal } : {}),
          })).stdout;
        } catch (error) {
          if (execution.signal?.aborted) throw error;
          record.localError = error;
        }
        if (record.localXml) {
          localStatusXmlBytes += Buffer.byteLength(record.localXml, "utf8");
          assertRefreshOverviewXmlWithinLimits(localStatusXmlBytes);
        }
        externalRecords.push(record);
        if (record.localXml) {
          for (const child of parseExternalPathsXml(record.localXml, externalInfo, MAX_REPOSITORY_EXTERNAL_OWNERS)) enqueue(child);
        }
      },
    });

    const conflictTargets: ConflictTarget[] = [];
    const targetKeys = new Set<string>();
    const collectConflicts = async (owner: ConflictOwner, ownerInfo: WorkingCopyInfo, statusXml: string) => {
      let parsed;
      try {
        parsed = parseConflictStatusXml(statusXml, ownerInfo);
      } catch (error) {
        addConflictIssue(owner, "status", error);
        return;
      }
      for (const candidate of parsed) {
        if (conflictTargets.length >= MAX_CONFLICT_TARGETS) {
          addConflictIssue(owner, "limit", new Error(`Conflict inventory exceeded the ${MAX_CONFLICT_TARGETS}-target safety limit.`));
          return;
        }
        try {
          const primaryValidated = await resolvePathWithin(candidate.absolutePath, primaryInfo.scopePath, primaryInfo.workingCopyRoot);
          const ownerValidated = await resolvePathWithin(primaryValidated, ownerInfo.scopePath, ownerInfo.workingCopyRoot);
          const targetKey = nativePathKey(canonicalPolicyPath(ownerValidated));
          if (targetKeys.has(targetKey)) continue;
          targetKeys.add(targetKey);
          conflictTargets.push({
            path: toRelativeDisplayPath(primaryInfo.scopePath, ownerValidated),
            itemStatus: candidate.itemStatus,
            propertyStatus: candidate.propertyStatus,
            treeConflicted: candidate.treeConflicted,
            owner: { ...owner },
          });
        } catch (error) {
          addConflictIssue(owner, "path-validation", error);
        }
      }
    };
    await collectConflicts(primaryOwner, primaryInfo, primaryLocal.stdout);
    externalRecords.sort((left, right) => compareCaseInsensitiveText(left.owner.path, right.owner.path));
    for (const record of externalRecords) {
      if (record.identityError) {
        addConflictIssue(record.owner, "identity", record.identityError);
        if (includeExternals) addRepositoryIssue(record.owner, "identity", record.identityError);
        continue;
      }
      if (!record.info) continue;
      if (record.localError) addConflictIssue(record.owner, "status", record.localError);
      if (record.localXml) await collectConflicts(record.owner, record.info, record.localXml);
    }
    conflictTargets.sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
    conflictIssues.sort((left, right) => compareCaseInsensitiveText(`${left.ownerPath}\0${left.stage}`, `${right.ownerPath}\0${right.stage}`));
    const conflicts: ConflictInventory = {
      generatedAt: new Date().toISOString(),
      state: conflictIssues.length ? "partial" : "complete",
      conflicts: conflictTargets,
      issues: conflictIssues,
    };
    if (execution.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    progress.onConflicts?.(conflicts);

    const repository = await this.collectRepositoryOverview(primaryInfo, primaryOwner, includeExternals, primaryRemotePending, externalRecords, addRepositoryIssue);
    if (execution.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    repositoryIssues.sort((left, right) => compareCaseInsensitiveText(`${left.ownerPath}\0${left.stage}`, `${right.ownerPath}\0${right.stage}`));
    return {
      local: { state: "complete", snapshot: localSnapshot },
      conflicts,
      repository: repository
        ? { state: repositoryIssues.length ? "partial" : "complete", snapshot: repository, issues: repositoryIssues }
        : { state: "failed", issues: repositoryIssues },
    };
  }

  /**
   * The Incoming part of a Refresh. A repository answer that cannot be used
   * (unreachable, too large, unparsable) is reported as an issue of this part
   * only; it never discards the local snapshot or the conflict inventory that
   * were already delivered. Returns undefined when the primary scan failed.
   */
  private async collectRepositoryOverview(
    primaryInfo: WorkingCopyInfo,
    primaryOwner: ConflictOwner,
    includeExternals: boolean,
    primaryRemotePending: Promise<PromiseSettledResult<SvnRunResult>>,
    externalRecords: ReadonlyArray<{ owner: ConflictOwner; info?: WorkingCopyInfo; remote?: Promise<PromiseSettledResult<SvnRunResult>> }>,
    addRepositoryIssue: (owner: ConflictOwner, stage: RefreshOverviewIssue["stage"], error: unknown) => void,
  ): Promise<RepositoryStatusSnapshot | undefined> {
    const primaryRemote = await primaryRemotePending;
    if (primaryRemote.status === "rejected") {
      addRepositoryIssue(primaryOwner, "status", primaryRemote.reason);
      return undefined;
    }
    let remoteStatusXmlBytes = Buffer.byteLength(primaryRemote.value.stdout, "utf8");
    let primaryRepository: RepositoryStatusSnapshot;
    try {
      assertRefreshOverviewXmlWithinLimits(remoteStatusXmlBytes);
      primaryRepository = await parseRepositoryStatusXml(primaryRemote.value.stdout, primaryInfo, false);
      assertStatusResultWithinLimits(
        primaryRepository.groups.reduce((count, group) => count + group.items.length, 0),
        "SVN refresh overview aggregate result",
      );
    } catch (error) {
      addRepositoryIssue(primaryOwner, "status", error);
      return undefined;
    }
    const groups = [...primaryRepository.groups];
    let totalItemCount = groups.reduce((count, group) => count + group.items.length, 0);
    for (const record of externalRecords) {
      if (!includeExternals || !record.info || !record.remote) continue;
      const remote = await record.remote;
      if (remote.status === "rejected") {
        addRepositoryIssue(record.owner, "status", remote.reason);
        continue;
      }
      try {
        remoteStatusXmlBytes += Buffer.byteLength(remote.value.stdout, "utf8");
        assertRefreshOverviewXmlWithinLimits(remoteStatusXmlBytes);
        const externalSnapshot = await parseRepositoryStatusXml(remote.value.stdout, primaryInfo, true, record.info, {
          maxResultItems: MAX_STATUS_RESULT_ITEMS - totalItemCount,
          resultSubject: "SVN refresh overview aggregate result",
        });
        const group = externalSnapshot.groups.find((candidate) => (
          candidate.kind === "external" && nativePathsEqual(candidate.scopePath, record.info!.scopePath)
        ));
        if (!group) throw new Error("SVN external status did not describe its requested working-copy scope.");
        totalItemCount += group.items.length;
        assertStatusResultWithinLimits(totalItemCount, "SVN refresh overview aggregate result");
        groups.push(group);
      } catch (error) {
        addRepositoryIssue(record.owner, "status", error);
      }
    }
    groups.sort((left, right) => compareCaseInsensitiveText(left.path, right.path));
    return {
      ...primaryRepository,
      includeExternals,
      hasRemoteChanges: groups.some((group) => group.items.some((item) => item.outOfDate)),
      groups,
    };
  }

  async repositoryList(
    scopeReference: string,
    request: RepositoryBrowseRequest = {},
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<RepositoryListing> {
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    return this.repositoryBrowser.list(
      { repositoryRoot: info.repositoryRoot, repositoryUuid: info.repositoryUuid },
      request,
      quietExecution(execution),
    );
  }

  async repositoryFile(
    scopeReference: string,
    request: RepositoryBrowseRequest,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<RepositoryFilePreview> {
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    return this.repositoryBrowser.file(
      { repositoryRoot: info.repositoryRoot, repositoryUuid: info.repositoryUuid },
      request,
      quietExecution(execution),
    );
  }

  async blame(
    scopeReference: string,
    fileReference: string,
    request: BlameRequest = {},
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<BlameResult> {
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const absolutePath = await resolvePathWithin(fileReference, info.scopePath, info.workingCopyRoot);
    const details = await lstat(absolutePath);
    if (!details.isFile()) throw new Error("SVN blame requires one versioned file.");
    const owner = await this.info(absolutePath, execution.signal);
    assertSameWorkingCopy(info, owner, "Blame target");
    // Use the URL and numeric BASE revision proven by the credential-free
    // identity checks above. A concurrent out-of-band Relocate therefore
    // cannot redirect this credentialed read to a different authority.
    const pinnedRequest: BlameRequest = {
      ...request,
      ...(request.startRevision === "BASE" ? { startRevision: owner.revision } : {}),
      ...(
        request.endRevision === undefined || request.endRevision === "BASE"
          ? { endRevision: owner.revision }
          : {}
      ),
    };
    const result = await this.inspectionTools.blame(owner.repositoryUrl, pinnedRequest, {
      cwd: info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    });
    return { ...result, target: absolutePath };
  }

  async properties(
    scopeReference: string,
    pathReference: string,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<SvnPropertyTarget[]> {
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const absolutePath = await resolvePathWithin(pathReference, info.scopePath, info.workingCopyRoot);
    const owner = await this.info(absolutePath, execution.signal);
    assertSameWorkingCopy(info, owner, "Property target");
    return this.inspectionTools.listProperties(absolutePath, {
      cwd: info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    });
  }

  async exportPatch(
    scopeReference: string,
    pathReferences: readonly string[],
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<PatchExportResult> {
    if (!pathReferences.length || pathReferences.length > MAX_EXACT_OPERATION_TARGETS) {
      throw new Error(`Patch export requires between 1 and ${MAX_EXACT_OPERATION_TARGETS} exact targets.`);
    }
    const execution = normalizeExecution(executionInput);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const paths = cleanRelativePaths(pathReferences);
    const absolutePaths = await Promise.all(
      paths.map((itemPath) => resolvePathWithin(itemPath, info.scopePath, info.workingCopyRoot)),
    );
    // Keep diff headers scope-relative so the exported artifact can be safely
    // inspected and reapplied without embedding machine-specific absolute paths.
    const relativeTargets = absolutePaths.map((absolutePath) =>
      toRelativeDisplayPath(info.scopePath, absolutePath));
    return this.inspectionTools.exportPatch(relativeTargets, {
      cwd: info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    });
  }

  private assertRepositorySessionIdentity(
    current: WorkingCopyInfo,
    expected: RepositorySessionIdentity | undefined,
  ): void {
    if (!expected) return;
    if (
      current.repositoryUuid !== expected.repositoryUuid ||
      !repositoryUrlsEqual(current.repositoryRoot, expected.repositoryRoot) ||
      !repositoryUrlsEqual(current.repositoryUrl, expected.repositoryUrl) ||
      !nativePathsEqual(current.workingCopyRoot, expected.workingCopyRoot)
    ) {
      throw new Error("Working-copy repository identity changed after this browser session opened; credentials were not sent.");
    }
  }

  async diff(
    scopeReference: string,
    fileReference: string,
    signal?: AbortSignal,
    expectedIdentity?: RepositorySessionIdentity,
    exactNode = false,
  ): Promise<FileDiff> {
    const info = await this.info(scopeReference, signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const absolutePath = await resolvePathWithin(fileReference, info.scopePath, info.workingCopyRoot);
    const result = await this.runner.run(
      ["diff", "--non-interactive", ...(exactNode ? ["--depth", "empty"] : []), "--", toSvnPathArgument(absolutePath)],
      {
        cwd: info.scopePath,
        timeoutMs: 60_000,
        maxOutputBytes: MAX_DIFF_COMMAND_OUTPUT_BYTES,
        ...(signal ? { signal } : {}),
      },
    );
    const relativePath = toRelativeDisplayPath(info.scopePath, absolutePath);
    const size = await stat(absolutePath)
      .then((details) => details.isFile() ? details.size : undefined)
      .catch(() => undefined);
    return parseUnifiedDiff(result.stdout, relativePath, size);
  }

  async revisionDiff(
    scopeReference: string,
    revision: number,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<FileDiff> {
    const execution = normalizeExecution(executionInput);
    assertPositiveSafeRevision(revision);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const result = await this.runner.run(
      ["diff", "-c", String(revision), "--non-interactive", "--", `${info.repositoryUrl}@HEAD`],
      runnerOptions(execution, {
        cwd: info.scopePath,
        timeoutMs: 90_000,
        maxOutputBytes: MAX_DIFF_COMMAND_OUTPUT_BYTES,
      }, true),
    );
    return parseUnifiedDiff(result.stdout, `r${revision}`);
  }

  async log(
    scopeReference: string,
    limit = 100,
    startRevision?: number,
    execution: SvnExecutionOptions = {},
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<LogPage> {
    if (startRevision !== undefined) assertPositiveSafeRevision(startRevision, "Start revision");
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
    const args = ["log", "--xml", "--verbose", "--limit", String(safeLimit)];
    if (startRevision !== undefined) {
      args.push("-r", `${startRevision}:1`);
    }
    args.push("--non-interactive", "--", `${info.repositoryUrl}@HEAD`);
    const result = await this.runner.run(
      args,
      runnerOptions(execution, {
        cwd: info.scopePath,
        timeoutMs: 90_000,
        maxOutputBytes: MAX_LOG_COMMAND_OUTPUT_BYTES,
      }, true),
    );
    const entries = parseLogXml(result.stdout, { maxEntries: safeLimit });
    const oldest = entries.at(-1)?.revision;
    return { entries, ...(oldest && oldest > 1 && entries.length === safeLimit ? { nextRevision: oldest - 1 } : {}) };
  }

  async revision(
    scopeReference: string,
    revision: number,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<LogEntry & { tree: ReturnType<typeof buildChangedPathsTree> }> {
    const execution = normalizeExecution(executionInput);
    assertPositiveSafeRevision(revision);
    const info = await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    const result = await this.runner.run(
      [
        "log",
        "--xml",
        "--verbose",
        "--limit",
        "1",
        "-r",
        String(revision),
        "--non-interactive",
        "--",
        `${info.repositoryUrl}@HEAD`,
      ],
      runnerOptions(execution, {
        cwd: info.scopePath,
        timeoutMs: 60_000,
        maxOutputBytes: MAX_LOG_COMMAND_OUTPUT_BYTES,
      }, true),
    );
    const entry = parseLogXml(result.stdout, { maxEntries: 1 })[0];
    if (!entry) throw new Error(`Revision r${revision} was not found for this scope.`);
    return { ...entry, tree: buildChangedPathsTree(entry.changedPaths) };
  }

  /** See `scanConflictInventory`; an instance method so tests can observe it. */
  private scanConflictInventory(
    scopeReference: string,
    execution: SvnExecutionOptions = {},
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<InternalConflictInventory> {
    return scanConflictInventory(this.operations, scopeReference, execution, expectedIdentity);
  }

  /** See `locateConflictTargets`; an instance method so tests can observe it. */
  private locateConflictTargets(
    scopeReference: string,
    references: readonly string[],
    execution: SvnExecutionOptions = {},
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<InternalConflictInventory> {
    return locateConflictTargets(this.operations, scopeReference, references, execution, expectedIdentity);
  }

  async conflicts(
    scopeReference: string,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<ConflictInventory> {
    return (
      await this.scanConflictInventory(
        scopeReference,
        normalizeExecution(executionInput),
        expectedIdentity,
      )
    ).inventory;
  }

  private ownerStillReportsConflict(
    ownerInfo: WorkingCopyInfo,
    absolutePath: string,
    execution: SvnExecutionOptions = {},
  ): Promise<boolean> {
    return ownerStillReportsConflict(this.operations, ownerInfo, absolutePath, execution);
  }

  private conflictTargetStateToken(
    target: InternalConflictTarget,
    execution: SvnExecutionOptions = {},
  ): Promise<string> {
    return conflictTargetStateToken(this.operations, target, execution);
  }

  async conflict(
    scopeReference: string,
    fileReference: string,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<ConflictDocument> {
    return (
      await conflictSnapshot(this.operations,
        scopeReference,
        fileReference,
        normalizeExecution(executionInput),
        expectedIdentity,
      )
    ).document;
  }

  async previewConflictEdit(
    sessionId: string,
    scopeReference: string,
    request: ConflictEditRequest,
    execution: SvnExecutionOptions = {},
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<OperationPreview> {
    return previewConflictEdit(this.operations, sessionId, scopeReference, request, execution, expectedIdentity);
  }

  async executeConflictEdit(
    sessionId: string,
    previewId: string,
    execution: SvnExecutionOptions = {},
  ): Promise<{ kind: "conflict-edit"; paths: string[]; output: string; resolved: boolean }> {
    return executeConflictEdit(this.operations, sessionId, previewId, execution);
  }

  async previewCommit(
    sessionId: string,
    scopeReference: string,
    selectedPathsInput: readonly string[],
    messageInput: string,
    expectedIdentity?: RepositorySessionIdentity,
    signal?: AbortSignal,
  ): Promise<CommitPreview> {
    return previewCommit(this.operations, sessionId, scopeReference, selectedPathsInput, messageInput, expectedIdentity, signal);
  }

  async executeCommit(sessionId: string, previewId: string, execution: SvnExecutionOptions = {}) {
    return executeCommit(this.operations, sessionId, previewId, execution);
  }

  async previewAdd(
    sessionId: string,
    scopeReference: string,
    selectedPathsInput: readonly string[],
    expectedIdentity?: RepositorySessionIdentity,
    signal?: AbortSignal,
  ): Promise<AddPreview> {
    return previewAdd(this.operations, sessionId, scopeReference, selectedPathsInput, expectedIdentity, signal);
  }

  // Preparation APIs require every path to be named explicitly. In particular,
  // selecting a directory here never expands it to its unversioned children.
  async previewAddExact(
    sessionId: string,
    scopeReference: string,
    selectedPathsInput: readonly string[],
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<AddPreview> {
    return previewAddExact(this.operations, sessionId, scopeReference, selectedPathsInput, expectedIdentity);
  }

  async executeAdd(sessionId: string, previewId: string, execution: SvnExecutionOptions = {}) {
    return executeAdd(this.operations, sessionId, previewId, execution);
  }

  private storeOperationPreview(preview: StoredOperationPreview): OperationPreview {
    const incomingBytes = (preview.propertyBytes?.byteLength ?? 0) + (preview.patchBytes?.byteLength ?? 0);
    const now = Date.now();
    let retainedBytes = 0;
    for (const [previewId, stored] of this.operationPreviews) {
      if (Date.parse(stored.expiresAt) <= now) {
        this.disposeOperationPreview(stored);
        this.operationPreviews.delete(previewId);
        continue;
      }
      retainedBytes += (stored.propertyBytes?.byteLength ?? 0) + (stored.patchBytes?.byteLength ?? 0);
    }
    while (
      this.operationPreviews.size >= MAX_STORED_OPERATION_PREVIEWS ||
      retainedBytes + incomingBytes > MAX_STORED_OPERATION_PREVIEW_BYTES
    ) {
      const oldest = this.operationPreviews.entries().next().value as [string, StoredOperationPreview] | undefined;
      if (!oldest) break;
      const [previewId, stored] = oldest;
      retainedBytes -= (stored.propertyBytes?.byteLength ?? 0) + (stored.patchBytes?.byteLength ?? 0);
      this.disposeOperationPreview(stored);
      this.operationPreviews.delete(previewId);
    }
    // a preview whose operation declares its consequences gets a
    // server-compiled plan here, so the confirmation surface reads the plan's
    // own tier instead of judging destructiveness from the operation name.
    // Operations with a selection-aware planner already carry their plan.
    const plan = preview.plan ?? this.declaredOperationPlan(preview);
    if (plan) preview.plan = plan;
    this.operationPreviews.set(preview.previewId, preview);
    const presentation = createOperationPresentation(
      preview.kind,
      preview.title,
      preview.description,
      preview.details,
      preview.warnings,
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
      ...(preview.plan ? { plan: preview.plan } : {}),
    };
  }

  /**
   * the plan for an operation whose consequences are declared rather
   * than measured from a selection.
   *
   * The intent revision is still allocated here, so a preview that gets a
   * declared plan participates in the same monotonic revision space as a
   * measured one: the UI's "the plan changed" logic cannot see them as two
   * different systems.
   */
  private declaredOperationPlan(preview: StoredOperationPreview): OperationPlan | undefined {
    const intentRevision = (this.intentRevisions.get(preview.sessionId) ?? 0) + 1;
    let risks: OperationRiskFactor[] | undefined;
    if (preview.request.kind === "resolve") {
      const preservesContent = preview.request.accept === "working" || preview.request.accept === "merge-directories";
      risks = preservesContent ? [] : ["discards-uncommitted-content", "no-verified-recovery"];
      if (new Set(preview.resolveTargets?.map((target) => target.ownerWorkingCopyRoot)).size > 1) risks.push("crosses-owner");
    }
    const plan = compileDeclaredOperationPlan({
      planId: preview.previewId,
      kind: preview.kind,
      intentRevision,
      // A scope-wide operation (cleanup) records its absolute scope in
      // `preview.paths`, so the plan reports the scope itself as the target
      // rather than leaking a local absolute path into a display contract.
      paths: preview.paths.map((itemPath) => (path.isAbsolute(itemPath) ? "." : itemPath)),
      ...(risks ? { risks } : {}),
    });
    if (!plan) return undefined;
    this.intentRevisions.set(preview.sessionId, intentRevision);
    return plan;
  }


  private discoverCheckedOutExternals(
    info: WorkingCopyInfo,
    execution: SvnExecutionOptions,
  ): Promise<{ owners: WorkingCopyInfo[]; definitionCount: number }> {
    return discoverCheckedOutExternals(this.operations, info, execution);
  }

  /** Instance entry point so callers and tests share one chunked runner. */
  private runPathOperation(
    command: string,
    options: readonly string[],
    cwd: string,
    absolutePaths: readonly string[],
    timeoutMs: number,
    execution: SvnExecutionOptions = {},
    useCredentials = false,
    onChunkSucceeded?: (chunkAbsolutePaths: readonly string[]) => void,
  ): Promise<string> {
    return runPathOperation(this, command, options, cwd, absolutePaths, timeoutMs, execution, useCredentials, onChunkSucceeded);
  }

  async previewOperation(
    sessionId: string,
    basePathInput: string,
    scopeReference: string | undefined,
    request: OperationRequest,
    execution: SvnExecutionOptions = {},
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<OperationPreview> {
    const lockMessage = request.kind === "lock" ? normalizeLockMessage(request.message) : undefined;
    const basePath = await this.validateCheckoutBase(basePathInput);
    let verifiedScopeInfo: WorkingCopyInfo | undefined;
    if (expectedIdentity) {
      if (!scopeReference) throw new Error("This session does not have an active SVN working copy.");
      verifiedScopeInfo = await this.info(scopeReference, execution.signal);
      this.assertRepositorySessionIdentity(verifiedScopeInfo, expectedIdentity);
    }
    const common = {
      previewId: randomUUID(),
      sessionId,
      basePath,
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS).toISOString(),
    };

    if (request.kind === "checkout") return previewCheckout(this.operations, common, request, scopeReference, execution);

    if (!scopeReference) throw new Error("This operation requires an active SVN working copy.");
    if (request.kind === "update") {
      return previewUpdate(this.operations, common, request, scopeReference, verifiedScopeInfo, execution);
    }

    if (request.kind === "cleanup") return previewCleanup(this.operations, common, request, scopeReference, execution);

    if (request.kind === "resolve") {
      return previewResolve(this.operations, common, request, scopeReference, expectedIdentity, execution);
    }

    if (request.kind === "revert" || request.kind === "ignore") {
      // Both act on the selected status items only, so only those paths are
      // read instead of the whole scope.
      const snapshot = await this.status(
        scopeReference,
        quietExecution(execution),
        undefined,
        { targets: request.paths },
      );
      this.assertRepositorySessionIdentity(snapshot.info, expectedIdentity);
      this.assertWriteAllowed(snapshot.info);
      const resolved = await resolveOperationPaths(this.operations, snapshot.info, request.paths);
      const items = requireSelectedItems(snapshot, resolved.paths);
      if (request.kind === "revert") {
        return previewRevert(this.operations, common, request, sessionId, snapshot, resolved, items, execution);
      }
      return previewIgnore(this.operations, common, request, snapshot, resolved, items, execution);
    }

    // Every other operation fingerprints its own targets and needs only the
    // scope identity: scanning the whole working copy here only made a
    // one-file operation wait as long as opening the copy.
    const info = verifiedScopeInfo ?? await this.info(scopeReference, execution.signal);
    this.assertRepositorySessionIdentity(info, expectedIdentity);
    this.assertWriteAllowed(info);

    if (request.kind === "delete") return previewDelete(this.operations, common, request, info, execution);

    if (request.kind === "move" || request.kind === "rename") {
      return previewMove(this.operations, common, request, info, execution);
    }

    if (request.kind === "lock" || request.kind === "unlock") {
      return previewLock(this.operations, common, request, lockMessage, info, execution);
    }

    if (request.kind === "switch") return previewSwitch(this.operations, common, request, info, execution);

    if (request.kind === "relocate") return previewRelocate(this.operations, common, request, info, execution);

    if (request.kind === "branch" || request.kind === "tag") {
      return previewBranchTag(this.operations, common, request, info, execution);
    }

    if (request.kind === "merge") return previewMerge(this.operations, common, request, info, execution);

    if (request.kind === "property-set" || request.kind === "property-delete") {
      return previewProperty(this.operations, common, request, info, execution);
    }

    if (request.kind === "patch-apply") return previewPatch(this.operations, common, request, info, execution);

    if (request.kind === "recovery-restore") {
      return previewRecoveryRestore(this.operations, common, request, sessionId, info, execution);
    }

    throw new Error("Unsupported SVN operation.");
  }

  async executeOperation(
    sessionId: string,
    previewId: string,
    execution: SvnExecutionOptions = {},
  ): Promise<SvnOperationExecutionResult<Awaited<ReturnType<SvnService["executeOperationUnchecked"]>>>> {
    return this.executeOperationUnchecked(sessionId, previewId, execution);
  }

  private async executeOperationUnchecked(sessionId: string, previewId: string, execution: SvnExecutionOptions = {}) {
    const preview = this.operationPreviews.get(previewId);
    if (!preview || preview.sessionId !== sessionId) throw new Error("SVN operation preview is invalid or has already been used.");
    this.operationPreviews.delete(previewId);
    if (Date.parse(preview.expiresAt) <= Date.now()) throw new Error("SVN operation preview expired; review the operation again.");
    const resourceKey = preview.request.kind === "checkout"
      ? preview.destinationPath ?? preview.basePath
      : (await this.info(preview.scopePath ?? "", execution.signal)).workingCopyRoot;
    try {
      return await this.withResourceWrite(sessionId, resourceKey, async () => {
        execution.onProgress?.({ phase: "validating", message: "Revalidating the approved SVN operation." });
        const request = preview.request;

        if (request.kind === "checkout") return executeCheckout(this.operations, preview, request, execution);

        if (!hasOperationScope(preview)) throw new Error("SVN operation preview has no working-copy scope.");
        const info = await this.info(preview.scopePath, execution.signal);
        this.assertWriteAllowed(info);

        if (request.kind === "update") return executeUpdate(this.operations, preview, request, info, execution);

        if (request.kind === "delete") return executeDelete(this.operations, preview, request, info, execution);

        if (request.kind === "move" || request.kind === "rename") {
          return executeMove(this.operations, preview, request, info, execution);
        }

        if (request.kind === "cleanup") return executeCleanup(this.operations, preview, info, execution);

        if (request.kind === "lock" || request.kind === "unlock") {
          return executeLock(this.operations, preview, request, info, execution);
        }

        if (request.kind === "switch") return executeSwitch(this.operations, preview, request, info, execution);

        if (request.kind === "relocate") return executeRelocate(this.operations, preview, request, info, execution);

        if (request.kind === "branch" || request.kind === "tag") {
          return executeBranchTag(this.operations, preview, request, info, execution);
        }

        if (request.kind === "merge") return executeMerge(this.operations, preview, request, info, execution);

        if (request.kind === "property-set" || request.kind === "property-delete") {
          return executeProperty(this.operations, preview, request, info, execution);
        }

        if (request.kind === "patch-apply") return executePatch(this.operations, preview, request, info, execution);

        if (request.kind === "resolve") return executeResolve(this.operations, preview, request, info, execution);

        // a restore writes captured local content, not an SVN change,
        // so its targets are not required to appear in status. It re-verifies the
        // record and every fingerprint instead.
        if (request.kind === "recovery-restore") {
          return executeRecoveryRestore(this.operations, preview, info, execution);
        }
        const snapshot = await this.status(
          preview.scopePath,
          quietExecution(execution),
          undefined,
          { targets: preview.paths },
        );
        this.assertWriteAllowed(snapshot.info);
        await resolveOperationPaths(this.operations, snapshot.info, preview.paths);
        const items = requireSelectedItems(snapshot, preview.paths);

        if (request.kind === "revert") return executeRevert(this.operations, sessionId, preview, snapshot, items, execution);

        if (request.kind === "ignore") return executeIgnore(this.operations, preview, snapshot, items, execution);

        throw new Error("Unsupported SVN operation preview.");
      });
    } finally {
      this.disposeOperationPreview(preview);
    }
  }

  clearSession(sessionId: string): void {
    this.clearSessionPreviews(sessionId);
    this.intentRevisions.delete(sessionId);
  }
}
