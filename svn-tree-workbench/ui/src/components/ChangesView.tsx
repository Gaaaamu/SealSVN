import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { type ApiClient } from "../api";
import type { FileDiff, OperationJobSnapshot, OperationKind, StatusItem, StatusSnapshot, TreeNode } from "../types";
import type { RepositoryLockState } from "../lib/repository-locks";
import { useRepositoryLocks } from "../hooks/useRepositoryLocks";
import {
  allChangeSummaryFiltersSelected,
  DEFAULT_CHANGE_KIND_FILTERS,
  matchesChangeKindFilter,
  matchesChangeSummaryFilter,
  type ChangeKindFilter,
  type ChangeSummaryTone,
} from "../lib/change-summary";
import {
  allChangedPaths,
  changedPaths,
  defaultExpandedDirectoryIds,
  directoryIds,
  filterTree,
  selectTreePaths,
  type TreeViewMode,
} from "../lib/tree";
import {
  readGlobalLayoutState,
  readWorkingCopyUiState,
  updateGlobalLayoutState,
  updateWorkingCopyCommitDraft,
  updateWorkingCopyUiState,
  type WorkingCopyUiStateContext,
} from "../lib/working-copy-ui-state";
import { useSystemFileIcons } from "../lib/system-file-icons";
import { documentTranslator } from "../i18n";
import { changePreviewContextSignature } from "../lib/change-preview";
import {
  commitInclusionCounts,
  withRequiredAddedParentPaths,
} from "../lib/commit-selection";
import {
  resolveActionAvailability,
  type ActionAvailability,
  type ActionAvailabilityBlockReason,
  type ActionAvailabilityKind,
} from "../lib/action-availability";
import { hiddenConflictArtifacts } from "../lib/conflict-artifacts";
import {
  EMPTY_SELECTION_ACTION_TARGETS,
  selectionActionTargets,
  type SelectionActionTargets,
} from "../lib/selection-targets";
import { splitCommitConfirmation, useCommitConfirmation } from "../hooks/useCommitConfirmation";
import { useSharedCommitDraft } from "../hooks/useSharedCommitDraft";
import { CommitDraftStatus } from "./CommitDraftStatus";
import { useSynchronousStoredValue } from "../hooks/useSynchronousStoredValue";
import type { MessageKey } from "../i18n/types";
import type {
  AcquireWriteIntent,
  ReleaseWriteIntent,
  RequestCredentials,
  WriteIntentLease,
} from "../lib/write-intent";
import { createPointerDragController } from "../lib/pointer-drag";
import {
  COMMIT_COMPOSER_MAX_HEIGHT,
  COMMIT_COMPOSER_MIN_HEIGHT,
  CHANGES_SPLIT_MAX_RATIO,
  CHANGES_SPLIT_MIN_RATIO,
  clampChangesSplitRatio,
  clampCommitComposerHeight,
  maximumCommitComposerHeight,
  observeCommitComposerPanel,
} from "../lib/change-layout";
import { ActionMenu, Button, ContextMenu, Icon, IconButton, ToolbarSearch, type ActionMenuItem } from "./primitives";
import { revealLocalPath } from "../lib/file-explorer";
import { VirtualTree } from "./VirtualTree";
import { DiffPanel } from "./DiffPanel";
import { ConfirmDialog } from "./ConfirmDialog";
import { CommitComposer } from "./CommitComposer";
import { CommitReviewDialog } from "./CommitReviewDialog";

const COMMIT_COMPOSER_KEYBOARD_STEP = 16;

export interface ChangesViewProps {
  api: ApiClient;
  snapshot: StatusSnapshot;
  repository?: RepositoryLockState;
  refreshing: boolean;
  readOnly: boolean;
  changeFilters: ReadonlySet<ChangeSummaryTone>;
  changeKindFilters: ReadonlySet<ChangeKindFilter>;
  diffVisible: boolean;
  onDiffVisibleChange: (visible: boolean) => void;
  onRefresh: () => Promise<void>;
  onNotice: (message: string, tone?: "success" | "error") => void;
  onOperation: (kind: OperationKind, paths?: string[]) => void;
  /**
   * The visible∩selected targets of the area the user last worked in, so the
   * application menu can act on the same object as the toolbar and the row
   * context menu; cleared on unmount so no other view inherits the selection.
   */
  onActionTargetsChange?: (targets: SelectionActionTargets) => void;
  onAcquireWriteIntent: AcquireWriteIntent;
  onReleaseWriteIntent: ReleaseWriteIntent;
  onJobStarted: (
    job: OperationJobSnapshot,
    authenticationRetry?: () => Promise<void>,
    commitDraftRevision?: number,
    writeIntent?: WriteIntentLease,
  ) => void;
  onAuthRequired: RequestCredentials;
  storageScopeId: string;
  commitCompletionKey: number;
}

function availabilityReasonKey(
  kind: ActionAvailabilityKind,
  reason: ActionAvailabilityBlockReason,
  partial = false,
): MessageKey {
  if (reason === "unversioned-required") return "changes.availability.addUnversioned";
  if (reason === "conflict-resolution-required") return "changes.availability.commitConflicted";
  if (kind !== "revert") return "changes.availability.commitVersioned";
  // A partly revertable selection still runs, so the note says what stays
  // untouched instead of claiming the action is refused.
  return partial ? "changes.availability.revertVersionedPartial" : "changes.availability.revertVersioned";
}

function TreeViewModeButton({
  viewMode,
  onChange,
}: {
  viewMode: TreeViewMode;
  onChange: (viewMode: TreeViewMode) => void;
}) {
  const t = documentTranslator();
  return (
    <Button
      compact
      icon="list-flat"
      pressed={viewMode === "flat"}
      title={t("changes.flatViewTitle")}
      aria-label={t("changes.flatView")}
      onClick={() => onChange(viewMode === "tree" ? "flat" : "tree")}
    >
      {t("changes.flatView")}
    </Button>
  );
}

