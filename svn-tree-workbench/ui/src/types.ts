export interface WorkingCopyInfo {
  scopePath: string;
  workingCopyRoot: string;
  repositoryRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  revision: number;
}

export interface DetectedSvnClient {
  kind: "tortoise-svn" | "sliksvn" | "visualsvn" | "smartsvn";
  name: string;
  installPath: string;
  cliAvailable: boolean;
}

export interface SvnEnvironment {
  status: "ready" | "missing" | "unusable";
  checkedAt: string;
  svnExecutable?: string;
  svnVersion?: string;
  failureMessage?: string;
  clients: DetectedSvnClient[];
  packageManagers: ("winget" | "scoop" | "chocolatey")[];
}

export interface StatusItem {
  path: string;
  absolutePath: string;
  name: string;
  itemStatus: string;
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
  /** Scope-relative conflict artifact files SVN reports for this node; see server StatusItem. */
  conflictArtifacts?: string[];
  lock?: {
    owner: string;
    comment: string;
    created: string;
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

export interface StatusSnapshot {
  info: WorkingCopyInfo;
  generatedAt: string;
  hash: string;
  items: StatusItem[];
  tree: TreeNode[];
  unversionedExpansionIssues?: UnversionedExpansionIssue[];
}

/** `/api/status` and Refresh send status items only; the UI builds `tree`. */
export type StatusSnapshotPayload = Omit<StatusSnapshot, "tree">;

export interface CommitListSnapshot {
  revision: number;
  paths: string[];
  message: string;
}

export interface CommitListChange extends CommitListSnapshot {
  added: string[];
  removed: string[];
  skipped: string[];
}

export interface UnversionedExpansionIssue {
  path: string;
  reason: "limit" | "read-failed";
}

export interface ConflictOwner {
  kind: "working-copy" | "external";
  path: string;
  scopePath: string;
  workingCopyRoot: string;
}

export interface ConflictTarget {
  path: string;
  itemStatus: string;
  propertyStatus: string;
  treeConflicted: boolean;
  owner: ConflictOwner;
  /** Preserved from the last complete scan because the latest scan was partial. */
  stale?: boolean;
}

export interface ConflictScanIssue {
  ownerKind: ConflictOwner["kind"];
  ownerPath: string;
  stage: "identity" | "status" | "path-validation" | "limit";
  message: string;
}

export interface ConflictInventory {
  generatedAt: string;
  state: "complete" | "partial";
  conflicts: ConflictTarget[];
  issues: ConflictScanIssue[];
}

export interface RepositoryStatusItem extends StatusItem {
  repositoryItemStatus: string;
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

/** Outcome of the latest remote check, independent of retained result rows. */
export interface RepositoryCheckState {
  state: "unchecked" | "checking" | "complete" | "partial" | "failed" | "cancelled";
  issues?: { ownerPath: string; message: string }[];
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

export interface RevisionDetail extends LogEntry {
  tree: TreeNode[];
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
  | "lock"
  | "unlock"
  | "cleanup"
  | "resolve"
  | "revert"
  | "ignore"
  | "delete"
  | "move"
  | "rename"
  | "switch"
  | "relocate"
  | "branch"
  | "tag"
  | "merge"
  | "property-set"
  | "property-delete"
  | "patch-apply";

export interface OperationDetail {
  id?: OperationDetailId;
  label: string;
  value: string;
  tone?: "default" | "warning" | "danger";
}

/**
 * a stored recovery copy as the interface may see it. Absolute source
 * paths and the working-copy root stay server-side.
 */
export interface RecoveryTargetSummary {
  path: string;
  state: "captured" | "not-captured" | "failed";
  byteLength: number | null;
  sha256: string | null;
  captureMode: string;
  properties: string[];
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
  bytes: number;
  restorable: boolean;
}

export interface RecoveryOverview {
  directory: string;
  usedBytes: number;
  limitBytes?: number;
  reclaimableBytes: number;
  recordCount: number;
  protectedCount: number;
  records: RecoveryRecordSummary[];
}

/**
 * one directory level of the active scope, for choosing a path that
 * the change list cannot show because SVN reports it as clean.
 */
export interface LocalPathEntry {
  path: string;
  name: string;
  kind: "file" | "directory";
  isDirectory: boolean;
  isLink: boolean;
  size?: number;
  versioned: boolean;
  changed: boolean;
}

export interface LocalPathListing {
  path: string;
  incomplete: boolean;
  skipped: Array<{ name: string; reason: "administration" | "unreadable" }>;
  entries: LocalPathEntry[];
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
  presentation?: OperationPresentation;
  plan?: OperationPlan;
}

export type OperationRequest =
  | { kind: "checkout"; repositoryUrl: string; destination: string; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "update"; paths?: string[]; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "lock"; paths: string[]; message?: string }
  | { kind: "unlock"; paths: string[] }
  | { kind: "cleanup" }
  | { kind: "resolve"; paths: string[]; accept: ConflictResolutionChoice }
  | { kind: "revert"; paths: string[] }
  | { kind: "recovery-restore"; recoveryId: string; paths: string[] }
  | { kind: "ignore"; paths: string[]; mode: IgnoreMode }
  | { kind: "delete"; paths: string[] }
  | { kind: "move"; source: string; destination: string }
  | { kind: "rename"; source: string; name: string }
  | { kind: "switch"; path?: string; repositoryUrl: string; revision?: string; depth?: string; includeExternals?: boolean }
  | { kind: "relocate"; fromRepositoryRoot: string; toRepositoryRoot: string }
  | { kind: "branch"; sourceUrl: string; targetUrl: string; sourceRevision?: string; message: string }
  | { kind: "tag"; sourceUrl: string; targetUrl: string; sourceRevision?: string; message: string }
  | { kind: "merge"; sourceUrl: string; targetPath?: string; revisionRange: string }
  | { kind: "property-set"; paths: string[]; name: string; value: string; valueEncoding?: "utf8" | "base64" }
  | { kind: "property-delete"; paths: string[]; name: string }
  | { kind: "patch-apply"; patch: string; patchEncoding?: "utf8" | "base64"; strip?: number };

export interface BlameLine {
  lineNumber: number;
  revision?: number;
  author?: string;
  date?: string;
  text: string;
}

export interface BlameResult {
  target: string;
  startRevision: "BASE" | "HEAD" | number;
  endRevision: "BASE" | "HEAD" | number;
  encoding: "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "native";
  byteLength: number;
  sha256: string;
  eol: "lf" | "crlf" | "cr" | "mixed" | "none";
  endsWithNewline: boolean;
  lines: BlameLine[];
}

export interface SvnPropertyValue {
  name: string;
  encoding: "utf8" | "base64";
  value: string;
  byteLength: number;
  empty: boolean;
}

export interface SvnPropertyTarget {
  target: string;
  properties: SvnPropertyValue[];
}

export interface PatchExportResult {
  patch: string;
  patchBase64: string;
  byteLength: number;
  sha256: string;
  targets: string[];
}

export interface SessionResponse {
  sessionId: string;
  workingCopyId?: string;
  mode: "working-copy" | "checkout";
  basePath: string;
  readOnly: boolean;
  info?: WorkingCopyInfo;
  createdAt: string;
}

export interface AutomationProfile {
  id: string;
  label: string;
  extension: ".cmd" | ".bat" | ".ps1" | ".exe";
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
}

export interface AutomationProfileList {
  defaultProfileId?: string;
  profiles: AutomationProfile[];
}

export type AutomationScriptSelection = {
  cancelled: boolean;
  profiles: AutomationProfileList;
};

export interface WorkingCopyActivity {
  jobId: string;
  kind: string;
  state: OperationJobState;
  createdAt: string;
  finishedAt?: string;
}

export interface WorkingCopyRegistryEntry {
  id: string;
  label: string;
  scopePath: string;
  workingCopyRoot: string;
  repositoryRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  pinned: boolean;
  createdAt: string;
  lastOpenedAt: string;
}

export interface WorkingCopyEntry extends WorkingCopyRegistryEntry {
  sessionOpen: boolean;
  readOnly?: boolean;
  activity?: WorkingCopyActivity;
  registrationMissing?: boolean;
}

export interface WorkingCopyListResponse {
  activeWorkingCopyId?: string;
  entries: WorkingCopyEntry[];
}

export interface WorkingCopyActivationResponse {
  token: string;
  session: SessionResponse;
  entry: WorkingCopyRegistryEntry;
  workbenchWarning?: string;
}

type WorkingCopyOpenHandoff =
  | { token: string; session: SessionResponse }
  | { token?: undefined; session?: undefined };

export type WorkingCopySelectionResponse =
  | { cancelled: true }
  | ({
      cancelled: false;
      entry: WorkingCopyRegistryEntry;
      workbenchWarning?: string;
    } & WorkingCopyOpenHandoff);

export type WorkingCopyRelinkResponse =
  | { cancelled: true }
  | ({
      cancelled: false;
      replacedId: string;
      entry: WorkingCopyRegistryEntry;
      workbenchWarning?: string;
    } & WorkingCopyOpenHandoff);

export interface UiPreferences {
  workingCopyDiffVisible: boolean;
  revisionDiffVisible: boolean;
  locale: "zh-CN" | "en-US";
  updateCheckEnabled: boolean;
}

/** Release check result; mirrors server/src/update-check.ts. */
export interface UpdateStatus {
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  available: boolean;
  unseen: boolean;
  checkedAt?: string;
  failed: boolean;
}

export type DesktopUpdateFailure = "network" | "verify" | "unavailable" | "cancelled";
export type DesktopUpdateResult = { ok: true; version: string } | { ok: false; code: DesktopUpdateFailure };

/** In-app update controls the desktop preload exposes on an installed portable copy. */
export interface DesktopUpdateBridge {
  download(): Promise<DesktopUpdateResult>;
  cancel(): Promise<void>;
  install(): Promise<DesktopUpdateResult>;
  onProgress(listener: (progress: { received: number; total: number }) => void): () => void;
}

export type DesktopInstallState =
  | { phase: "idle" }
  | { phase: "downloading"; received: number; total: number }
  | { phase: "ready"; version: string }
  | { phase: "installing"; version: string }
  | { phase: "failed"; code: Exclude<DesktopUpdateFailure, "cancelled"> };

export type UiPreferenceKey = keyof UiPreferences;
export type UiPreferenceValue = UiPreferences[UiPreferenceKey];

export type OperationJobState = "queued" | "running" | "cancelling" | "succeeded" | "failed" | "cancelled";
export type OperationJobActivityState = "running" | "succeeded" | "warning" | "failed" | "cancelled";

export interface OperationJobEvent {
  sequence: number;
  at: string;
  kind: "state" | "stdout" | "stderr" | "message";
  state?: OperationJobState;
  activityState?: OperationJobActivityState;
  text?: string;
}

export interface OperationJobSnapshot {
  id: string;
  kind: string;
  /** the local resource this job writes, so state stays per copy. */
  resourceKey?: string;
  /** The preview that authorized this job, when the job executes a confirmed write preview. */
  planId?: string;
  state: OperationJobState;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  cancellable: boolean;
  progress: {
    phase: string;
    message: string;
    processedItems: number;
    currentPath?: string;
  };
  recentEvents: OperationJobEvent[];
  result?: {
    kind?: string;
    paths?: string[];
    revision?: number;
    info?: WorkingCopyInfo;
    workbenchWarning?: string;
    attachmentUncertain?: boolean;
    sessionInvalidated?: boolean;
    outcome?: OperationOutcome;
    /** The executed plan's recovery capability, so copy never promises more. */
    recovery?: RecoveryCapability;
    /**
     * the independent copy saved before this write, when one was taken.
     * Present only for operations that capture local content first.
     */
    recoveryId?: string;
    /** True only when the stored copy was verified usable after the write. */
    recoveryVerified?: boolean;
  };
  error?: string;
  errorCode?: "SVN_AUTH_REQUIRED" | "SVN_OUT_OF_DATE" | "SVN_COMMIT_CONFLICTED";
  resultMayBePartial: boolean;
  remoteOutcomeNeedsVerification: boolean;
}

export interface OperationJobEventTranscriptPage {
  events: OperationJobEvent[];
  requestedAfterSequence: number;
  nextAfterSequence: number;
  hasMore: boolean;
  truncated: boolean;
  droppedEventCount: number;
  droppedThroughSequence: number;
  oldestAvailableSequence: number | null;
  latestAvailableSequence: number | null;
}

export interface CredentialLeaseSummary {
  configured: boolean;
  username?: string;
  expiresAt?: string;
  repositoryRoot?: string;
}

export type ConflictAspect = "text" | "property" | "tree";
export type ConflictClassification = ConflictAspect | "combined";
export type ConflictArtifactRole = "working" | "base" | "mine" | "incoming" | "property-reject";
export type ConflictArtifactState = "text" | "binary" | "too-large" | "missing";
export type ConflictResolutionMode = "save" | "save-and-resolve";
export type ConflictMarkerChoice = "mine" | "incoming" | "both";

export interface ConflictVersion {
  side: string;
  kind: string;
  repositoryUrl: string;
  pathInRepository: string;
  revision?: number;
}

export interface PropertyConflict {
  operation: string;
  versions: ConflictVersion[];
  rejectArtifact?: string;
}

export interface TreeConflict {
  operation: string;
  action: string;
  reason: string;
  kind: string;
  victim: string;
  versions: ConflictVersion[];
}

export interface ConflictArtifact {
  role: ConflictArtifactRole;
  relativePath: string;
  state: ConflictArtifactState;
  byteLength: number;
  sha256?: string;
  encoding?: "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "native";
  eol?: "none" | "lf" | "crlf" | "mixed";
  text?: string;
  reason?: string;
}

export interface ConflictMarkerHunk {
  start: number;
  end: number;
  mine: string;
  base?: string;
  incoming: string;
  labels: {
    mine: string;
    base?: string;
    incoming: string;
  };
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
  treeConflicts: TreeConflict[];
  propertyConflicts: PropertyConflict[];
}

export interface ConflictWritePreview extends Omit<OperationPreview, "kind"> {
  kind: "conflict-edit";
}

export interface RepositoryLock {
  token: string;
  owner: string;
  comment: string;
  created: string;
  expires?: string;
}

export interface RepositoryEntry {
  name: string;
  path: string;
  kind: "file" | "dir";
  url: string;
  resolvedUrl: string;
  size?: number;
  lastChangedRevision: number;
  author: string;
  date: string;
  lock?: RepositoryLock;
}

export interface RepositoryListing {
  repositoryRoot: string;
  repositoryUuid: string;
  path: string;
  url: string;
  resolvedUrl: string;
  revision: number;
  pegRevision: number;
  parentPath?: string;
  entries: RepositoryEntry[];
}

export interface RepositoryFilePreview {
  repositoryRoot: string;
  repositoryUuid: string;
  path: string;
  url: string;
  resolvedUrl: string;
  revision: number;
  pegRevision: number;
  size?: number;
  mimeType?: string;
  contentKind: "text" | "binary" | "unknown";
  binary: boolean;
  tooLarge: boolean;
  text?: string;
  encoding?: "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "native";
  eol?: "none" | "lf" | "crlf" | "cr" | "mixed";
  sha256?: string;
}
import type {
  OperationDetailId,
  OperationPresentation,
} from "../../shared/operation-presentation.js";
import type { OperationOutcome, OperationPlan, RecoveryCapability } from "../../shared/operation-plan.js";
