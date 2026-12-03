import type { TextEncoding } from "./content-inspection.js";
import type {
  OperationDetailId,
  OperationPresentation,
} from "../../shared/operation-presentation.js";
import type { OperationPlan } from "../../shared/operation-plan.js";

export type SvnItemStatus =
  | "modified"
  | "added"
  | "deleted"
  | "unversioned"
  | "missing"
  | "replaced"
  | "conflicted"
  | "obstructed"
  | "incomplete"
  | "normal"
  | "none"
  | string;

export interface WorkingCopyInfo {
  scopePath: string;
  workingCopyRoot: string;
  repositoryRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  revision: number;
}

export interface StatusItem {
  path: string;
  absolutePath: string;
  name: string;
  itemStatus: SvnItemStatus;
  propertyStatus: string;
  /** True when the raw wc-status item is "modified"; survives the property-only → "modified" collapse. */
  contentModified?: boolean;
  revision?: number;
  isVersioned: boolean;
  isDirectory: boolean;
  size?: number;
  treeConflicted: boolean;
  copied?: boolean;
  /** The other end of a move, from the wc-status moved-from/moved-to attributes. */
  movedFrom?: string;
  movedTo?: string;
  /**
   * Scope-relative files SVN itself reports for this conflicted node
   * (prev-base-file, prev-wc-file, cur-base-file, prop-file). Never derived
   * from file-name suffixes.
   */
  conflictArtifacts?: string[];
  lock?: {
    owner: string;
    comment: string;
    created: string;
  };
}

export interface StatusSnapshot {
  info: WorkingCopyInfo;
  generatedAt: string;
  hash: string;
  items: StatusItem[];
  unversionedExpansionIssues?: UnversionedExpansionIssue[];
}

export interface UnversionedExpansionIssue {
  path: string;
  reason: "limit" | "read-failed";
}

export interface ConflictOwner {
  kind: "working-copy" | "external";
  /** Primary-scope-relative owner path. The primary working copy is ".". */
  path: string;
  /** Exact local SVN scope used to inspect this owner. */
  scopePath: string;
  /** Real working-copy root reported by `svn info`. */
  workingCopyRoot: string;
}

export interface ConflictTarget {
  /** Path relative to the primary session scope. */
  path: string;
  itemStatus: SvnItemStatus;
  propertyStatus: string;
  treeConflicted: boolean;
  owner: ConflictOwner;
}

export type ConflictScanIssueStage = "identity" | "status" | "path-validation" | "limit";

export interface ConflictScanIssue {
  ownerKind: ConflictOwner["kind"];
  /** Primary-scope-relative owner path, or the unverified external placeholder path. */
  ownerPath: string;
  stage: ConflictScanIssueStage;
  message: string;
}

export interface ConflictInventory {
  generatedAt: string;
  /**
   * A partial inventory must never be interpreted as a clean working copy,
   * even when `conflicts` is empty.
   */
  state: "complete" | "partial";
  conflicts: ConflictTarget[];
  issues: ConflictScanIssue[];
}

export interface RepositoryStatusItem extends StatusItem {
  repositoryItemStatus: SvnItemStatus;
  repositoryPropertyStatus: string;
  repositoryRevision?: number;
  repositoryLock?: StatusItem["lock"];
  outOfDate: boolean;
}

export interface RepositoryStatusGroup {
  kind: "working-copy" | "external";
  scopePath: string;
  path: string;
  target: WorkingCopyInfo;
  againstRevision?: number;
  items: RepositoryStatusItem[];
}

export interface RepositoryStatusSnapshot {
  info: WorkingCopyInfo;
  generatedAt: string;
  includeExternals: boolean;
  hasRemoteChanges: boolean;
  groups: RepositoryStatusGroup[];
}

export interface RepositoryStatusOptions {
  includeExternals?: boolean;
}

export interface RefreshOverviewIssue {
  component: "conflicts" | "repository";
  ownerKind: ConflictOwner["kind"];
  ownerPath: string;
  stage: "identity" | "status" | "path-validation" | "limit";
  message: string;
}

