import type { BranchMergeOperations, BranchTagCopyPlan, MergePlan } from "../branch-merge.js";
import type { ConflictTextEncoding } from "../conflicts.js";
import type { SvnCredentials } from "../credentials.js";
import type { ParsedPatch, SvnInspectionTools } from "../inspection-tools.js";
import type { RecoveryRestorePlan } from "../recovery-restore.js";
import type { RecoveryStore } from "../recovery-store.js";
import type { SvnRunnerClient } from "../svn-runner.js";
import type { OperationPlan } from "../../../shared/operation-plan.js";
import type {
  AddPreview,
  CommitPreview,
  ConflictEditMode,
  ConflictInventory,
  ConflictOwner,
  ConflictTarget,
  OperationPreview,
  OperationRequest,
  StatusSnapshot,
  WorkingCopyInfo,
} from "../types.js";
import type { RepositorySessionIdentity, SvnExecutionInput, SvnExecutionOptions } from "./shared.js";

export interface StoredCommitPreview extends CommitPreview {
  sessionId: string;
  scopePath: string;
  repositoryIdentity: RepositorySessionIdentity;
  requestedPaths: string[];
  plan: OperationPlan;
}

export interface StoredAddPreview extends AddPreview {
  sessionId: string;
  scopePath: string;
  repositoryIdentity: RepositorySessionIdentity;
}

export interface StoredConflictPreview extends OperationPreview {
  sessionId: string;
  scopePath: string;
  primaryRepositoryIdentity: RepositorySessionIdentity;
  ownerScopePath: string;
  ownerWorkingCopyRoot: string;
  ownerRepositoryRoot: string;
  ownerRepositoryUrl: string;
  ownerRepositoryUuid: string;
  absolutePath: string;
  stateToken: string;
  resultBytes: Buffer;
  approvalReviewBytes: Buffer;
  canonicalWorkingCopyRoot: string;
  canonicalVictimPath: string;
  resultSha256: string;
  resultEncoding: ConflictTextEncoding;
  mode: ConflictEditMode;
  acknowledgeAdditionalAspects: boolean;
  acknowledgeMarkers: boolean;
  hasConflictMarkers: boolean;
  aspects: Array<"text" | "property" | "tree">;
}

export interface IgnoreGroup {
  parentPath: string;
  parentDisplayPath: string;
  currentValue: string;
  nextValue: string;
  patterns: string[];
}

export interface StoredOperationPreview extends OperationPreview {
  sessionId: string;
  basePath: string;
  scopePath?: string;
  request: OperationRequest;
  preconditionHash: string;
  destinationPath?: string;
  caseRenameIntermediatePath?: string;
  resolvedRevision?: number;
  repositoryUuid?: string;
  originalRepositoryUrl?: string;
  targetRepositoryRoot?: string;
  updateTargets?: StoredUpdateTarget[];
  updateExternalRoots?: string[];
  ignoreGroups?: IgnoreGroup[];
  branchTagPlan?: BranchTagCopyPlan;
  mergePlan?: MergePlan;
  mergeTargetStateHash?: string;
  mergeDryRunHash?: string;
  mergeDryRunOutput?: string;
  propertyBytes?: Buffer;
  propertyTargets?: string[];
  patchBytes?: Buffer;
  patchPlan?: ParsedPatch;
  patchDryRunHash?: string;
  patchDryRunOutput?: string;
  resolveTargets?: StoredResolveTarget[];
  revertSubtreePaths?: string[];
  /** the verified restore plan this preview was approved for. */
  recoveryRestore?: RecoveryRestorePlan;
}

export interface StoredUpdateTarget {
  workingCopyRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  revision: number;
  absolutePaths: string[];
  includeExternals: boolean;
}

export interface StoredResolveTarget {
  path: string;
  absolutePath: string;
  ownerScopePath: string;
  ownerWorkingCopyRoot: string;
  ownerRepositoryRoot: string;
  ownerRepositoryUrl: string;
  ownerRepositoryUuid: string;
  stateToken: string;
}