// Staging model: the server's durable commit list is the single commit
// set, projected into two mutually exclusive areas over the same status
// snapshot — the lower "ready to commit" area holds C ∩ P, the upper area the
// remaining C − P. Row selection and checkboxes form one per-area batch
// selection that feeds the move buttons and the SVN action menus; moving
// between areas only edits the draft set, never the working copy.
export function ChangesView({
  api,
  snapshot,
  repository,
  refreshing,
  readOnly,
  changeFilters,
  changeKindFilters,
  diffVisible,
  onDiffVisibleChange,
  onRefresh,
  onNotice,
  onOperation,
  onActionTargetsChange,
  onAcquireWriteIntent,
  onReleaseWriteIntent,
  onJobStarted,
  onAuthRequired,
  storageScopeId,
  commitCompletionKey,
}: ChangesViewProps) {
  const t = documentTranslator();
  const repositoryLocks = useRepositoryLocks(snapshot.info, repository);
  // Unversioned contents are listed in full and open level by level. Only a
  // directory past the item ceiling stays one node, noted on its row; only
  // unreadable directories need a retry.
  const unreadableIssues = useMemo(
    () => (snapshot.unversionedExpansionIssues ?? []).filter((issue) => issue.reason !== "limit"),
    [snapshot.unversionedExpansionIssues],
  );
  const oversizedPaths = useMemo(
    () => new Set((snapshot.unversionedExpansionIssues ?? []).filter((issue) => issue.reason === "limit").map((issue) => issue.path)),
    [snapshot.unversionedExpansionIssues],
  );
  // Folders the user does not follow are left out of this view by the server;
  // the list is a local setting of this working copy, never an SVN change.
  const [unfollowed, setUnfollowed] = useState<string[]>([]);
  useEffect(() => {
    let current = true;
    void Promise.resolve()
      .then(() => api.changeFocus())
      .then((focus) => { if (current) setUnfollowed(focus.unfollowed); }, () => undefined);
    return () => { current = false; };
  }, [api, snapshot.info.scopePath]);
  const changeFocus = useCallback(async (change: { unfollow: string } | { follow: string }) => {
    try {
      setUnfollowed((await api.setChangeFocus(change)).unfollowed);
      await onRefresh();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error), "error");
    }
  }, [api, onNotice, onRefresh]);
  const stateContext = useMemo<WorkingCopyUiStateContext>(() => ({
    scopeId: storageScopeId,
    repositoryUuid: snapshot.info.repositoryUuid,
  }), [snapshot.info.repositoryUuid, storageScopeId]);
  const initialStoredState = useMemo(
    () => readWorkingCopyUiState(window.sessionStorage, stateContext),
    [stateContext],
  );
  const persistChanges = useCallback((
    patch: Parameters<typeof updateWorkingCopyUiState>[2]["changes"],
  ) => {
    if (patch) updateWorkingCopyUiState(window.sessionStorage, stateContext, { changes: patch });
  }, [stateContext]);
  const { controller: sharedDraft, recovery: messageRecovery, message, setMessage } = useSharedCommitDraft(api, stateContext, onNotice, readOnly, onRefresh);
  const included = useMemo(() => new Set(sharedDraft.draft.paths), [sharedDraft.draft.paths]);
  const commitListLoaded = sharedDraft.loaded;
  const includedReference = useRef(included);
  includedReference.current = included;
  const changeCommitList = useCallback(async (mode: "add" | "remove", paths: string[]) => {
    if (!paths.length) return true;
    try {
      const changed = await sharedDraft.change(mode, paths);
      if (changed) updateWorkingCopyCommitDraft(window.sessionStorage, stateContext, {});
      return changed;
    } catch (error) {
      onNotice(error instanceof Error ? error.message : String(error), "error");
      return false;
    }
  }, [sharedDraft, onNotice, stateContext]);
  useEffect(() => {
    const oldSelections = initialStoredState?.changes.includedForCommit ?? [];
    const oldPaths = oldSelections.filter((item) => snapshot.items.some((status) => status.path === item));
    const unavailable = oldSelections.filter((item) => !oldPaths.includes(item));
    if (unavailable.length) setDroppedPaths((current) => [...new Set([...current, ...unavailable])]);
    if (!oldSelections.length || readOnly) return;
    void (async () => {
      try {
        if (oldPaths.length) await api.changeCommitList("add", oldPaths);
        updateWorkingCopyUiState(window.sessionStorage, stateContext, { changes: { includedForCommit: [] } });
        await sharedDraft.refresh();
      } catch (error) { onNotice(error instanceof Error ? error.message : String(error), "error"); }
    })();
  }, [api, initialStoredState, stateContext, sharedDraft, readOnly]);
  const [expanded, setExpanded] = useSynchronousStoredValue(
    () => new Set(initialStoredState?.changes.treeStateInitialized
      ? initialStoredState.changes.expandedPaths
      : defaultExpandedDirectoryIds(snapshot.tree)),
    (value) => persistChanges({ treeStateInitialized: true, expandedPaths: [...value] }),
  );
  // Per-area batch selection (highlight, move buttons, context-menu targets)
  // is session-only; the commit set itself is the persisted `included` above.
  const [restSelection, setRestSelection] = useState<Set<string>>(new Set());
  const [stagedSelection, setStagedSelection] = useState<Set<string>>(new Set());
  const [workingFilter, setWorkingFilter] = useState("");
  const initialLayout = useMemo(() => readGlobalLayoutState(window.localStorage), []);
  const [workingViewMode, setWorkingViewMode] = useSynchronousStoredValue<TreeViewMode>(
    () => initialLayout.changeViewMode,
    (value) => { updateGlobalLayoutState(window.localStorage, { changeViewMode: value }); },
  );
  const [stagedViewMode, setStagedViewMode] = useSynchronousStoredValue<TreeViewMode>(
    () => initialLayout.stagedViewMode,
    (value) => { updateGlobalLayoutState(window.localStorage, { stagedViewMode: value }); },
  );
  const [stagedExpanded, setStagedExpanded] = useState(() => new Set(defaultExpandedDirectoryIds(snapshot.tree)));
  const [diff, setDiff] = useState<FileDiff>();
  const [diffPath, setDiffPath] = useSynchronousStoredValue(
    () => initialStoredState?.changes.diffPath ?? "",
    (value) => persistChanges({ diffPath: value }),
  );
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string>();
  const previewContextSignature = changePreviewContextSignature(
    included,
    message,
    snapshot.hash,
  );
  const previewContext = useMemo(
    () => Object.freeze({ signature: previewContextSignature }),
    [previewContextSignature],
  );
  const {
    taskIntent,
    confirmation,
    confirmationFailure,
    confirmBusy,
    previewPending,
    confirmationDismissed,
    addedPaths,
    previewCommit: requestCommitPreview,
    previewAdd: requestAddPreview,
    executeConfirmation,
    retryConfirmation,
    cancelConfirmation,
  } = useCommitConfirmation({
    api,
    context: previewContext,
    draftMessage: message,
    stateContext,
    t,
    onNotice,
    onRefresh,
    onJobStarted: (job, authenticationRetry, commitDraftRevision, writeIntent) => {
      onJobStarted(job, authenticationRetry, commitDraftRevision, writeIntent);
    },
    onAuthRequired,
    onAcquireWriteIntent,
    onReleaseWriteIntent,
  });
  // Keep consequence warnings and standalone Add previews in their dedicated confirmation.
  const { review: reviewConfirmation, dialog: dialogConfirmation } = splitCommitConfirmation(confirmation);
  const reviewOpen = Boolean(taskIntent && !dialogConfirmation);
  const persistComposerHeight = useCallback((value: number) => {
    updateGlobalLayoutState(window.localStorage, { commitComposerHeight: value });
  }, []);
  const [composerHeight, setComposerHeight] = useSynchronousStoredValue(
    () => initialLayout.commitComposerHeight,
    persistComposerHeight,
  );
  const [stagingSplit, setStagingSplit] = useSynchronousStoredValue(
    () => initialLayout.changesSplitRatio,
    (value) => { updateGlobalLayoutState(window.localStorage, { changesSplitRatio: value }); },
  );
  const [composerMaxHeight, setComposerMaxHeight] = useState(COMMIT_COMPOSER_MAX_HEIGHT);
  const mainPanelRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const diffRequestId = useRef(0);
  const previousCommitCompletionKey = useRef(commitCompletionKey);
  const initialStatePersisted = useRef(false);
  const pointerDragController = useMemo(() => createPointerDragController(window), []);
  const systemIcons = useSystemFileIcons(api, snapshot.tree);

  useEffect(() => {
    const mainPanel = mainPanelRef.current;
    if (!mainPanel) return;
    return observeCommitComposerPanel(mainPanel, (maximum) => {
      setComposerMaxHeight(maximum);
      setComposerHeight((current) => clampCommitComposerHeight(current, maximum));
    });
  }, [setComposerHeight]);

  useEffect(() => {
    try {
      const legacyScope = snapshot.info.scopePath.toLocaleLowerCase();
      window.localStorage.removeItem(`svn-tree:selected:${legacyScope}`);
      window.localStorage.removeItem(`svn-tree:expanded:${legacyScope}`);
      window.localStorage.removeItem(`svn-tree:selected-expanded:${legacyScope}`);
    } catch {
      // Legacy cleanup is best-effort.
    }
  }, [snapshot.info.scopePath]);

  useEffect(() => {
    if (previousCommitCompletionKey.current === commitCompletionKey) return;
    previousCommitCompletionKey.current = commitCompletionKey;
    setDroppedPaths([]);
    void sharedDraft.refresh();
  }, [commitCompletionKey, sharedDraft]);

  useEffect(() => {
    if (initialStatePersisted.current) return;
    initialStatePersisted.current = true;
    persistChanges({
      treeStateInitialized: true,
      expandedPaths: [...expanded],
      diffPath,
    });
  }, [diffPath, expanded, message, persistChanges]);

  const [droppedPaths, setDroppedPaths] = useState<string[]>([]);
  const changedPathSet = useMemo(() => new Set(snapshot.items.map((item) => item.path)), [snapshot]);
  const commitSettledKeyReference = useRef(commitCompletionKey);
  useEffect(() => {
    // Included paths that vanished from the status are dropped; required added
    // parents are dependencies (shown from the preview plan), never re-added.
    // A successful commit clears the draft through commitCompletionKey, so
    // removals observed in the same settle are that commit's own paths, not
    // drift, and must not raise the notice.
    const settleChanged = commitSettledKeyReference.current !== commitCompletionKey;
    commitSettledKeyReference.current = commitCompletionKey;
    const removed = [...includedReference.current].filter((itemPath) => !changedPathSet.has(itemPath));
    const pruneSelection = (current: Set<string>) => {
      const next = new Set([...current].filter((itemPath) => changedPathSet.has(itemPath)));
      return next.size === current.size ? current : next;
    };
    setRestSelection(pruneSelection);
    setStagedSelection(pruneSelection);
    if (diffPath && !changedPathSet.has(diffPath)) {
      setDiffPath("");
      setDiff(undefined);
      setDiffError(undefined);
    }
    if (removed.length > 0 && !settleChanged) {
      setDroppedPaths((current) => [...new Set([...current, ...removed])]);
    }
  }, [snapshot.hash]);

  const changeFilteredTree = useMemo(() => {
    const matchingPaths = new Set(
      snapshot.items
        .filter((item) => matchesChangeSummaryFilter(item, changeFilters, repositoryLocks) && matchesChangeKindFilter(item, changeKindFilters))
        .map((item) => item.path),
    );
    return selectTreePaths(snapshot.tree, matchingPaths);
  }, [snapshot.tree, snapshot.items, changeFilters, changeKindFilters, repositoryLocks]);
  const filteredWorkingTree = useMemo(() => filterTree(changeFilteredTree, workingFilter), [changeFilteredTree, workingFilter]);
  const visibleChangedPaths = useMemo(() => new Set(allChangedPaths(filteredWorkingTree)), [filteredWorkingTree]);
  const workingFiltersActive = !allChangeSummaryFiltersSelected(changeFilters)
    || changeKindFilters.size !== DEFAULT_CHANGE_KIND_FILTERS.length
    || Boolean(workingFilter.trim());
  // Both areas are projections of the same filtered snapshot: the staged area
  // shows the commit set, the rest area everything else. Display filters never
  // change membership, and every visible row is an actionable row.
  const stagedTree = useMemo(
    () => selectTreePaths(filteredWorkingTree, included),
    [filteredWorkingTree, included],
  );
  const restPathSet = useMemo(
    () => new Set([...visibleChangedPaths].filter((itemPath) => !included.has(itemPath))),
    [visibleChangedPaths, included],
  );
  const restTree = useMemo(
    () => selectTreePaths(filteredWorkingTree, restPathSet),
    [filteredWorkingTree, restPathSet],
  );
  const visibleStagedPaths = useMemo(() => new Set(allChangedPaths(stagedTree)), [stagedTree]);
  const visibleRestPaths = useMemo(() => new Set(allChangedPaths(restTree)), [restTree]);
  const totalChangedCount = snapshot.items.length;
  const inclusionCounts = useMemo(
    () => commitInclusionCounts(included, visibleStagedPaths),
    [included, visibleStagedPaths],
  );
  const includedItems = useMemo(
    () => snapshot.items.filter((item) => included.has(item.path)),
    [snapshot.items, included],
  );
  const includedVersioned = useMemo(
    () => includedItems.filter((item) => item.isVersioned).map((item) => item.path),
    [includedItems],
  );
  const includedUnversionedItems = useMemo(
    () => includedItems.filter((item) => !item.isVersioned),
    [includedItems],
  );
  const includedUnversioned = useMemo(
    () => includedUnversionedItems.map((item) => item.path),
    [includedUnversionedItems],
  );
  const commitAvailability = useMemo(
    () => resolveActionAvailability("commit", includedItems),
    [includedItems],
  );
  // Same source as the filtered lists: the files removed from this snapshot.
  const hiddenArtifacts = hiddenConflictArtifacts(snapshot);
  const hiddenArtifactsDetail = useMemo(() => {
    const byConflict = new Map<string, string[]>();
    for (const artifact of hiddenArtifacts) byConflict.set(artifact.conflictedPath, [...byConflict.get(artifact.conflictedPath) ?? [], artifact.path]);
    return [...byConflict].map(([conflictedPath, files]) => `${conflictedPath}: ${files.join(", ")}`).join("\n");
  }, [hiddenArtifacts]);
  // The composer Add to SVN button is scoped to the unversioned subset of the
  // inclusion by label, so it must not be blocked by versioned included paths.
  const includedAddAvailability = useMemo(
    () => resolveActionAvailability("add", includedUnversionedItems),
    [includedUnversionedItems],
  );
  const requiredDependencies = useMemo(
    () => withRequiredAddedParentPaths(snapshot.items, [...included])
      .filter((itemPath) => !included.has(itemPath)),
    [snapshot.items, included],
  );
  const restSelectedItems = useMemo(
    () => snapshot.items.filter((item) => visibleRestPaths.has(item.path) && restSelection.has(item.path)),
    [snapshot.items, visibleRestPaths, restSelection],
  );
  const stagedSelectedItems = useMemo(
    () => snapshot.items.filter((item) => visibleStagedPaths.has(item.path) && stagedSelection.has(item.path)),
    [snapshot.items, visibleStagedPaths, stagedSelection],
  );
  const directoryRowSelectionAvailable = useMemo(
    () => snapshot.items.some((item) => item.isDirectory && restSelection.has(item.path)),
    [snapshot.items, restSelection],
  );
  // The application menu has no invoking area, so it inherits the selection of
  // the area the user last worked in; each area keeps its own batch selection.
  const [activeArea, setActiveArea] = useState<"rest" | "staged">("rest");
  const markRestSelection = useCallback((next: Set<string>) => {
    setActiveArea("rest");
    setRestSelection(next);
  }, []);
  const markStagedSelection = useCallback((next: Set<string>) => {
    setActiveArea("staged");
    setStagedSelection(next);
  }, []);
  const activitySelectedItems = activeArea === "staged" ? stagedSelectedItems : restSelectedItems;
  const actionTargets = useMemo(
    () => selectionActionTargets(activitySelectedItems),
    [activitySelectedItems],
  );
  useEffect(() => {
    onActionTargetsChange?.(actionTargets);
  }, [actionTargets, onActionTargetsChange]);
  useEffect(() => () => {
    onActionTargetsChange?.(EMPTY_SELECTION_ACTION_TARGETS);
  }, [onActionTargetsChange]);
  const availabilityTitle = (
    kind: ActionAvailabilityKind,
    availability: ActionAvailability,
  ): string | undefined => {
    if (availability.blocked.length === 0) return undefined;
    const reasons = availability.blocked.map((block) => t(
      // A partially available revert states which paths it will leave alone
      // rather than refusing the whole selection.
      availabilityReasonKey(kind, block.reason, availability.available),
      { paths: block.paths.join(", ") },
    ));
    return reasons.length ? reasons.join("\n") : undefined;
  };

  // Shared action surface for the toolbar ActionMenu, the row context menu and
  // (through the reported targets) the application menu; the context menu
  // passes its frozen target snapshot, so later selection changes cannot
  // retarget an action already presented.
  const svnActionMenuItems = (targetItems: StatusItem[]): ActionMenuItem[] => {
    const { versioned, lockable, conflicted, unversioned } = selectionActionTargets(targetItems);
    const revert = resolveActionAvailability("revert", targetItems);
    return [
      { id: "delete-selected-paths", label: t("changes.deleteSelected"), icon: "trash", tone: "danger", disabled: readOnly || versioned.length === 0, onSelect: () => onOperation("delete", versioned) },
      { id: "move-selected-path", label: t("changes.moveSelected"), icon: "move", disabled: readOnly || versioned.length !== 1, onSelect: () => onOperation("move", versioned) },
      { id: "rename-selected-path", label: t("changes.renameSelected"), icon: "edit", disabled: readOnly || versioned.length !== 1, onSelect: () => onOperation("rename", versioned) },
      { id: "switch-selected-location", label: t("changes.switchSelected"), icon: "arrow-swap", disabled: readOnly || versioned.length !== 1, title: versioned.length === 1 ? undefined : t("changes.switchSingleTargetHint"), onSelect: () => onOperation("switch", versioned) },
      { id: "lock-selected-files", label: t("changes.lockSelected"), icon: "lock", disabled: readOnly || lockable.length === 0, onSelect: () => onOperation("lock", lockable) },
      { id: "unlock-selected-files", label: t("changes.unlockSelected"), icon: "unlock", disabled: readOnly || versioned.length === 0, onSelect: () => onOperation("unlock", versioned) },
      { id: "resolve-selected-conflicts", label: t("changes.resolveSelected"), icon: "pass-filled", disabled: readOnly || conflicted.length === 0, separatorBefore: true, onSelect: () => onOperation("resolve", conflicted) },
      { id: "revert-selected-changes", label: t("changes.revertSelected"), icon: "discard", tone: "danger", disabled: readOnly || !revert.available, title: availabilityTitle("revert", revert), onSelect: () => onOperation("revert", targetItems.map((item) => item.path)) },
      { id: "ignore-selected-unversioned", label: t("changes.ignoreSelected"), icon: "exclude", disabled: readOnly || unversioned.length === 0, onSelect: () => onOperation("ignore", unversioned) },
      { id: "cleanup-working-copy", label: t("changes.cleanup"), icon: "cleanup", disabled: readOnly, separatorBefore: true, onSelect: () => onOperation("cleanup") },
    ];
  };

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; targets: string[]; revealPath: string; directory: boolean }>();
  const contextMenuTargetItems = useMemo(
    () => snapshot.items.filter((item) => contextMenu?.targets.includes(item.path) ?? false),
    [snapshot.items, contextMenu],
  );
  const openRowContextMenu = (
    areaSelection: ReadonlySet<string>,
    setAreaSelection: (next: Set<string>) => void,
    areaVisiblePaths: ReadonlySet<string>,
    node: TreeNode,
    position: { clientX: number; clientY: number },
  ) => {
    const rowPath = node.status?.path;
    // Windows Explorer semantics: right-clicking an unselected row retargets
    // the selection to that row; right-clicking a selected row keeps the
    // existing selection. The menu freezes its targets from the same area
    // either way, and rows hidden by the active filters are never eligible.
    if (rowPath && !areaSelection.has(rowPath)) setAreaSelection(new Set([rowPath]));
    setContextMenu({
      x: position.clientX,
      y: position.clientY,
      revealPath: node.path,
      directory: node.kind === "directory",
      targets: !rowPath ? [] : areaSelection.has(rowPath)
        ? [...areaSelection].filter((itemPath) => areaVisiblePaths.has(itemPath))
        : [rowPath],
    });
  };

  useEffect(
    () => () => pointerDragController.dispose(),
    [pointerDragController],
  );

  useEffect(() => {
    const requestId = diffRequestId.current + 1;
    diffRequestId.current = requestId;
    if (!diffVisible || !diffPath || !changedPathSet.has(diffPath)) {
      setDiffLoading(false);
      return;
    }
    const controller = new AbortController();
    setDiff(undefined);
    setDiffError(undefined);
    setDiffLoading(true);
    api.diff(diffPath, controller.signal)
      .then((nextDiff) => {
        if (!controller.signal.aborted && diffRequestId.current === requestId) setDiff(nextDiff);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && diffRequestId.current === requestId) {
          setDiffError(error instanceof Error ? error.message : "Unable to load diff.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && diffRequestId.current === requestId) setDiffLoading(false);
      });
    return () => controller.abort();
  }, [api, diffVisible, diffPath, snapshot.hash]);

  const previewCommit = async () => {
    // The server-side commit planner is the authority on scope expansion and
    // blockers; send the exact included paths as-is.
    if (await sharedDraft.flush()) await requestCommitPreview(includedVersioned, sharedDraft.message);
  };

  // the review button is the single entry point. With unversioned
  // paths included it opens the two-phase add-and-commit chain (Add preview
  // first, commit preview chained on the same lease); otherwise it previews
  // the commit directly. A block caused only by unversioned paths no longer
  // disables the button — the Add phase is exactly how those paths join.
  const commitBlockedOnlyByUnversioned = !commitAvailability.available
    && commitAvailability.blocked.length > 0
    && commitAvailability.blocked.every((block) => block.reason === "versioned-required");
  const reviewDisabled = readOnly || !commitListLoaded || sharedDraft.conflict
    || !message.trim()
    || includedItems.length === 0
    || (!commitAvailability.available && !commitBlockedOnlyByUnversioned);
  // Name the first thing the user must do; an unversioned-only block is not a
  // reason, because the button itself adds those paths. A conflict outranks
  // the message: SVN refuses the commit however it is described.
  const commitConflictBlock = commitAvailability.blocked.find((block) => block.reason === "conflict-resolution-required");
  const reviewDisabledReason = !reviewDisabled || readOnly || !commitListLoaded || sharedDraft.conflict
    ? undefined
    : includedItems.length === 0
      ? t("changes.reviewNeedsItems")
      : commitConflictBlock
        ? t("changes.availability.commitConflicted", { paths: commitConflictBlock.paths.join(", ") })
        : !message.trim()
          ? t("changes.reviewNeedsMessage")
          : availabilityTitle("commit", {
            ...commitAvailability,
            blocked: commitAvailability.blocked.filter((block) => block.reason !== "versioned-required"),
          });
  const reviewSelection = async () => {
    if (!await sharedDraft.flush()) return;
    if (includedUnversioned.length > 0) {
      void requestAddPreview(includedUnversioned, undefined, {
        paths: [...includedVersioned, ...includedUnversioned],
        message,
      });
    } else {
      void previewCommit();
    }
  };

  // Moving between areas only edits the commit draft set: no SVN command, no
  // file change. The moved paths become the other area's selection so the
  // result is visible where they land.
  const stageSelection = async () => {
    const moving = [...restSelection].filter((itemPath) => visibleRestPaths.has(itemPath));
    if (moving.length === 0) return;
    if (!await changeCommitList("add", moving)) return;
    setRestSelection((current) => new Set([...current].filter((itemPath) => !moving.includes(itemPath))));
    markStagedSelection(new Set(moving));
  };

  const unstageSelection = async () => {
    const moving = [...stagedSelection].filter((itemPath) => visibleStagedPaths.has(itemPath));
    if (moving.length === 0) return;
    const movingSet = new Set(moving);
    if (!await changeCommitList("remove", moving)) return;
    setStagedSelection((current) => new Set([...current].filter((itemPath) => !movingSet.has(itemPath))));
    markRestSelection(new Set(moving));
  };

  // Stages the full subtree of every row-selected directory in the rest area,
  // ignoring the active filters: an explicit directory gesture never leaves
  // hidden descendants behind.
  const stageDirectoryChanges = async () => {
    const stagedPaths = new Set<string>();
    const visit = (nodes: readonly TreeNode[]) => {
      for (const node of nodes) {
        if (node.kind === "directory" && node.status && restSelection.has(node.status.path)) {
          for (const itemPath of changedPaths(node)) {
            stagedPaths.add(itemPath);
          }
        } else {
          visit(node.children);
        }
      }
    };
    visit(snapshot.tree);
    if (stagedPaths.size === 0) return;
    if (!await changeCommitList("add", [...stagedPaths])) return;
    setRestSelection((current) => new Set([...current].filter((itemPath) => !stagedPaths.has(itemPath))));
    markStagedSelection(new Set(stagedPaths));
  };

  const maximumComposerHeight = (): number => {
    const panelHeight = mainPanelRef.current?.getBoundingClientRect().height ?? Number.NaN;
    return maximumCommitComposerHeight(panelHeight);
  };

  const resizeComposer = (height: number) => {
    const maximum = maximumComposerHeight();
    setComposerMaxHeight(maximum);
    setComposerHeight(clampCommitComposerHeight(height, maximum));
  };

  const beginComposerResize = (event: PointerEvent) => {
    event.preventDefault();
    const composer = composerRef.current;
    if (!composer) return;
    const startY = event.clientY;
    const startHeight = composer.getBoundingClientRect().height;
    const move = (moveEvent: PointerEvent) => resizeComposer(startHeight + startY - moveEvent.clientY);
    pointerDragController.start(move);
  };

  const areasRef = useRef<HTMLDivElement>(null);
  const resizeStagingSplit = (clientY: number) => {
    const areas = areasRef.current;
    if (!areas) return;
    const rect = areas.getBoundingClientRect();
    if (rect.height <= 0) return;
    setStagingSplit(clampChangesSplitRatio((clientY - rect.top) / rect.height));
  };

  const beginStagingResize = (event: PointerEvent) => {
    event.preventDefault();
    const move = (moveEvent: PointerEvent) => resizeStagingSplit(moveEvent.clientY);
    pointerDragController.start(move);
  };

  const restEmptyMessage = included.size > 0 && restPathSet.size === 0 && visibleChangedPaths.size > 0
    ? t("changes.restEmptyAllStaged")
    : workingFiltersActive
      ? t("changes.noMatchingChanges")
      : t("changes.clean");
  const stagedEmptyMessage = included.size === 0
    ? t("changes.selectionEmpty")
    : t("changes.noMatchingChanges");

  return (
    <div class="changes-layout" aria-hidden={reviewOpen || undefined} inert={reviewOpen}>
      <div class="changes-stack changes-stack--staging">
        <section class="tree-panel changes-task-panel" ref={mainPanelRef}>
          <header class="panel-header changes-toolbar">
            <div class="panel-header__title">
              <span>{t("changes.title")}</span>
              <span
                class="count-badge"
                aria-live="polite"
                aria-label={workingFiltersActive ? t("changes.filteredCount", { visible: visibleChangedPaths.size, total: totalChangedCount }) : t("changes.count", { count: totalChangedCount })}
                title={workingFiltersActive ? t("changes.filteredCount", { visible: visibleChangedPaths.size, total: totalChangedCount }) : undefined}
              >
                {workingFiltersActive ? `${visibleChangedPaths.size} / ${totalChangedCount}` : totalChangedCount}
              </span>
            </div>
            <div class="changes-toolbar__view">
              <Button compact icon="diff" pressed={diffVisible} aria-label={t(diffVisible ? "changes.hideDiff" : "changes.showDiff")} title={t(diffVisible ? "changes.hideDiff" : "changes.showDiff")} onClick={() => onDiffVisibleChange(!diffVisible)}>
                {diffVisible ? t("changes.hideDiff") : t("changes.showDiff")}
              </Button>
            </div>
            <div class="changes-toolbar__filter">
              <ToolbarSearch value={workingFilter} onChange={setWorkingFilter} placeholder={t("changes.filter")} />
              <IconButton icon="refresh" label={t("changes.refreshStatus")} disabled={refreshing} onClick={() => void onRefresh()} />
            </div>
          </header>
          {unreadableIssues.length ? (
            <details class="task-details changes-expansion-warning">
              <summary>{t("changes.expansionSummary", { count: unreadableIssues.length })}</summary>
              <ul>{unreadableIssues.map((issue) => <li key={issue.path}><span>{issue.path}</span><p>{t("changes.expansionReadFailed")}</p></li>)}</ul>
              <Button compact icon="refresh" disabled={refreshing} onClick={() => void onRefresh()}>{t("conflict.action.tryAgain")}</Button>
            </details>
          ) : null}
          {droppedPaths.length ? (
            <details class="task-details changes-draft-notice">
              <summary>{t("changes.includedDropped", { count: droppedPaths.length })}</summary>
              <ul>{droppedPaths.map((path) => <li key={path}>{path}</li>)}</ul>
              <Button compact onClick={() => setDroppedPaths([])}>{t("common.dismissNotification")}</Button>
            </details>
          ) : null}
          <div class="changes-areas" ref={areasRef}>
            <section
              class="changes-area changes-area--rest"
              data-testid="changes-rest-area"
              style={{ flexBasis: `${Math.round(stagingSplit * 100)}%` }}
            >
              <header class="changes-area__header">
                <div class="changes-area__heading">
                  <span class="changes-area__title">{t("changes.restTitle")}</span>
                  <span class="count-badge" aria-label={t("changes.count", { count: visibleRestPaths.size })}>
                    {visibleRestPaths.size}
                  </span>
                  {hiddenArtifacts.length ? (
                    <span
                      class="changes-area__hidden-note"
                      data-testid="hidden-conflict-artifacts"
                      title={t("changes.hiddenConflictArtifactsDetail", { files: hiddenArtifactsDetail })}
                    >
                      {t("changes.hiddenConflictArtifacts", { count: hiddenArtifacts.length })}
                    </span>
                  ) : null}
                  {unfollowed.length ? (
                    <ActionMenu
                      compact
                      label={t("changes.unfollowedCount", { count: unfollowed.length })}
                      icon="eye-closed"
                      items={unfollowed.map((folder) => ({
                        id: `follow-${folder}`,
                        label: t("changes.followDirectory", { path: folder }),
                        icon: "eye",
                        onSelect: () => void changeFocus({ follow: folder }),
                      }))}
                    />
                  ) : null}
                </div>
                <div class="changes-area__actions">
                  <Button
                    compact
                    icon="arrow-down"
                    disabled={!commitListLoaded || restSelectedItems.length === 0}
                    onClick={() => void stageSelection()}
                  >
                    {t("changes.stageSelectionCount", { count: restSelectedItems.length })}
                  </Button>
                  <ActionMenu
                    compact
                    label={t("changes.svnActions")}
                    icon="repository-tools"
                    iconOnly
                    items={[{ id: "include-directory", label: t("changes.selectDirectoryChanges"), icon: "folder", disabled: !commitListLoaded || !directoryRowSelectionAvailable, onSelect: () => void stageDirectoryChanges() }, ...svnActionMenuItems(restSelectedItems)]}
                  />
                </div>
                <div class="changes-area__view">
                  <TreeViewModeButton viewMode={workingViewMode} onChange={setWorkingViewMode} />
                  {workingViewMode === "tree" ? <>
                    <IconButton icon="expand-all" label={t("changes.expandAll")} onClick={() => setExpanded(new Set(directoryIds(restTree)))} />
                    <IconButton icon="collapse-all" label={t("changes.collapseAll")} onClick={() => setExpanded(new Set())} />
                  </> : null}
                </div>
              </header>
              <VirtualTree
                key={`rest-${workingViewMode}`}
                nodes={restTree}
                repositoryLocks={repositoryLocks}
                expanded={expanded}
                selection={restSelection}
                onExpandedChange={setExpanded}
                onSelectionChange={markRestSelection}
                onActivateFile={(node: TreeNode) => { if (node.status) setDiffPath(node.status.path); }}
                onRowContextMenu={(node, position) => openRowContextMenu(restSelection, markRestSelection, visibleRestPaths, node, position)}
                activePath={diffPath}
                emptyMessage={restEmptyMessage}
                systemIcons={systemIcons}
                viewMode={workingViewMode}
                collapsedPaths={oversizedPaths}
              />
            </section>
            <div
              class="split-handle split-handle--horizontal split-handle--staging"
              onPointerDown={beginStagingResize}
              onKeyDown={(event) => {
                if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const step = 0.05;
                if (event.key === "Home") setStagingSplit(CHANGES_SPLIT_MIN_RATIO);
                else if (event.key === "End") setStagingSplit(CHANGES_SPLIT_MAX_RATIO);
                else setStagingSplit(clampChangesSplitRatio(stagingSplit + (event.key === "ArrowUp" ? -step : step)));
              }}
              role="separator"
              aria-label={t("changes.resizeStaging")}
              aria-orientation="horizontal"
              aria-valuemin={15}
              aria-valuemax={85}
              aria-valuenow={Math.round(stagingSplit * 100)}
              tabIndex={0}
            />
            <section class="changes-area changes-area--staged" data-testid="changes-staged-area">
              <header class="changes-area__header">
                <div class="changes-area__heading">
                  <span class="changes-area__title">{t("changes.stagedTitle")}</span>
                  <span class="count-badge" aria-label={t("changes.count", { count: included.size })}>
                    {included.size}
                  </span>
                </div>
                <div class="changes-area__actions">
                  <Button
                    compact
                    icon="arrow-up"
                    disabled={!commitListLoaded || stagedSelectedItems.length === 0}
                    onClick={() => void unstageSelection()}
                  >
                    {t("changes.unstageSelectionCount", { count: stagedSelectedItems.length })}
                  </Button>
                  <ActionMenu
                    compact
                    label={t("changes.svnActions")}
                    icon="repository-tools"
                    iconOnly
                    items={svnActionMenuItems(stagedSelectedItems)}
                  />
                </div>
                <div class="changes-area__view">
                  <TreeViewModeButton viewMode={stagedViewMode} onChange={setStagedViewMode} />
                  {stagedViewMode === "tree" ? <>
                    <IconButton icon="expand-all" label={t("changes.expandAll")} onClick={() => setStagedExpanded(new Set(directoryIds(stagedTree)))} />
                    <IconButton icon="collapse-all" label={t("changes.collapseAll")} onClick={() => setStagedExpanded(new Set())} />
                  </> : null}
                </div>
              </header>
              <VirtualTree
                key={`staged-${stagedViewMode}`}
                nodes={stagedTree}
                repositoryLocks={repositoryLocks}
                expanded={stagedExpanded}
                selection={stagedSelection}
                onExpandedChange={setStagedExpanded}
                onSelectionChange={markStagedSelection}
                onActivateFile={(node: TreeNode) => { if (node.status) setDiffPath(node.status.path); }}
                onRowContextMenu={(node, position) => openRowContextMenu(stagedSelection, markStagedSelection, visibleStagedPaths, node, position)}
                activePath={diffPath}
                emptyMessage={stagedEmptyMessage}
                systemIcons={systemIcons}
                viewMode={stagedViewMode}
                collapsedPaths={oversizedPaths}
              />
            </section>
          </div>
          <CommitDraftStatus draft={sharedDraft} recovery={messageRecovery} disabled={readOnly} />
          <div
            class="split-handle split-handle--horizontal split-handle--commit-composer"
            onPointerDown={beginComposerResize}
            onKeyDown={(event) => {
              if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              if (event.key === "Home") resizeComposer(COMMIT_COMPOSER_MIN_HEIGHT);
              else if (event.key === "End") resizeComposer(maximumComposerHeight());
              else resizeComposer(composerHeight + (event.key === "ArrowUp" ? COMMIT_COMPOSER_KEYBOARD_STEP : -COMMIT_COMPOSER_KEYBOARD_STEP));
            }}
            role="separator"
            aria-label={t("changes.resizeCommit")}
            aria-orientation="horizontal"
            aria-valuemin={COMMIT_COMPOSER_MIN_HEIGHT}
            aria-valuemax={composerMaxHeight}
            aria-valuenow={Math.round(composerHeight)}
            tabIndex={0}
          />
          <CommitComposer
            messageDisabled={readOnly || !commitListLoaded}
            message={message}
            onMessageChange={setMessage}
            includedCount={inclusionCounts.included}
            hiddenCount={inclusionCounts.hidden}
            unversionedCount={includedUnversioned.length}
            addDisabled={readOnly || !commitListLoaded || !includedAddAvailability.available}
            addTitle={availabilityTitle("add", includedAddAvailability)}
            onAddUnversioned={() => void requestAddPreview(includedUnversioned)}
            reviewDisabled={reviewDisabled}
            reviewTitle={reviewDisabledReason}
            onReview={reviewSelection}
            height={composerHeight}
            composerRef={composerRef}
          />
        </section>
      </div>
      {diffVisible ? (
        <DiffPanel
          diff={diff}
          path={diffPath}
          loading={diffLoading}
          error={diffError}
          emptyMessage={t("changes.diffEmpty")}
          placement="working-copy"
          onClose={() => onDiffVisibleChange(false)}
        />
      ) : null}
      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label={t("changes.svnActions")}
          items={[
            { id: "reveal-local-path", label: t("explorer.reveal"), icon: "folder-opened", onSelect: () => void revealLocalPath(api, contextMenu.revealPath, onNotice) },
            ...(contextMenu.directory ? [{ id: "unfollow-directory", label: t("changes.unfollowDirectory"), icon: "eye-closed", onSelect: () => void changeFocus({ unfollow: contextMenu.revealPath }) }] : []),
            ...(contextMenuTargetItems.length ? svnActionMenuItems(contextMenuTargetItems).map((item, index) => index === 0 ? { ...item, separatorBefore: true } : item) : []),
          ]}
          onClose={() => setContextMenu(undefined)}
        />
      ) : null}
      {reviewOpen ? <CommitReviewDialog
        draftStatus={<CommitDraftStatus draft={sharedDraft} recovery={messageRecovery} disabled={confirmBusy} />}
        draftBlocked={sharedDraft.conflict}
        message={message}
        onMessageChange={setMessage}
        requiredDependencies={requiredDependencies}
        confirmation={reviewConfirmation}
        taskIntent={taskIntent}
        addedPaths={addedPaths}
        confirmationFailure={confirmationFailure}
        confirmBusy={confirmBusy}
        previewPending={previewPending}
        confirmationDismissed={confirmationDismissed}
        onExecuteConfirmation={() => { void sharedDraft.flush().then((saved) => { if (saved) void executeConfirmation(); }); }}
        onCancelConfirmation={cancelConfirmation}
        onRetryConfirmation={() => { void sharedDraft.flush().then((saved) => { if (saved) void retryConfirmation(); }); }}
      /> : null}
      {dialogConfirmation ? (
        <ConfirmDialog
          confirmation={dialogConfirmation}
          busy={confirmBusy}
          failure={confirmationFailure?.message}
          failureDetail={confirmationFailure?.detail}
          onCancel={cancelConfirmation}
          onConfirm={() => void executeConfirmation()}
          onRetry={confirmationFailure ? () => void retryConfirmation() : undefined}
        />
      ) : null}
    </div>
  );
}