export interface RefreshOverview {
  local: {
    state: "complete";
    snapshot: StatusSnapshot;
  };
  conflicts: ConflictInventory;
  repository: {
    state: "complete" | "partial" | "failed";
    snapshot?: RepositoryStatusSnapshot;
    issues: RefreshOverviewIssue[];
  };
}

export interface TreeNode {
  id: string;
  name: string;
  path: string;
  kind: "directory" | "file";
  status?: StatusItem;
  children: TreeNode[];
  descendantChangeCount: number;
}

export interface ChangedPath {
  path: string;
  action: string;
  kind: string;
  textModified: boolean;
  propertiesModified: boolean;
}

export interface LogEntry {
  revision: number;
  author: string;
  date: string;
  message: string;
  changedPaths: ChangedPath[];
}

export interface LogPage {
  entries: LogEntry[];
  nextRevision?: number;
}

export interface DiffLine {
  type: "add" | "remove" | "context" | "header";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface FileDiff {
  path: string;
  binary: boolean;
  raw: string;
  lines: DiffLine[];
  size?: number;
}

export type ConflictAspect = "text" | "property" | "tree";
export type ConflictClassification = ConflictAspect | "combined";
export type ConflictArtifactRole = "working" | "base" | "mine" | "incoming" | "property-reject";
export type ConflictArtifactState = "text" | "binary" | "too-large" | "missing";
export type ConflictTextEncoding = TextEncoding;
export type ConflictEol = "none" | "lf" | "crlf" | "mixed";
export type ConflictEditMode = "save" | "save-and-resolve";

export interface ConflictArtifact {
  role: ConflictArtifactRole;
  relativePath: string;
  state: ConflictArtifactState;
  byteLength: number;
  sha256?: string;
  encoding?: ConflictTextEncoding;
  eol?: ConflictEol;
  text?: string;
  reason?: string;
}

export interface ConflictMarkerHunk {
  start: number;
  end: number;
  mine: string;
  base?: string;
  incoming: string;
  labels: { mine: string; base?: string; incoming: string };
}

export interface ConflictVersionDetail {
  side: string;
  kind: string;
  repositoryUrl: string;
  pathInRepository: string;
  revision?: number;
}

export interface PropertyConflictDetail {
  operation: string;
  versions: ConflictVersionDetail[];
  rejectArtifact?: string;
}

export interface TreeConflictDetail {
  operation: string;
  action: string;
  reason: string;
  kind: string;
  victim: string;
  versions: ConflictVersionDetail[];
}

export interface ConflictDocument {
  path: string;
  token: string;
  aspects: ConflictAspect[];
  classification: ConflictClassification;
  editable: boolean;
  unavailableReason?: string;
  artifacts: ConflictArtifact[];
  markerHunks: ConflictMarkerHunk[];
  propertyConflicts: PropertyConflictDetail[];
  treeConflicts: TreeConflictDetail[];
}

export interface ConflictEditRequest {
  path: string;
  token: string;
  result: string;
  mode: ConflictEditMode;
  acknowledgeAdditionalAspects?: boolean;
  acknowledgeMarkers?: boolean;
}

export interface CommitPreview {
  previewId: string;
  expiresAt: string;
  message: string;
  paths: string[];
  snapshotHash: string;
  plan?: OperationPlan;
}

export interface AddPreview {
  previewId: string;
  expiresAt: string;
  paths: string[];
  snapshotHash: string;
}

export type ConflictResolutionChoice =
  | "working"
  | "merge-directories"
  | "mine-conflict"
  | "theirs-conflict"
  | "mine-full"
  | "theirs-full";
export type IgnoreMode = "exact" | "extension";
export type OperationKind =
  | "checkout"
  | "update"
  | "delete"
  | "move"
  | "rename"
  | "switch"
  | "relocate"
  | "lock"
  | "unlock"
  | "cleanup"
  | "resolve"
  | "revert"
  | "recovery-restore"
  | "ignore"
  | "branch"
  | "tag"
  | "merge"
  | "property-set"
  | "property-delete"
  | "patch-apply"
  | "conflict-edit";

export interface OperationDetail {
  /** Stable semantic identifier. `label` remains a compatibility fallback only. */
  id?: OperationDetailId;
  label: string;
  value: string;
  tone?: "default" | "warning" | "danger";
}

/**
 * what a stored recovery copy is, in the shape the interface may see.
 *
 * Absolute source paths, the working-copy root, and the owning session are
 * deliberately absent: they stay in the private manifest. The interface only
 * needs the scope-relative targets, the footprint, and whether the copy can
 * still be restored.
 */
export interface RecoveryTargetSummary {
  /** Scope-relative POSIX path. */
  path: string;
  state: "captured" | "not-captured" | "failed";
  byteLength: number | null;
  sha256: string | null;
  captureMode: string;
  /** Property names whose original values are stored for this target. */
  properties: string[];
  /** The measured cause when the copy failed; omitted when it succeeded. */
  failedReason?: string;
}

export interface RecoveryRecordSummary {
  id: string;
  operationKind: string;
  planId: string;
  createdAt: string;
  updatedAt: string;
  state: string;
  reconciled: boolean;
  scopePath: string;
  targets: RecoveryTargetSummary[];
  /** Bytes held by this record's stored blobs. */
  bytes: number;
  /** Whether a restore may be offered, and why not when it may not. */
  restorable: boolean;
}

export interface RecoveryOverview {
  /** Where the copies live, so the interface can show and open the location. */
  directory: string;
  usedBytes: number;
  limitBytes: number | undefined;
  reclaimableBytes: number;
  recordCount: number;
  protectedCount: number;
  records: RecoveryRecordSummary[];
}

export interface OperationPreview {
  previewId: string;
  kind: OperationKind;
  expiresAt: string;
  title: string;
  description: string;
  paths: string[];
  details: OperationDetail[];
  warnings: string[];
  /** Locale-independent preview semantics for browser rendering and approval digesting. */
  presentation?: OperationPresentation;
  plan?: OperationPlan;
}

export type WritePreviewCategory = "commit" | "add" | "operation" | "conflict";

export interface WriteApprovalRequest {
  sessionId: string;
  previewId: string;
  expiresAt: string;
  operationDigest: string;
  category: WritePreviewCategory;
  kind: "commit" | "add" | OperationKind;
  title: string;
  description: string;
  paths: string[];
  details: OperationDetail[];
  warnings: string[];
  presentation?: OperationPresentation;
}

export type OperationRequest =
  | { kind: "checkout"; repositoryUrl: string; destination: string; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "update"; paths?: string[]; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "delete"; paths: string[] }
  | { kind: "move"; source: string; destination: string }
  | { kind: "rename"; source: string; name: string }
  | { kind: "switch"; path?: string; repositoryUrl: string; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "relocate"; fromRepositoryRoot: string; toRepositoryRoot: string }
  | { kind: "lock"; paths: string[]; message?: string }
  | { kind: "unlock"; paths: string[] }
  | { kind: "cleanup" }
  | { kind: "resolve"; paths: string[]; accept: ConflictResolutionChoice }
  | { kind: "revert"; paths: string[] }
  /**
   * put captured local content back. It is a normal reviewed write,
   * so it carries the recorded targets it is allowed to touch; the server
   * re-plans and re-verifies them before writing.
   */
  | { kind: "recovery-restore"; recoveryId: string; paths?: string[] }
  | { kind: "ignore"; paths: string[]; mode: IgnoreMode }
  | { kind: "branch"; sourceUrl: string; targetUrl: string; sourceRevision?: string; message: string }
  | { kind: "tag"; sourceUrl: string; targetUrl: string; sourceRevision?: string; message: string }
  | { kind: "merge"; sourceUrl: string; targetPath?: string; revisionRange: string }
  | { kind: "property-set"; paths: string[]; name: string; value: string; valueEncoding?: "utf8" | "base64" }
  | { kind: "property-delete"; paths: string[]; name: string }
  | { kind: "patch-apply"; patch: string; patchEncoding?: "utf8" | "base64"; strip?: number };