export interface ConflictOwnerRecord {
  owner: ConflictOwner;
  info: WorkingCopyInfo;
}

export interface InternalConflictTarget {
  target: ConflictTarget;
  absolutePath: string;
  ownerInfo: WorkingCopyInfo;
}

export interface InternalConflictInventory {
  primaryInfo: WorkingCopyInfo;
  inventory: ConflictInventory;
  targets: InternalConflictTarget[];
}

/** The request variant of one operation kind. */
export type OperationRequestOf<Kind extends OperationRequest["kind"]> = Extract<OperationRequest, { kind: Kind }>;

/** The fields every stored operation preview starts from. */
export interface PreviewCommon {
  previewId: string;
  sessionId: string;
  basePath: string;
  expiresAt: string;
}

/** A stored preview that was verified to carry its working-copy scope. */
export type ScopedOperationPreview = StoredOperationPreview & { scopePath: string };

export function hasOperationScope(preview: StoredOperationPreview): preview is ScopedOperationPreview {
  return Boolean(preview.scopePath);
}

/**
 * What the per-operation modules may use from `SvnService`.
 *
 * Every member forwards to the service at call time, so the modules share the
 * service's read-only policy, write mutex, preview store, and the instance
 * methods tests replace with spies.
 */
export interface OperationContext {
  readonly runner: SvnRunnerClient;
  readonly inspectionTools: SvnInspectionTools;
  readonly branchMerge: BranchMergeOperations;
  readonly recoveryStore: RecoveryStore | undefined;
  readonly commitPreviews: Map<string, StoredCommitPreview>;
  readonly addPreviews: Map<string, StoredAddPreview>;
  readonly conflictPreviews: Map<string, StoredConflictPreview>;
  info(scopeReference: string, signal?: AbortSignal, credentials?: SvnCredentials): Promise<WorkingCopyInfo>;
  status(
    scopeReference: string,
    executionInput?: SvnExecutionInput,
    expectedIdentity?: RepositorySessionIdentity,
    options?: { expandUnversioned?: boolean; targets?: readonly string[]; targetDepth?: "empty" | "immediates" },
  ): Promise<StatusSnapshot>;
  isPathWriteProtected(candidate: string): boolean;
  assertWriteAllowed(info: WorkingCopyInfo, targets?: readonly string[]): void;
  assertRepositorySessionIdentity(current: WorkingCopyInfo, expected: RepositorySessionIdentity | undefined): void;
  withResourceWrite<T>(sessionId: string, resourcePath: string, action: () => Promise<T>): Promise<T>;
  storeOperationPreview(preview: StoredOperationPreview): OperationPreview;
  /** Allocates the next monotonic plan intent revision for a session. */
  allocateIntentRevision(sessionId: string): number;
  runPathOperation(
    command: string,
    options: readonly string[],
    cwd: string,
    absolutePaths: readonly string[],
    timeoutMs: number,
    execution?: SvnExecutionOptions,
    useCredentials?: boolean,
    onChunkSucceeded?: (chunkAbsolutePaths: readonly string[]) => void,
  ): Promise<string>;
  scanConflictInventory(
    scopeReference: string,
    execution?: SvnExecutionOptions,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<InternalConflictInventory>;
  /** The conflict inventory of exact paths; see `locateConflictTargets`. */
  locateConflictTargets(
    scopeReference: string,
    references: readonly string[],
    execution?: SvnExecutionOptions,
    expectedIdentity?: RepositorySessionIdentity,
  ): Promise<InternalConflictInventory>;
  conflictTargetStateToken(target: InternalConflictTarget, execution?: SvnExecutionOptions): Promise<string>;
  ownerStillReportsConflict(
    ownerInfo: WorkingCopyInfo,
    absolutePath: string,
    execution?: SvnExecutionOptions,
  ): Promise<boolean>;
  discoverCheckedOutExternals(
    info: WorkingCopyInfo,
    execution: SvnExecutionOptions,
  ): Promise<{ owners: WorkingCopyInfo[]; definitionCount: number }>;
}
