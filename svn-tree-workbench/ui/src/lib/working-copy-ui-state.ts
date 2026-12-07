import {
  CHANGE_SUMMARY_FILTERS,
  DEFAULT_CHANGE_KIND_FILTERS,
  DEFAULT_CHANGE_SUMMARY_FILTERS,
  type ChangeKindFilter,
  type ChangeSummaryTone,
} from "./change-summary.js";
import {
  COMMIT_COMPOSER_DEFAULT_HEIGHT,
  CHANGES_SPLIT_DEFAULT_RATIO,
  clampChangesSplitRatio,
  normalizeStoredCommitComposerHeight,
} from "./change-layout.js";
import { scopedSessionStorageKey } from "./storage-keys.js";
import type { ResultJoinOrder } from "./conflict-navigation.js";
import type { TreeViewMode } from "./tree.js";

const WORKING_COPY_UI_STATE_KEY = "svn-tree-workbench:working-copy-ui-state.v1";
const GLOBAL_LAYOUT_STATE_KEY = "svn-tree-workbench:global-layout.v1";
const MAX_PATH_COUNT = 10_000;
const MAX_PATH_LENGTH = 4_096;
const MAX_COMMIT_MESSAGE_LENGTH = 1_048_576;
const MAX_DRAFT_REVISION = 2_147_483_647;
const MAX_JOB_ID_LENGTH = 128;

const WORKBENCH_VIEWS = ["changes", "incoming", "conflicts", "log", "repository", "tools"] as const;
const REPOSITORY_TOOL_TABS = ["branch-tag", "merge", "blame", "properties", "patch"] as const;
const CHANGE_SUMMARY_TONES: readonly ChangeSummaryTone[] = CHANGE_SUMMARY_FILTERS;
const CHANGE_KIND_FILTERS: readonly ChangeKindFilter[] = ["files", "directories"];
const TREE_VIEW_MODES: readonly TreeViewMode[] = ["tree", "flat"];
const RESULT_JOIN_ORDERS: readonly ResultJoinOrder[] = ["mine-first", "incoming-first"];
const LEGACY_DEFAULT_CHANGE_SUMMARY_FILTERS: readonly ChangeSummaryTone[] = [
  "modified",
  "added",
  "deleted",
  "conflicted",
  "locked",
];

export type StoredWorkbenchView = typeof WORKBENCH_VIEWS[number];
export type StoredRepositoryToolsTab = typeof REPOSITORY_TOOL_TABS[number];

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface WorkingCopyUiStateContext {
  scopeId: string;
  repositoryUuid: string;
}

export interface WorkingCopyShellState {
  view: StoredWorkbenchView;
  repositoryToolsTab: StoredRepositoryToolsTab;
  changeFilters: ChangeSummaryTone[];
  changeKindFilters: ChangeKindFilter[];
  includeExternals: boolean;
}

export interface WorkingCopyChangesState {
  treeStateInitialized: boolean;
  includedForCommit: string[];
  expandedPaths: string[];
  commitMessage: string;
  sharedMessageInitialized?: boolean;
  sharedMessagePending?: boolean;
  sharedMessageBaseRevision?: number | null;
  sharedMessageRequiresReview?: boolean;
  diffPath: string;
  commitDraftRevision: number;
  pendingCommit: {
    jobId: string;
    draftRevision: number;
  } | null;
}

export interface WorkingCopyUiState {
  version: 2;
  repositoryUuid: string;
  shell: WorkingCopyShellState;
  changes: WorkingCopyChangesState;
}

export interface WorkingCopyUiStatePatch {
  shell?: Partial<WorkingCopyShellState>;
  changes?: Partial<WorkingCopyChangesState>;
}

export interface GlobalLayoutState {
  version: 2;
  changeViewMode: TreeViewMode;
  stagedViewMode: TreeViewMode;
  commitComposerHeight: number;
  /** Share of the changes areas given to the upper remaining-changes area. */
  changesSplitRatio: number;
  /** Which side of a conflict block comes first when both are accepted. */
  conflictJoinOrder: ResultJoinOrder;
  /** Width in pixels of the Conflict Editor's path column. */
  conflictPathsWidth: number;
}

export const CONFLICT_PATHS_MIN_WIDTH = 180;
export const CONFLICT_PATHS_MAX_WIDTH = 900;
export const CONFLICT_PATHS_DEFAULT_WIDTH = 300;

export function clampConflictPathsWidth(width: number): number {
  if (!Number.isFinite(width)) return CONFLICT_PATHS_DEFAULT_WIDTH;
  return Math.round(Math.min(CONFLICT_PATHS_MAX_WIDTH, Math.max(CONFLICT_PATHS_MIN_WIDTH, width)));
}

export const DEFAULT_GLOBAL_LAYOUT_STATE: Readonly<GlobalLayoutState> = Object.freeze({
  version: 2,
  changeViewMode: "tree",
  stagedViewMode: "flat",
  commitComposerHeight: COMMIT_COMPOSER_DEFAULT_HEIGHT,
  changesSplitRatio: CHANGES_SPLIT_DEFAULT_RATIO,
  conflictJoinOrder: "mine-first",
  conflictPathsWidth: CONFLICT_PATHS_DEFAULT_WIDTH,
});

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function enumValue<T extends string>(value: unknown, values: readonly T[], fallback: T): T {
  return typeof value === "string" && values.includes(value as T) ? value as T : fallback;
}

function stringValue(value: unknown, fallback = "", maximumLength = MAX_PATH_LENGTH): string {
  return typeof value === "string" ? value.slice(0, maximumLength) : fallback;
}

function uniqueStrings(value: unknown, maximumCount = MAX_PATH_COUNT): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== "string") continue;
    const normalized = candidate.slice(0, MAX_PATH_LENGTH);
    if (!normalized) continue;
    unique.add(normalized);
    if (unique.size >= maximumCount) break;
  }
  return [...unique];
}

function uniqueEnums<T extends string>(value: unknown, values: readonly T[], fallback: readonly T[]): T[] {
  if (!Array.isArray(value)) return [...fallback];
  const filtered = [...new Set(value.filter((candidate): candidate is T => (
    typeof candidate === "string" && values.includes(candidate as T)
  )))];
  return filtered;
}

function sameEnumSet<T extends string>(left: readonly T[], right: readonly T[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

function normalizedChangeSummaryFilters(value: unknown): ChangeSummaryTone[] {
  const filters = uniqueEnums(value, CHANGE_SUMMARY_TONES, DEFAULT_CHANGE_SUMMARY_FILTERS);
  return sameEnumSet(filters, LEGACY_DEFAULT_CHANGE_SUMMARY_FILTERS)
    ? [...DEFAULT_CHANGE_SUMMARY_FILTERS]
    : filters;
}

function finiteNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function sameRepository(left: string, right: string): boolean {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

function pendingCommitValue(value: unknown): WorkingCopyChangesState["pendingCommit"] {
  const source = record(value);
  if (
    typeof source?.jobId !== "string"
    || !source.jobId
    || source.jobId.length > MAX_JOB_ID_LENGTH
    || typeof source.draftRevision !== "number"
    || !Number.isSafeInteger(source.draftRevision)
    || source.draftRevision < 0
    || source.draftRevision > MAX_DRAFT_REVISION
  ) {
    return null;
  }
  return {
    jobId: source.jobId,
    draftRevision: source.draftRevision,
  };
}

function defaultWorkingCopyUiState(context: WorkingCopyUiStateContext): WorkingCopyUiState {
  return {
    version: 2,
    repositoryUuid: context.repositoryUuid,
    shell: {
      view: "changes",
      repositoryToolsTab: "branch-tag",
      changeFilters: [...DEFAULT_CHANGE_SUMMARY_FILTERS],
      changeKindFilters: [...DEFAULT_CHANGE_KIND_FILTERS],
      includeExternals: true,
    },
    changes: {
      treeStateInitialized: false,
      includedForCommit: [],
      expandedPaths: [],
      commitMessage: "",
      diffPath: "",
      commitDraftRevision: 0,
      pendingCommit: null,
    },
  };
}

function normalizeWorkingCopyUiState(
  value: unknown,
  context: WorkingCopyUiStateContext,
): WorkingCopyUiState | undefined {
  const source = record(value);
  if (source?.version !== 1 && source?.version !== 2) return undefined;
  if (typeof source.repositoryUuid !== "string") return undefined;
  if (!sameRepository(source.repositoryUuid, context.repositoryUuid)) return undefined;
  const defaults = defaultWorkingCopyUiState(context);
  const shell = record(source.shell);
  const changes = record(source.changes);
  // v1 stored the commit draft as selectedPaths and tracked the retired
  // Selected-panel expansion in selectedExpandedPaths; v2 renamed the draft to
  // includedForCommit and dropped the panel expansion entirely.
  const includedForCommit = source.version === 1
    ? uniqueStrings(changes?.selectedPaths)
    : uniqueStrings(changes?.includedForCommit);
  return {
    version: 2,
    repositoryUuid: context.repositoryUuid,
    shell: {
      view: enumValue(shell?.view, WORKBENCH_VIEWS, defaults.shell.view),
      repositoryToolsTab: enumValue(
        shell?.repositoryToolsTab,
        REPOSITORY_TOOL_TABS,
        defaults.shell.repositoryToolsTab,
      ),
      changeFilters: normalizedChangeSummaryFilters(shell?.changeFilters),
      changeKindFilters: uniqueEnums(
        shell?.changeKindFilters,
        CHANGE_KIND_FILTERS,
        DEFAULT_CHANGE_KIND_FILTERS,
      ),
      includeExternals: typeof shell?.includeExternals === "boolean"
        ? shell.includeExternals
        : defaults.shell.includeExternals,
    },
    changes: {
      treeStateInitialized: changes?.treeStateInitialized === true,
      includedForCommit,
      expandedPaths: uniqueStrings(changes?.expandedPaths),
      commitMessage: stringValue(changes?.commitMessage, "", MAX_COMMIT_MESSAGE_LENGTH),
      sharedMessageInitialized: changes?.sharedMessageInitialized === true,
      sharedMessagePending: changes?.sharedMessagePending === true,
      ...(changes?.sharedMessageRequiresReview === true ? { sharedMessageRequiresReview: true } : {}),
      sharedMessageBaseRevision: typeof changes?.sharedMessageBaseRevision === "number" && Number.isSafeInteger(changes.sharedMessageBaseRevision) && changes.sharedMessageBaseRevision >= 0 ? changes.sharedMessageBaseRevision : null,
      diffPath: stringValue(changes?.diffPath),
      commitDraftRevision: finiteNumber(
        changes?.commitDraftRevision,
        defaults.changes.commitDraftRevision,
        0,
        MAX_DRAFT_REVISION,
      ),
      pendingCommit: pendingCommitValue(changes?.pendingCommit),
    },
  };
}

export function workingCopyUiStateStorageKey(scopeId: string): string {
  return scopedSessionStorageKey(WORKING_COPY_UI_STATE_KEY, scopeId);
}

export function readWorkingCopyUiState(
  storage: StorageLike,
  context: WorkingCopyUiStateContext,
): WorkingCopyUiState | undefined {
  try {
    const serialized = storage.getItem(workingCopyUiStateStorageKey(context.scopeId));
    return serialized ? normalizeWorkingCopyUiState(JSON.parse(serialized), context) : undefined;
  } catch {
    return undefined;
  }
}

export function updateWorkingCopyUiState(
  storage: StorageLike,
  context: WorkingCopyUiStateContext,
  patch: WorkingCopyUiStatePatch,
): WorkingCopyUiState {
  const current = readWorkingCopyUiState(storage, context) ?? defaultWorkingCopyUiState(context);
  const next = normalizeWorkingCopyUiState({
    ...current,
    shell: { ...current.shell, ...patch.shell },
    changes: { ...current.changes, ...patch.changes },
  }, context) ?? defaultWorkingCopyUiState(context);
  try {
    storage.setItem(workingCopyUiStateStorageKey(context.scopeId), JSON.stringify(next));
  } catch {
    // UI continuity is best-effort and must never block SVN work.
  }
  return next;
}

export function clearWorkingCopyUiState(storage: StorageLike, scopeId: string): void {
  try {
    storage.removeItem(workingCopyUiStateStorageKey(scopeId));
  } catch {
    // Ignore unavailable or quota-restricted browser storage.
  }
}

export function updateWorkingCopyCommitDraft(
  storage: StorageLike,
  context: WorkingCopyUiStateContext,
  patch: Pick<Partial<WorkingCopyChangesState>, "includedForCommit" | "commitMessage">,
): WorkingCopyUiState {
  const current = readWorkingCopyUiState(storage, context) ?? defaultWorkingCopyUiState(context);
  const nextRevision = current.changes.commitDraftRevision >= MAX_DRAFT_REVISION
    ? 0
    : current.changes.commitDraftRevision + 1;
  return updateWorkingCopyUiState(storage, context, {
    changes: {
      ...patch,
      commitDraftRevision: nextRevision,
    },
  });
}

export function markWorkingCopyCommitStarted(
  storage: StorageLike,
  context: WorkingCopyUiStateContext,
  jobId: string,
  draftRevision: number,
): boolean {
  const current = readWorkingCopyUiState(storage, context);
  if (
    !current
    || !jobId
    || jobId.length > MAX_JOB_ID_LENGTH
    || current.changes.commitDraftRevision !== draftRevision
  ) {
    return false;
  }
  updateWorkingCopyUiState(storage, context, {
    changes: {
      pendingCommit: { jobId, draftRevision },
    },
  });
  return true;
}

export function settleWorkingCopyCommit(
  storage: StorageLike,
  context: WorkingCopyUiStateContext,
  jobId: string,
  succeeded: boolean,
): boolean {
  const current = readWorkingCopyUiState(storage, context);
  const pending = current?.changes.pendingCommit;
  if (!current || !pending || pending.jobId !== jobId) return false;
  const clearDraft = succeeded
    && current.changes.commitDraftRevision === pending.draftRevision;
  updateWorkingCopyUiState(storage, context, {
    changes: clearDraft
      ? {
          includedForCommit: [],
          commitMessage: "",
          commitDraftRevision: pending.draftRevision >= MAX_DRAFT_REVISION
            ? 0
            : pending.draftRevision + 1,
          pendingCommit: null,
        }
      : { pendingCommit: null },
  });
  return clearDraft;
}

function normalizeGlobalLayoutState(value: unknown): GlobalLayoutState {
  const source = record(value);
  // v1 also stored selectedChangeViewMode and changeSplitRatio; both were
  // dropped with the old dual-list layout, and the restored staging split
  // starts from the default rather than re-reading that retired key.
  return {
    version: 2,
    changeViewMode: enumValue(
      source?.changeViewMode,
      TREE_VIEW_MODES,
      DEFAULT_GLOBAL_LAYOUT_STATE.changeViewMode,
    ),
    stagedViewMode: enumValue(source?.stagedViewMode, TREE_VIEW_MODES, DEFAULT_GLOBAL_LAYOUT_STATE.stagedViewMode),
    commitComposerHeight: normalizeStoredCommitComposerHeight(source?.commitComposerHeight),
    changesSplitRatio: clampChangesSplitRatio(
      typeof source?.changesSplitRatio === "number"
        ? source.changesSplitRatio
        : DEFAULT_GLOBAL_LAYOUT_STATE.changesSplitRatio,
    ),
    conflictJoinOrder: enumValue(
      source?.conflictJoinOrder,
      RESULT_JOIN_ORDERS,
      DEFAULT_GLOBAL_LAYOUT_STATE.conflictJoinOrder,
    ),
    conflictPathsWidth: clampConflictPathsWidth(
      typeof source?.conflictPathsWidth === "number"
        ? source.conflictPathsWidth
        : DEFAULT_GLOBAL_LAYOUT_STATE.conflictPathsWidth,
    ),
  };
}

export function readGlobalLayoutState(storage: StorageLike): GlobalLayoutState {
  try {
    const serialized = storage.getItem(GLOBAL_LAYOUT_STATE_KEY);
    return serialized
      ? normalizeGlobalLayoutState(JSON.parse(serialized))
      : { ...DEFAULT_GLOBAL_LAYOUT_STATE };
  } catch {
    return { ...DEFAULT_GLOBAL_LAYOUT_STATE };
  }
}

export function updateGlobalLayoutState(
  storage: StorageLike,
  patch: Partial<Omit<GlobalLayoutState, "version">>,
): GlobalLayoutState {
  const next = normalizeGlobalLayoutState({ ...readGlobalLayoutState(storage), ...patch });
  try {
    storage.setItem(GLOBAL_LAYOUT_STATE_KEY, JSON.stringify(next));
  } catch {
    // UI continuity is best-effort and must never block SVN work.
  }
  return next;
}
