import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useRuntimeLease } from "./hooks/useRuntimeLease";
import { useUpdateCheck } from "./hooks/useUpdateCheck";
import { ApiClient, describeApiError, isAuthRequired, readSessionToken, writeSessionToken } from "./api";
import type {
  ConflictDocument,
  ConflictResolutionChoice,
  CredentialLeaseSummary,
  AutomationProfileList,
  OperationJobSnapshot,
  OperationKind,
  OperationPreview,
  OperationRequest,
  RecoveryRecordSummary,
  SessionResponse,
  StatusSnapshot,
  SvnEnvironment,
  UiPreferenceKey,
  UiPreferenceValue,
  UiPreferences,
} from "./types";
import { ChangesView } from "./components/ChangesView";
import { hasUnsavedCommitMessages } from "./lib/commit-message-recovery";
import { AboutPage } from "./components/AboutPage";
import { CliHelpPage } from "./components/CliHelpPage";
import { RecoveryPage } from "./components/RecoveryPage";
import { AutomationLauncher } from "./components/AutomationLauncher";
import { CheckoutLauncher } from "./components/CheckoutLauncher";
import { ConflictEditor } from "./components/ConflictEditor";
import { CredentialDialog } from "./components/CredentialDialog";
import { DiscardChangesDialog } from "./components/DiscardChangesDialog";
import { IncomingChangesView } from "./components/IncomingChangesView";
import { LaunchState } from "./components/LaunchState";
import { LogView } from "./components/LogView";
import { PresentedOperationProgress } from "./components/PresentedOperationProgress";
import { WorkbenchOverlays } from "./components/WorkbenchOverlays";
import { WorkbenchTaskDialogs } from "./components/WorkbenchTaskDialogs";
import { useOperationDialogState } from "./hooks/useOperationDialogState";
import { ActionMenu, Icon, Spinner } from "./components/primitives";
import { RepositoryBrowserView } from "./components/RepositoryBrowserView";
import {
  RepositoryToolsView,
  type PropertyChange,
  type RepositoryOperationPreview,
  type RepositoryToolsActions,
  type RepositoryToolsTab,
} from "./components/RepositoryToolsView";
import { WorkspaceSidebar, type WorkbenchView } from "./components/WorkspaceSidebar";
import { WorkingCopySwitcher } from "./components/WorkingCopySwitcher";
import {
  allChangeSummaryFiltersSelected,
  DEFAULT_CHANGE_KIND_FILTERS,
  DEFAULT_CHANGE_SUMMARY_FILTERS,
  type ChangeKindFilter,
  type ChangeSummaryTone,
} from "./lib/change-summary";
import {
  ACTIVE_JOB_STORAGE_KEY,
  parseActiveJobPresentation,
  shouldBlockAnotherWrite,
  shouldShowOperationStatus,
} from "./lib/active-job-presentation";
import { CANCEL_ACTION_ICON } from "./lib/operation-feedback";
import {
  EMPTY_SELECTION_ACTION_TARGETS,
  sameSelectionActionTargets,
  type SelectionActionTargets,
} from "./lib/selection-targets";
import { overlayPostflightConflicts, parseOperationOutputEvents } from "./lib/operation-output";
import { useUpdateAfterRejectedCommit } from "./hooks/useUpdateAfterRejectedCommit";
import { withoutConflictArtifacts } from "./lib/conflict-artifacts";
import { StatusPending } from "./components/StatusPending";
import { useInitialStatusRead } from "./hooks/useInitialStatusRead";
import { workingCopyRootRepositoryPath } from "./lib/operation-diagnostics";
import { DEFAULT_UI_PREFERENCES, normalizeUiPreferences } from "./lib/persisted-state";
import { UiPreferenceTransactions } from "./lib/ui-preference-transactions";
import { useDiscardConfirmation } from "./lib/discard-confirmation";
import { handoffWarningStorageKey, scopedSessionStorageKey } from "./lib/storage-keys";
import {
  markWorkingCopyCommitStarted,
  readWorkingCopyUiState,
  settleWorkingCopyCommit,
  updateWorkingCopyUiState,
  type WorkingCopyUiStateContext,
  type WorkingCopyUiStatePatch,
} from "./lib/working-copy-ui-state";
import {
  requestWorkingCopyHandoffPermit,
  workingCopyHandoffPermitIsCurrent,
  type WorkingCopyHandoffPermit,
} from "./lib/working-copy-handoff";
import { ExclusiveOperationGate } from "./lib/exclusive-operation";
import { AutomationProfileMutationGate } from "./lib/automation-profile-mutation";
import type {
  AcquireWriteIntent,
  RequestCredentials,
  WriteIntentLease,
} from "./lib/write-intent";
import { useRepositoryCheckCoordinator } from "./hooks/useRepositoryCheckCoordinator";
import {
  useWorkingCopyRefreshCoordinator,
} from "./hooks/useWorkingCopyRefreshCoordinator";
import {
  useOperationJobCoordinator,
  type InlineResolveContext,
} from "./hooks/useOperationJobCoordinator";
import { useNoticeCoordinator } from "./hooks/useNoticeCoordinator";
import { revealLocalPath } from "./lib/file-explorer";
import { useCredentialTask } from "./hooks/useCredentialTask";
import { useForegroundDialog } from "./hooks/useForegroundDialog";
import { useRecoveryTask } from "./hooks/useRecoveryTask";
import { useRevertTask } from "./hooks/useRevertTask";
import { useResultWindow } from "./hooks/useResultWindow";
import { decideDefaultUpdate } from "./lib/default-update";
import { previewDetail, propertyOperation, repositoryOperationPreview } from "./lib/operation-requests";
import { useAbortableEffect } from "./hooks/useAbortableEffect";
import { createTranslator, documentTranslator, PRODUCT_DISPLAY_NAME, setDocumentLocale } from "./i18n/index";
import { localizeOperationPreviewForDocument, scopeRootLabel, visibleOperationWarnings } from "./i18n/operation-presentation";
import type { OperationDetailId } from "../../shared/operation-presentation";
import sealMarkUrl from "../../brand/sealsvn/ui/seal-mark.png";
const TERMINAL_JOB_STATES = new Set(["succeeded", "failed", "cancelled"]);
const INLINE_RESOLVE_STORAGE_KEY = "svn-tree-workbench.inline-resolve.v1";
function parseInlineResolveContext(raw: string | null): InlineResolveContext | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<InlineResolveContext>;
    if (
      typeof value.jobId !== "string"
      || typeof value.parentJobId !== "string"
      || typeof value.path !== "string"
      || !Array.isArray(value.previousPaths)
      || value.previousPaths.some((path) => typeof path !== "string")
    ) {
      return undefined;
    }
    return {
      jobId: value.jobId,
      parentJobId: value.parentJobId,
      path: value.path,
      previousPaths: value.previousPaths,
    };
  } catch {
    return undefined;
  }
}
function isTerminalJob(job: OperationJobSnapshot | undefined): boolean {
  return Boolean(job && TERMINAL_JOB_STATES.has(job.state));
}
function scopeName(scopePath: string): string {
  return scopePath.split(/[\\/]/).filter(Boolean).at(-1) ?? scopePath;
}
function repositoryChildUrl(repositoryRoot: string, relativePath: string): string {
  const root = repositoryRoot.replace(/\/+$/u, "");
  const encodedPath = relativePath.replaceAll("\\", "/").split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `${root}/${encodedPath}`;
}
function ToolbarAction({ icon, label, disabled, busy = false, onClick }: { icon: string; label: string; disabled?: boolean; busy?: boolean; onClick: () => void }) {
  const t = documentTranslator();
  return (
    <button class={`app-toolbar__action${busy ? " app-toolbar__action--busy" : ""}`} type="button" disabled={disabled || busy} aria-busy={busy || undefined} onClick={onClick} title={busy ? t("common.inProgress", { label }) : label}>
      <Icon name={busy ? "loading" : icon} /><span>{label}</span>
    </button>
  );
}
export function App() {
  const token = useMemo(readSessionToken, []);
  const api = useMemo(() => new ApiClient(token), [token]);
  useRuntimeLease(api);
  const sessionStorageScope = useRef("opening");
  const [view, setView] = useState<WorkbenchView>("changes");
  const [aboutOpen, setAboutOpen] = useState(false);
  const [cliHelpOpen, setCliHelpOpen] = useState(false);
  const viewRef = useRef(view);
  viewRef.current = view;
  const [repositoryToolsTab, setRepositoryToolsTab] = useState<RepositoryToolsTab>("branch-tag");
  const conflictDirty = useRef(false);
  const repositoryToolsDirty = useRef(false);
  const dirtyEpoch = useRef(0);
  const {
    current: discardConfirmation,
    request: requestDiscardConfirmation,
    confirm: confirmDiscard,
    cancel: cancelDiscard,
  } = useDiscardConfirmation();
  useEffect(() => {
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!conflictDirty.current && !repositoryToolsDirty.current && !hasUnsavedCommitMessages(api)) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [api]);
  const workingCopyUiStateContext = useRef<WorkingCopyUiStateContext>();
  const pendingInitialConflictView = useRef(false);
  const [changeFilters, setChangeFilters] = useState<Set<ChangeSummaryTone>>(() => new Set(DEFAULT_CHANGE_SUMMARY_FILTERS));
  const [changeKindFilters, setChangeKindFilters] = useState<Set<ChangeKindFilter>>(() => new Set(DEFAULT_CHANGE_KIND_FILTERS));
  const [session, setSession] = useState<SessionResponse>();
  const [svnEnvironmentState, setSvnEnvironmentState] = useState<{ value?: SvnEnvironment; refreshing: boolean }>({ refreshing: false });
  const automationProfileMutationContext = session?.workingCopyId ?? session?.sessionId ?? "opening";
  const automationProfileMutationContextRef = useRef(automationProfileMutationContext);
  automationProfileMutationContextRef.current = automationProfileMutationContext;
  const automationProfileMutationGate = useRef(new AutomationProfileMutationGate());
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const { initialStatus, loadInitialStatus } = useInitialStatusRead(api, setSnapshot);
  const [includeExternals, setIncludeExternals] = useState(true);
  const [preferences, setPreferences] = useState<UiPreferences>({ ...DEFAULT_UI_PREFERENCES });
  const t = useMemo(() => createTranslator(preferences.locale), [preferences.locale]);
  const latestTranslator = useRef(t);
  latestTranslator.current = t;
  const preferenceTransactions = useRef(new UiPreferenceTransactions({ ...DEFAULT_UI_PREFERENCES }));
  const preferenceSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const [credentials, setCredentials] = useState<CredentialLeaseSummary>({ configured: false });
  const [automationProfiles, setAutomationProfiles] = useState<AutomationProfileList>({ profiles: [] });
  const [automationBusy, setAutomationBusy] = useState(false);
  const [automationProfileMutationBusy, setAutomationProfileMutationBusy] = useState(false);
  const writeIntentGate = useRef(new ExclusiveOperationGate());
  const {
    operationDraft, setOperationDraft, operationPreview, setOperationPreview,
    operationFailure, setOperationFailure, operationBusy, setOperationBusy,
    operationWriteIntent, pendingOperationRequest, operationRequestGeneration,
    operationPreviewInFlight, operationExecuteInFlight,
  } = useOperationDialogState();
  const repositoryPendingWriteIntent = useRef<WriteIntentLease>();
  const repositoryPreviewWriteIntents = useRef(new Map<string, WriteIntentLease>());
  const inlineResolvePendingWriteIntent = useRef<WriteIntentLease>();
  const inlineResolveWriteIntents = useRef(new Map<string, WriteIntentLease>());
  const [loading, setLoading] = useState(true);
  const [selectingExistingWorkingCopy, setSelectingExistingWorkingCopy] = useState(false);
  const [fatalError, setFatalError] = useState<string>();
  const { notice, showNotice, dismissNotice, resolveNotice } = useNoticeCoordinator();
  useEffect(() => () => preferenceTransactions.current.dispose(), []);
  useEffect(() => {
    if (automationProfileMutationGate.current.synchronizeContext(automationProfileMutationContext)) {
      setAutomationProfileMutationBusy(false);
    }
  }, [automationProfileMutationContext]);
  const [logRefreshKey, setLogRefreshKey] = useState(0);
  const [commitCompletionKey, setCommitCompletionKey] = useState(0);
  // Menu entries act on the Local Changes selection; the view reports empty
  // targets when it unmounts, so no other view inherits stale paths.
  const [changesActionTargets, setChangesActionTargets] = useState<SelectionActionTargets>(EMPTY_SELECTION_ACTION_TARGETS);
  const adoptChangesActionTargets = useCallback((targets: SelectionActionTargets) => {
    setChangesActionTargets((current) => sameSelectionActionTargets(current, targets) ? current : targets);
  }, []);
  // Revert never collects paths in a form, so the menu entry points at the list
  // the targets come from instead of opening an empty task.
  const openRevertFromMenu = useCallback(() => {
    if (session?.readOnly) return showNotice(t("appFeedback.readOnly"), "error");
    setView("changes");
    showNotice(t("changes.revertSelectionHint"), "info");
  }, [session?.readOnly, setView, showNotice, t]);
  const revertTask = useRevertTask(openRevertFromMenu);
  const handleRevertPreviewFailed = useCallback((request: OperationRequest, failure: { message: string; detail?: string }) => {
    pendingOperationRequest.current = request;
    setOperationPreview(undefined);
    revertTask.reportPreviewFailure(failure);
  }, [revertTask]);
  const [defaultUpdatePending, setDefaultUpdatePending] = useState(false);
  const [conflictReviewPath, setConflictReviewPath] = useState<string>();
  // The restore review is foreground work; the overview it opens from is not,
  // because nothing is being reviewed until a record is chosen.
  const [foregroundTaskOpen, setForegroundTaskOpen] = useState(false);
  const defaultUpdateRetry = useRef<() => Promise<void>>();
  const info = session?.info;
  const inlineResolveStorageKey = useCallback(() => (
    scopedSessionStorageKey(INLINE_RESOLVE_STORAGE_KEY, sessionStorageScope.current)
  ), []);
  const persistWorkingCopyUiState = useCallback((patch: WorkingCopyUiStatePatch) => {
    const context = workingCopyUiStateContext.current;
    if (context) updateWorkingCopyUiState(window.sessionStorage, context, patch);
  }, []);
  const handleConflictDirtyChange = useCallback((dirty: boolean, draftChanged = false) => {
    if (draftChanged || conflictDirty.current !== dirty) dirtyEpoch.current += 1;
    conflictDirty.current = dirty;
  }, []);
  const handleRepositoryToolsDirtyChange = useCallback((dirty: boolean, draftChanged = false) => {
    if (draftChanged || repositoryToolsDirty.current !== dirty) dirtyEpoch.current += 1;
    repositoryToolsDirty.current = dirty;
  }, []);
  const navigateToView = useCallback(async (
    nextView: WorkbenchView,
    onAccepted?: () => void,
  ): Promise<boolean> => {
    const currentView = viewRef.current;
    if (nextView !== currentView) {
      const accepted = currentView === "conflicts" && conflictDirty.current
        ? await requestDiscardConfirmation({
            title: t("discard.leaveConflictTitle"),
            description: t("discard.leaveConflictDescription"),
            confirmLabel: t("discard.discardAndLeave"),
          })
        : currentView === "tools" && repositoryToolsDirty.current
          ? await requestDiscardConfirmation({
              title: t("discard.leaveRepositoryToolsTitle"),
              description: t("discard.leaveRepositoryToolsDescription"),
              confirmLabel: t("discard.discardAndLeave"),
            })
          : true;
      if (!accepted || viewRef.current !== currentView) return false;
    }
    pendingInitialConflictView.current = false;
    onAccepted?.();
    if (nextView === currentView) return true;
    if (currentView === "conflicts") handleConflictDirtyChange(false);
    if (currentView === "tools") handleRepositoryToolsDirtyChange(false);
    if (nextView !== "conflicts") setConflictReviewPath(undefined);
    viewRef.current = nextView;
    setView(nextView);
    persistWorkingCopyUiState({ shell: { view: nextView } });
    return true;
  }, [
    handleConflictDirtyChange,
    handleRepositoryToolsDirtyChange,
    persistWorkingCopyUiState,
    requestDiscardConfirmation, t,
  ]);

  const canSwitchWorkingCopy = useCallback(async (
    previousPermit?: WorkingCopyHandoffPermit,
  ): Promise<WorkingCopyHandoffPermit | undefined> => {
    return requestWorkingCopyHandoffPermit({
      ...(previousPermit ? { previousPermit } : {}),
      readDirtyEpoch: () => dirtyEpoch.current,
      hasProtectedDraft: () => conflictDirty.current || repositoryToolsDirty.current,
      confirmDiscard: async () => {
        if (conflictDirty.current) {
          return requestDiscardConfirmation({
            title: t("discard.switchWorkingCopiesTitle"),
            description: t("discard.switchConflictDescription"),
            confirmLabel: t("discard.discardAndSwitch"),
          });
        }
        if (repositoryToolsDirty.current) {
          return requestDiscardConfirmation({
            title: t("discard.switchWorkingCopiesTitle"),
            description: t("discard.switchRepositoryToolsDescription"),
            confirmLabel: t("discard.discardAndSwitch"),
          });
        }
        return true;
      },
    });
  }, [requestDiscardConfirmation, t]);

  const adoptWorkingCopySession = useCallback((
    nextToken: string,
    permit: WorkingCopyHandoffPermit,
  ): boolean => {
    if (!workingCopyHandoffPermitIsCurrent(permit, dirtyEpoch.current)) return false;
    writeSessionToken(nextToken);
    conflictDirty.current = false;
    repositoryToolsDirty.current = false;
    window.location.reload();
    return true;
  }, []);

  const openExistingWorkingCopy = useCallback(async () => {
    if (selectingExistingWorkingCopy) return;
    setSelectingExistingWorkingCopy(true);
    try {
      const permit = await canSwitchWorkingCopy();
      if (!permit) return;
      const result = await api.selectWorkingCopy(preferences.locale);
      if (result.cancelled) return;
      if (result.token) {
        const revalidatedPermit = await canSwitchWorkingCopy(permit);
        if (!revalidatedPermit) return;
        if (!adoptWorkingCopySession(result.token, revalidatedPermit)) {
          showNotice(t("appFeedback.protectedDraftChanged"), "error");
        }
        return;
      }
      showNotice(result.workbenchWarning ?? t("appFeedback.workingCopyAddedNotOpened"), "error");
    } catch (error) {
      showNotice(describeApiError(error, t, t("appFeedback.workingCopyOpenFailed")).message, "error");
    } finally {
      setSelectingExistingWorkingCopy(false);
    }
  }, [
    adoptWorkingCopySession,
    api,
    canSwitchWorkingCopy,
    preferences.locale,
    selectingExistingWorkingCopy,
    showNotice, t,
  ]);

  const openRepositoryTools = useCallback((tab: RepositoryToolsTab) => {
    void navigateToView("tools", () => {
      setRepositoryToolsTab(tab);
      persistWorkingCopyUiState({ shell: { repositoryToolsTab: tab } });
    });
  }, [navigateToView, persistWorkingCopyUiState]);

  const handleRepositoryToolsTabChange = useCallback((tab: RepositoryToolsTab) => {
    setRepositoryToolsTab(tab);
    persistWorkingCopyUiState({ shell: { repositoryToolsTab: tab } });
  }, [persistWorkingCopyUiState]);

  const handleIncludeExternalsChange = useCallback((value: boolean) => {
    setIncludeExternals(value);
    persistWorkingCopyUiState({ shell: { includeExternals: value } });
  }, [persistWorkingCopyUiState]);

  // the credential lease is one task. Its dialog inputs, the queue of
  // operations waiting for the answer, and the scope rows all live in the hook,
  // so no call site can ask for credentials without saying what they are for.
  const credentialTask = useCredentialTask({
    api,
    info,
    summary: credentials,
    onSummary: setCredentials,
    onNotice: showNotice,
    translate: t,
  });
  const requestCredentials = credentialTask.request;
  const cancelCredentials = credentialTask.cancel;
  const foregroundDialogOpen = useForegroundDialog({
    operationDraftOpen: Boolean(operationDraft),
    operationPreviewOpen: Boolean(operationPreview),
    credentialDialogOpen: credentialTask.overlay.open,
    discardConfirmationOpen: Boolean(discardConfirmation),
    aboutOpen: aboutOpen || cliHelpOpen,
    recoveryRestoreOpen: foregroundTaskOpen,
  });

  const handleApiError = useCallback((
    error: unknown,
    retry: () => Promise<void>,
    repositoryRoot?: string,
    cancel?: () => void,
  ): boolean => {
    if (isAuthRequired(error)) {
      requestCredentials(retry, repositoryRoot, cancel);
      return true;
    }
    return false;
  }, [requestCredentials]);

  const toggleChangeFilter = useCallback(async (filter: ChangeSummaryTone) => {
    if (!await navigateToView("changes")) return;
    setChangeFilters((current) => {
      const next = new Set(current);
      if (next.has(filter)) next.delete(filter); else next.add(filter);
      persistWorkingCopyUiState({ shell: { changeFilters: [...next] } });
      return next;
    });
  }, [navigateToView, persistWorkingCopyUiState]);

  const toggleChangeKindFilter = useCallback(async (filter: ChangeKindFilter) => {
    if (!await navigateToView("changes")) return;
    setChangeKindFilters((current) => {
      const next = new Set(current);
      if (next.has(filter)) next.delete(filter); else next.add(filter);
      persistWorkingCopyUiState({ shell: { changeKindFilters: [...next] } });
      return next;
    });
  }, [navigateToView, persistWorkingCopyUiState]);

  const toggleAllChangeFilters = useCallback(async () => {
    if (!await navigateToView("changes")) return;
    setChangeFilters((current) => {
      const next = allChangeSummaryFiltersSelected(current)
        ? new Set<ChangeSummaryTone>()
        : new Set(DEFAULT_CHANGE_SUMMARY_FILTERS);
      persistWorkingCopyUiState({ shell: { changeFilters: [...next] } });
      return next;
    });
  }, [navigateToView, persistWorkingCopyUiState]);

  const updatePreference = useCallback((key: UiPreferenceKey, value: UiPreferenceValue) => {
    const started = preferenceTransactions.current.begin(key, value);
    if (!started) return;
    setPreferences(started.preferences);
    preferenceSaveQueue.current = preferenceSaveQueue.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const canonicalPreferences = normalizeUiPreferences(await api.setPreference(key, value));
          const publication = preferenceTransactions.current.succeed(
            started.ticket,
            canonicalPreferences,
          );
          if (publication.publish) setPreferences(publication.preferences);
        } catch (error) {
          const failure = preferenceTransactions.current.fail(started.ticket);
          if (failure.publish) setPreferences(failure.preferences);
          if (failure.reportError) {
            showNotice(
              error instanceof Error ? error.message : t("appFeedback.preferenceSaveFailed"),
              "error",
            );
          }
        }
      });
  }, [api, showNotice, t]);
  const updateCheck = useUpdateCheck(api, aboutOpen, preferences.updateCheckEnabled, updatePreference, t("shell.menu.updateAvailable"));

  const applyRefreshedStatus = useCallback((next: StatusSnapshot) => {
    setSnapshot(withoutConflictArtifacts(next));
    setSession((current) => current ? { ...current, info: next.info } : current);
    setLogRefreshKey((value) => value + 1);
  }, []);
  const navigateToIncoming = useCallback(() => navigateToView("incoming"), [navigateToView]);
  const handleRepositoryAuthentication = useCallback((error: unknown, retry: () => Promise<void>) => (
    handleApiError(error, retry)
  ), [handleApiError]);

  const {
    conflictInventory,
    scanningConflicts,
    conflictScanFailed,
    repositorySnapshot, lastCompleteRepositorySnapshot,
    repositoryStale,
    repositoryCheckState,
    setRepositoryCheckState,
    refreshing, refreshProgress,
    conflictedPaths,
    staleConflictedPaths,
    setRepositorySnapshot,
    setRepositoryStale,
    beginRepositorySnapshotGeneration,
    isRepositorySnapshotGenerationCurrent,
    getRepositorySnapshotGeneration,
    refreshConflictInventory,
    refreshInitialConflictInventory,
    refreshStatus,
    refreshAfterJob,
    getConflictInventory,
    markConflictScanFailed,
  } = useWorkingCopyRefreshCoordinator({
    api,
    reportRepositoryErrors: view !== "incoming",
    scopePath: session?.info?.scopePath,
    includeExternals,
    onStatusSnapshot: applyRefreshedStatus,
    onNotice: showNotice,
    onResolveNotice: resolveNotice,
  });
  const refreshChanges = useCallback(async () => { await refreshStatus(); }, [refreshStatus]);

  const {
    checkingRepository,
    checkRepository,
    cancelRepositoryCheck,
  } = useRepositoryCheckCoordinator({
    api,
    scopePath: session?.info?.scopePath,
    includeExternals,
    navigateToIncoming,
    onSnapshot: setRepositorySnapshot,
    onStaleChange: setRepositoryStale,
    onCheckStateChange: setRepositoryCheckState,
    beginRepositorySnapshotGeneration,
    getRepositorySnapshotGeneration,
    onAuthenticationRequired: handleRepositoryAuthentication,
    onNotice: showNotice,
    onResolveNotice: resolveNotice,
  });

  const isConflictEditorActive = useCallback(() => viewRef.current === "conflicts", []);
  const operationPresentationStorageKey = useCallback(() => (
    scopedSessionStorageKey(ACTIVE_JOB_STORAGE_KEY, sessionStorageScope.current)
  ), []);
  const checkRepositoryAfterJob = useCallback(() => checkRepository(false), [checkRepository]);
  const refreshSessionAfterInvalidation = useCallback(async () => {
    try {
      setSession(await api.session());
    } catch {
      setFatalError(t("appFeedback.sessionRefreshFailed"));
    }
  }, [api, t]);
  const refreshCredentialSummaryAfterRelocate = useCallback(() => {
    void api.credentialSummary().then(setCredentials).catch(() => undefined);
  }, [api]);
  const settleCommitDraft = useCallback((job: OperationJobSnapshot) => {
    const uiStateContext = workingCopyUiStateContext.current;
    const draftCleared = uiStateContext
      ? settleWorkingCopyCommit(window.sessionStorage, uiStateContext, job.id, job.state === "succeeded")
      : false;
    if (draftCleared) setCommitCompletionKey((current) => current + 1);
  }, []);
  const recordCommitStart = useCallback((job: OperationJobSnapshot, draftRevision: number) => {
    const uiStateContext = workingCopyUiStateContext.current;
    if (job.kind === "commit" && uiStateContext) {
      markWorkingCopyCommitStarted(window.sessionStorage, uiStateContext, job.id, draftRevision);
    }
  }, []);

  const {
    activeJob,
    presentedOperationJob,
    presentedPostflightReady,
    activeInlineJob,
    inlinePostflightPending,
    operationEvents,
    resolvedConflictPaths,
    transcriptTruncated,
    transcriptLoadFailed,
    droppedTranscriptEventCount,
    focusedConflictPath,
    jobPresentation,
    conflictAttention,
    conflictPostflight,
    startJob,
    startConflictEditorJob,
    startInlineResolveJob,
    restoreJob,
    updateTrackedJob,
    focusConflictPath,
    setInlinePostflightPending,
    cancelPresentedOperation,
    openJobProgress,
    closeJobProgress,
    dismissJobProgress,
    dismissForConflictEditor,
    prepareAuthenticationRetry,
    canRetryWithCredentials,
    getActiveJob,
    getPresentedJob,
    getJobPresentation,
  } = useOperationJobCoordinator({
    api,
    hasWorkingCopy: Boolean(session?.info),
    hasRepositorySnapshot: Boolean(repositorySnapshot),
    conflictInventory,
    foregroundDialogOpen,
    isConflictEditorActive,
    presentationStorageKey: operationPresentationStorageKey,
    inlineResolveStorageKey,
    refreshAfterJob,
    checkRepository: checkRepositoryAfterJob,
    onConflictScanFailed: markConflictScanFailed,
    onRepositoryStale: setRepositoryStale,
    onSessionInvalidated: refreshSessionAfterInvalidation,
    onRelocateCompleted: refreshCredentialSummaryAfterRelocate,
    onCommitSettled: settleCommitDraft,
    onCommitStarted: recordCommitStart,
    onNotice: showNotice,
  });

  const allowWriteStart = useCallback((continuationOf?: string): boolean => {
    const presentation = getJobPresentation();
    const presentedJob = getPresentedJob();
    // Conflict attention keeps the result open, but must not block its own
    // resolution after a complete postflight. Actual writers still block.
    const verifiedContinuationOf = presentedJob?.id === continuationOf
      && presentedPostflightReady && getConflictInventory()?.state === "complete"
      ? continuationOf : undefined;
    const blockingJob = [presentedJob, getActiveJob()].find((job) => job && shouldBlockAnotherWrite(
      presentation?.id === job.id ? presentation : undefined,
      job.id, job.state, job.errorCode, verifiedContinuationOf,
    ));
    if (!blockingJob) return true;
    openJobProgress();
    return false;
  }, [getActiveJob, getConflictInventory, getJobPresentation, getPresentedJob, openJobProgress, presentedPostflightReady]);

  const acquireWriteIntent = useCallback<AcquireWriteIntent>((key, existing, continuationOf) => {
    const gate = writeIntentGate.current;
    if (existing && gate.owns(existing)) return existing;
    if (!allowWriteStart(continuationOf)) return undefined;
    return gate.acquire(key);
  }, [allowWriteStart]);

  const releaseWriteIntent = useCallback((lease: WriteIntentLease): boolean => (
    writeIntentGate.current.release(lease)
  ), []);

  const waitForWriteCredentials = useCallback((
    lease: WriteIntentLease,
  ): Promise<void> => new Promise<void>((resolve, reject) => {
    let settled = false;
    requestCredentials(async () => {
      if (settled) return;
      settled = true;
      resolve();
    }, undefined, () => {
      if (settled) return;
      settled = true;
      releaseWriteIntent(lease);
      reject(new Error(t("appFeedback.credentialsMissing")));
    });
  }), [releaseWriteIntent, requestCredentials, t]);

  const releaseOperationWriteIntent = useCallback((lease = operationWriteIntent.current) => {
    if (!lease) return;
    if (operationWriteIntent.current === lease) operationWriteIntent.current = undefined;
    releaseWriteIntent(lease);
  }, [releaseWriteIntent]);

  const cancelOperation = useCallback(() => {
    operationRequestGeneration.current += 1;
    operationPreviewInFlight.current = undefined; // a late preview is discarded by the generation check
    releaseOperationWriteIntent();
    setOperationPreview(undefined);
    setOperationDraft(undefined);
    setOperationBusy(false);
    revertTask.clear();
  }, [releaseOperationWriteIntent, revertTask]);

  // the recovery surface owns its own state outside App.
  const recoveryTask = useRecoveryTask({
    acquireWriteIntent,
    onRestoreOpen: (open) => setForegroundTaskOpen(open),
    onLeaseAcquired: (lease) => { operationWriteIntent.current = lease; },
    onBeforeOpen: () => {
      operationRequestGeneration.current += 1;
      setOperationPreview(undefined);
      setOperationDraft(undefined);
      revertTask.clear();
    },
    onReadOnlyBlocked: () => showNotice(t("appFeedback.readOnly"), "error"),
  });

  // the credential dialog's scope rows are derived outside App, so no
  // call site can ask for credentials without saying what they are for.
  const beginOperation = useCallback((kind: OperationKind, paths: string[] = [], accept?: ConflictResolutionChoice, extra?: { reviewDirectly: true }) => {
    if (session?.readOnly) {
      showNotice(t("appFeedback.readOnly"), "error");
      return false;
    }
    const lease = acquireWriteIntent(`operation:${kind}`);
    if (!lease) return false;
    operationWriteIntent.current = lease;
    operationRequestGeneration.current += 1;
    setOperationPreview(undefined);
    revertTask.clear();
    setOperationDraft({ kind, paths, ...(accept ? { accept } : {}), ...extra, ...(kind === "checkout" && info ? { repositoryUrl: info.repositoryUrl } : {}) });
    return true;
  }, [acquireWriteIntent, revertTask, session?.readOnly, info?.repositoryUrl, showNotice, t]);

  const reviewOperation = useCallback(async (
    request: OperationRequest,
    existingLease = operationWriteIntent.current,
  ) => {
    const lease = acquireWriteIntent(`operation:${request.kind}`, existingLease);
    if (!lease) return;
    if (operationPreviewInFlight.current) return;
    operationPreviewInFlight.current = lease;
    operationWriteIntent.current = lease;
    const generation = operationRequestGeneration.current + 1;
    operationRequestGeneration.current = generation;
    pendingOperationRequest.current = request;
    setOperationFailure(undefined);
    setOperationBusy(true);
    try {
      const preview = await api.previewOperation(request);
      if (operationRequestGeneration.current !== generation || operationWriteIntent.current !== lease) {
        return;
      }
      setOperationPreview(preview);
    } catch (error) {
      if (operationRequestGeneration.current !== generation || operationWriteIntent.current !== lease) {
        return;
      }
      if (!handleApiError(
        error,
        async () => { await reviewOperation(request, lease); },
        request.kind === "relocate" ? request.toRepositoryRoot : undefined,
        () => cancelOperation(),
      )) {
        releaseOperationWriteIntent(lease);
        setOperationFailure(describeApiError(error, t, t("appFeedback.operationPreviewFailed")));
      }
    } finally {
      if (operationPreviewInFlight.current === lease) operationPreviewInFlight.current = undefined;
      if (operationRequestGeneration.current === generation) setOperationBusy(false);
    }
  }, [acquireWriteIntent, api, cancelOperation, handleApiError, releaseOperationWriteIntent, showNotice, t]);
  const { start: startUpdateAfterRejectedCommit, noteStarted: noteOperationJobStarted, isFollowUp: isUpdateAfterRejectedCommit } = useUpdateAfterRejectedCommit({ beginOperation, reviewOperation });

  const handleJobStarted = useCallback((
    job: OperationJobSnapshot,
    authenticationRetry?: () => Promise<void>,
    repositoryRoot?: string,
    commitDraftRevision?: number,
    writeIntent?: WriteIntentLease,
  ) => {
    startJob(job, {
      ...(authenticationRetry
        ? { authenticationRetry: { run: authenticationRetry, ...(repositoryRoot ? { repositoryRoot } : {}) } }
        : {}),
      ...(commitDraftRevision === undefined ? {} : { commitDraftRevision }),
    });
    setOperationPreview(undefined);
    setOperationDraft(undefined);
    if (writeIntent) {
      if (operationWriteIntent.current === writeIntent) operationWriteIntent.current = undefined;
      releaseWriteIntent(writeIntent);
    }
  }, [releaseWriteIntent, startJob]);

  const handleConflictEditorJobStarted = useCallback((job: OperationJobSnapshot, writeIntent: WriteIntentLease) => {
    startConflictEditorJob(job);
    if (operationWriteIntent.current === writeIntent) operationWriteIntent.current = undefined;
    releaseWriteIntent(writeIntent);
  }, [releaseWriteIntent, startConflictEditorJob]);

  const loadInlineConflict = useCallback((path: string): Promise<ConflictDocument> => (
    api.conflict(path)
  ), [api]);

  const previewInlineResolve = useCallback(async (
    path: string,
    choice: ConflictResolutionChoice,
  ): Promise<OperationPreview> => {
    const parent = getPresentedJob();
    const inventory = getConflictInventory();
    if (!parent || (parent.kind !== "update" && parent.kind !== "commit") || !isTerminalJob(parent)) {
      throw new Error(t("appFeedback.quickOnlyUpdateCommit"));
    }
    if (session?.readOnly) throw new Error(t("appFeedback.readOnly"));
    if (
      inlinePostflightPending
      || (activeInlineJob && !isTerminalJob(activeInlineJob))
      || (activeJob && activeJob.id !== parent.id && !isTerminalJob(activeJob))
    ) {
      throw new Error(t("appFeedback.finishCurrentResolution"));
    }
    if (!inventory || inventory.state !== "complete") {
      throw new Error(t("appFeedback.retryConflictScan"));
    }
    if (!presentedPostflightReady) {
      throw new Error(t("appFeedback.waitUpdatePostflight"));
    }
    const target = inventory.conflicts.find((item) => item.path === path);
    if (!target || target.stale) {
      throw new Error(t("appFeedback.conflictNoLongerPresent"));
    }
    const lease = acquireWriteIntent("inline-resolve:preview", undefined, parent.id);
    if (!lease) throw new Error(t("appFeedback.finishActiveWrite"));
    inlineResolvePendingWriteIntent.current = lease;
    for (;;) {
      try {
        const preview = await api.previewOperation({
          kind: "resolve",
          paths: [path],
          accept: choice,
        });
        if (
          inlineResolvePendingWriteIntent.current !== lease
          || !writeIntentGate.current.owns(lease)
        ) {
          throw new Error(t("appFeedback.resolutionPreviewCancelled"));
        }
        inlineResolvePendingWriteIntent.current = undefined;
        inlineResolveWriteIntents.current.set(preview.previewId, lease);
        return preview;
      } catch (error) {
        if (!isAuthRequired(error)) {
          if (inlineResolvePendingWriteIntent.current === lease) {
            inlineResolvePendingWriteIntent.current = undefined;
          }
          releaseWriteIntent(lease);
          throw error;
        }
        try {
          await waitForWriteCredentials(lease);
        } catch (credentialError) {
          if (inlineResolvePendingWriteIntent.current === lease) {
            inlineResolvePendingWriteIntent.current = undefined;
          }
          releaseWriteIntent(lease);
          throw credentialError;
        }
        if (
          inlineResolvePendingWriteIntent.current !== lease
          || !writeIntentGate.current.owns(lease)
        ) {
          if (inlineResolvePendingWriteIntent.current === lease) {
            inlineResolvePendingWriteIntent.current = undefined;
          }
          releaseWriteIntent(lease);
          throw new Error(t("appFeedback.resolutionPreviewCancelled"));
        }
      }
    }
  }, [acquireWriteIntent, activeInlineJob, activeJob, api, getConflictInventory, getPresentedJob, inlinePostflightPending, presentedPostflightReady, releaseWriteIntent, session?.readOnly, t, waitForWriteCredentials]);

  const releaseInlineResolvePreview = useCallback((previewId?: string) => {
    const pendingLease = inlineResolvePendingWriteIntent.current;
    if (pendingLease) {
      inlineResolvePendingWriteIntent.current = undefined;
      releaseWriteIntent(pendingLease);
    }
    if (!previewId) return;
    const lease = inlineResolveWriteIntents.current.get(previewId);
    if (!lease) return;
    inlineResolveWriteIntents.current.delete(previewId);
    releaseWriteIntent(lease);
  }, [releaseWriteIntent]);

  const executeInlineResolve = useCallback(async (
    previewId: string,
    path: string,
  ): Promise<OperationJobSnapshot> => {
    const parent = getPresentedJob();
    if (!parent || (parent.kind !== "update" && parent.kind !== "commit") || !isTerminalJob(parent)) {
      throw new Error(t("appFeedback.resultNoLongerAvailable"));
    }
    if (!presentedPostflightReady) {
      throw new Error(t("appFeedback.waitUpdatePostflight"));
    }
    if (
      inlinePostflightPending
      || (activeInlineJob && !isTerminalJob(activeInlineJob))
      || (activeJob && activeJob.id !== parent.id && !isTerminalJob(activeJob))
    ) {
      throw new Error(t("appFeedback.finishCurrentResolution"));
    }
    const existingLease = inlineResolveWriteIntents.current.get(previewId);
    if (!existingLease) throw new Error(t("appFeedback.resolutionPreviewInactive"));
    inlineResolveWriteIntents.current.delete(previewId);
    const lease = acquireWriteIntent("inline-resolve:execute", existingLease, parent.id);
    if (!lease) throw new Error(t("appFeedback.finishActiveWrite"));
    setInlinePostflightPending(true);
    try {
      let job: OperationJobSnapshot;
      for (;;) {
        try {
          job = await api.executeOperation(previewId);
          break;
        } catch (error) {
          if (!isAuthRequired(error)) throw error;
          await waitForWriteCredentials(lease);
        }
      }
      const context: InlineResolveContext = {
        jobId: job.id,
        parentJobId: parent.id,
        path,
        previousPaths: conflictedPaths,
      };
      startInlineResolveJob(job, context);
      releaseWriteIntent(lease);
      return job;
    } catch (error) {
      releaseWriteIntent(lease);
      setInlinePostflightPending(false);
      throw error;
    }
  }, [acquireWriteIntent, activeInlineJob, activeJob, api, conflictedPaths, getPresentedJob, inlinePostflightPending, presentedPostflightReady, releaseWriteIntent, startInlineResolveJob, t, waitForWriteCredentials]);

  const executeOperation = useCallback(async (explicitPreviewId?: string) => {
    const previewId = explicitPreviewId ?? operationPreview?.previewId;
    if (!previewId) return;
    if (operationExecuteInFlight.current) return;
    const request = pendingOperationRequest.current;
    const lease = acquireWriteIntent(
      `operation:${request?.kind ?? operationPreview?.kind ?? "unknown"}`,
      operationWriteIntent.current,
    );
    if (!lease) {
      cancelOperation();
      return;
    }
    operationExecuteInFlight.current = lease;
    operationWriteIntent.current = lease;
    setOperationBusy(true);
    try {
      const job = await api.executeOperation(previewId);
      noteOperationJobStarted(request, job);
      handleJobStarted(
        job,
        request ? async () => { await reviewOperation(request, lease); } : undefined,
        request?.kind === "relocate" ? request.toRepositoryRoot : undefined,
        undefined,
        lease,
      );
      if (operationWriteIntent.current === lease) operationWriteIntent.current = undefined;
    } catch (error) {
      setOperationPreview(undefined);
      if (!request || !handleApiError(
        error,
        async () => { await reviewOperation(request, lease); },
        request.kind === "relocate" ? request.toRepositoryRoot : undefined,
        () => cancelOperation(),
      )) {
        releaseOperationWriteIntent(lease);
        setOperationFailure(describeApiError(error, t, t("appFeedback.operationFailed")));
        if (session?.info) await refreshStatus();
      }
    } finally {
      if (operationExecuteInFlight.current === lease) operationExecuteInFlight.current = undefined;
      setOperationBusy(false);
    }
  }, [acquireWriteIntent, api, cancelOperation, handleApiError, handleJobStarted, noteOperationJobStarted, operationPreview, refreshStatus, releaseOperationWriteIntent, reviewOperation, session?.info, showNotice, t]);

  // the revert dialog previews and confirms on its own surface, so it
  // only needs the shared execution entry point; the write-intent lease is
  // already held by `beginOperation("revert", …)`.
  const confirmRevertPreview = useCallback((previewId: string) => {
    revertTask.clear();
    void executeOperation(previewId);
  }, [executeOperation, revertTask]);
  // Revert confirms inside RevertDialog, so the generic modal only ever
  // receives a preview of another kind.
  const taskDialogs = (
    <WorkbenchTaskDialogs
      draft={operationDraft}
      preview={operationPreview}
      busy={operationBusy}
      failure={operationFailure}
      basePath={session?.basePath ?? ""}
      {...(info ? { workingCopyInfo: info } : {})}
      api={api}
      {...(revertTask.failure ? { revertFailure: revertTask.failure } : {})}
      {...(recoveryTask.restore ? { recoveryRestore: recoveryTask.restore } : {})}
      onRevertPreviewChange={setOperationPreview}
      onRevertPreviewFailed={handleRevertPreviewFailed}
      onRevertConfirm={confirmRevertPreview}
      onReview={(request) => void reviewOperation(request)}
      onConfirm={() => void executeOperation()}
      onCancel={cancelOperation}
    />
  );

  const runDefaultUpdate = useCallback(async (existingLease?: WriteIntentLease) => {
    if (!session?.info) return;
    if (session.readOnly) {
      showNotice(t("appFeedback.readOnly"), "error");
      return;
    }
    if (foregroundDialogOpen) return;
    const lease = acquireWriteIntent("default-update", existingLease);
    if (!lease) return;

    // One contract decides what the fixed-parameter Update is, so this entry
    // point cannot drift from the advanced form.
    const decision = decideDefaultUpdate({
      hasWorkingCopy: Boolean(session.info),
      readOnly: false,
      foregroundDialogOpen: false,
      executionIncludesExternals: includeExternals,
    });
    if (decision.kind !== "run") {
      releaseWriteIntent(lease);
      return;
    }
    const request = decision.request;
    setDefaultUpdatePending(true);
    setOperationBusy(true);
    try {
      const preview = await api.previewOperation(request);
      const job = await api.executeOperation(preview.previewId);
      handleJobStarted(
        job,
        async () => { await defaultUpdateRetry.current?.(); },
        undefined,
        undefined,
        lease,
      );
    } catch (error) {
      if (!handleApiError(
        error,
        async () => { await runDefaultUpdate(lease); },
        undefined,
        () => {
          releaseWriteIntent(lease);
        },
      )) {
        releaseWriteIntent(lease);
        showNotice(describeApiError(error, t, t("appFeedback.defaultUpdateFailed")).message, "error");
      }
    } finally {
      setOperationBusy(false);
      setDefaultUpdatePending(false);
    }
  }, [acquireWriteIntent, api, foregroundDialogOpen, handleApiError, handleJobStarted, includeExternals, releaseWriteIntent, session?.info, session?.readOnly, showNotice, t]);

  useEffect(() => {
    defaultUpdateRetry.current = runDefaultUpdate;
  }, [runDefaultUpdate]);

  const mutateAutomationProfiles = useCallback(async <Result,>(
    operation: string,
    request: () => Promise<Result>,
    profilesFromResult: (result: Result) => AutomationProfileList,
    failureMessage: string,
    successMessage?: (result: Result) => string | undefined,
  ): Promise<Result | undefined> => {
    const contextId = automationProfileMutationContext;
    if (contextId !== automationProfileMutationContextRef.current) return undefined;
    const ticket = automationProfileMutationGate.current.acquire(contextId, operation);
    if (!ticket) return undefined;
    setAutomationProfileMutationBusy(true);
    try {
      const result = await request();
      if (!automationProfileMutationGate.current.owns(
        ticket,
        automationProfileMutationContextRef.current,
      )) {
        return undefined;
      }
      setAutomationProfiles(profilesFromResult(result));
      const message = successMessage?.(result);
      if (message) showNotice(message);
      return result;
    } catch (error) {
      if (automationProfileMutationGate.current.owns(
        ticket,
        automationProfileMutationContextRef.current,
      )) {
        showNotice(describeApiError(error, t, failureMessage).message, "error");
      }
      return undefined;
    } finally {
      if (automationProfileMutationGate.current.release(
        ticket,
        automationProfileMutationContextRef.current,
      )) {
        setAutomationProfileMutationBusy(false);
      }
    }
  }, [automationProfileMutationContext, showNotice]);

  const addAutomationScript = useCallback(async () => {
    if (session?.readOnly) {
      showNotice(t("appFeedback.readOnly"), "error");
      return;
    }
    await mutateAutomationProfiles(
      "add",
      () => api.selectAutomationScript(preferences.locale),
      (selection) => selection.profiles,
      t("appFeedback.automationAddFailed"),
      (selection) => selection.cancelled ? undefined : t("appFeedback.automationAdded"),
    );
  }, [api, mutateAutomationProfiles, preferences.locale, session?.readOnly, showNotice, t]);

  const runAutomationScript = useCallback(async (profileId?: string) => {
    if (session?.readOnly || !session?.info) {
      showNotice(t("appFeedback.readOnly"), "error");
      return;
    }
    const lease = acquireWriteIntent("automation-script");
    if (!lease) return;
    setAutomationBusy(true);
    try {
      let targetProfileId = profileId ?? automationProfiles.defaultProfileId;
      if (!targetProfileId) {
        const selection = await mutateAutomationProfiles(
          "select-for-run",
          () => api.selectAutomationScript(preferences.locale),
          (result) => result.profiles,
          t("appFeedback.automationChooseFailed"),
        );
        if (!selection || selection.cancelled) {
          releaseWriteIntent(lease);
          return;
        }
        targetProfileId = selection.profiles.defaultProfileId;
        if (!targetProfileId) throw new Error(t("appFeedback.automationChooseBeforeRun"));
      }
      handleJobStarted(
        await api.runAutomationScript(targetProfileId),
        undefined,
        undefined,
        undefined,
        lease,
      );
    } catch (error) {
      releaseWriteIntent(lease);
      showNotice(describeApiError(error, t, t("appFeedback.automationStartFailed")).message, "error");
    } finally {
      setAutomationBusy(false);
    }
  }, [acquireWriteIntent, api, automationProfiles.defaultProfileId, handleJobStarted, mutateAutomationProfiles, preferences.locale, releaseWriteIntent, session?.info, session?.readOnly, showNotice, t]);

  const setAutomationDefault = useCallback(async (profileId: string) => {
    await mutateAutomationProfiles(
      `set-default:${profileId}`,
      () => api.setAutomationDefault(profileId),
      (profiles) => profiles,
      t("appFeedback.automationDefaultFailed"),
    );
  }, [api, mutateAutomationProfiles, t]);

  const editAutomationScript = useCallback(async (profileId: string) => {
    try {
      await api.editAutomationScript(profileId);
    } catch (error) {
      showNotice(describeApiError(error, t, t("appFeedback.automationOpenFailed")).message, "error");
    }
  }, [api, showNotice, t]);

  const removeAutomationProfile = useCallback(async (profileId: string) => {
    await mutateAutomationProfiles(
      `remove:${profileId}`,
      () => api.removeAutomationProfile(profileId),
      (profiles) => profiles,
      t("appFeedback.automationRemoveFailed"),
    );
  }, [api, mutateAutomationProfiles, t]);

  const runRepositoryToolRead = useCallback(async <T,>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (isAuthRequired(error)) {
        requestCredentials();
      }
      throw error;
    }
  }, [requestCredentials]);

  const previewRepositoryToolOperation = useCallback(async (
    request: OperationRequest,
    existingLease?: WriteIntentLease,
  ): Promise<OperationPreview> => {
    const lease = acquireWriteIntent(`repository-tools:${request.kind}`, existingLease);
    if (!lease) throw new Error(t("appFeedback.finishActiveWrite"));
    repositoryPendingWriteIntent.current = lease;
    setOperationBusy(true);
    try {
      for (;;) {
        try {
          const preview = await api.previewOperation(request);
          if (
            repositoryPendingWriteIntent.current !== lease
            || !writeIntentGate.current.owns(lease)
          ) {
            throw new Error(t("appFeedback.writePreviewCancelled"));
          }
          repositoryPendingWriteIntent.current = undefined;
          const previous = repositoryPreviewWriteIntents.current.get(preview.previewId);
          if (previous && previous !== lease) releaseWriteIntent(previous);
          repositoryPreviewWriteIntents.current.set(preview.previewId, lease);
          return preview;
        } catch (error) {
          if (!isAuthRequired(error)) {
            if (repositoryPendingWriteIntent.current === lease) {
              repositoryPendingWriteIntent.current = undefined;
            }
            releaseWriteIntent(lease);
            throw error;
          }
          try {
            await waitForWriteCredentials(lease);
          } catch (credentialError) {
            if (repositoryPendingWriteIntent.current === lease) {
              repositoryPendingWriteIntent.current = undefined;
            }
            releaseWriteIntent(lease);
            throw credentialError;
          }
          if (
            repositoryPendingWriteIntent.current !== lease
            || !writeIntentGate.current.owns(lease)
          ) {
            if (repositoryPendingWriteIntent.current === lease) {
              repositoryPendingWriteIntent.current = undefined;
            }
            releaseWriteIntent(lease);
            throw new Error(t("appFeedback.writePreviewCancelled"));
          }
        }
      }
    } finally {
      setOperationBusy(false);
    }
  }, [acquireWriteIntent, api, releaseWriteIntent, t, waitForWriteCredentials]);

  const runRepositoryToolOperation = useCallback(async (approvedPreviewId: string): Promise<void> => {
    const existingLease = repositoryPreviewWriteIntents.current.get(approvedPreviewId);
    if (!existingLease) throw new Error(t("appFeedback.writePreviewInactive"));
    repositoryPreviewWriteIntents.current.delete(approvedPreviewId);
    const lease = acquireWriteIntent("repository-tools:execute", existingLease);
    if (!lease) throw new Error(t("appFeedback.finishActiveWrite"));
    setOperationBusy(true);
    try {
      for (;;) {
        try {
          const job = await api.executeOperation(approvedPreviewId);
          handleJobStarted(job, undefined, undefined, undefined, lease);
          return;
        } catch (error) {
          if (!isAuthRequired(error)) {
            releaseWriteIntent(lease);
            throw error;
          }
          await waitForWriteCredentials(lease);
        }
      }
    } finally {
      setOperationBusy(false);
    }
  }, [acquireWriteIntent, api, handleJobStarted, releaseWriteIntent, t, waitForWriteCredentials]);

  const releaseRepositoryToolPreview = useCallback((previewId: string | undefined) => {
    const pendingLease = repositoryPendingWriteIntent.current;
    if (pendingLease) {
      repositoryPendingWriteIntent.current = undefined;
      releaseWriteIntent(pendingLease);
    }
    if (!previewId) return;
    const lease = repositoryPreviewWriteIntents.current.get(previewId);
    if (!lease) return;
    repositoryPreviewWriteIntents.current.delete(previewId);
    releaseWriteIntent(lease);
  }, [releaseWriteIntent]);

  const repositoryToolActions = useMemo<RepositoryToolsActions>(() => ({
    previewBranchOrTag: async (request) => {
      if (!info) throw new Error(t("appFeedback.activeWorkingCopyRequired"));
      const preview = await previewRepositoryToolOperation({
        kind: request.kind,
        sourceUrl: request.sourceUrl,
        sourceRevision: String(request.sourceRevision),
        targetUrl: repositoryChildUrl(info.repositoryRoot, request.targetRelativePath),
        message: request.message,
      });
      return repositoryOperationPreview(preview);
    },
    runBranchOrTag: async (_request, preview) => {
      await runRepositoryToolOperation(preview.previewId);
    },
    previewMerge: async (request) => {
      const operation: OperationRequest = {
        kind: "merge",
        sourceUrl: request.sourceUrl,
        targetPath: request.targetPath,
        revisionRange: `${request.startRevision}:${request.endRevision}`,
      };
      const preview = await previewRepositoryToolOperation(operation);
      return {
        previewId: preview.previewId,
        summary: `${previewDetail(preview, "revision-range") ?? `${request.startRevision}:${request.endRevision}`} → ${request.targetPath}`,
        paths: preview.paths.map((itemPath) => ({ action: "", path: itemPath })),
        warnings: visibleOperationWarnings(localizeOperationPreviewForDocument(preview)),
      };
    },
    runMerge: async (request, preview) => {
      if (!preview.previewId) throw new Error(t("appFeedback.mergeDryRunRequired"));
      await runRepositoryToolOperation(preview.previewId);
    },
    loadBlame: async (request) => {
      const result = await runRepositoryToolRead(() => api.blame(
        request.path,
        request.startRevision,
        request.endRevision,
      ));
      return { path: request.path, revision: request.endRevision, lines: result.lines };
    },
    loadProperties: async (request) => {
      const targets = await runRepositoryToolRead(() => api.properties(request.path));
      return targets[0]?.properties ?? [];
    },
    previewPropertyChange: async (change) => {
      return repositoryOperationPreview(await previewRepositoryToolOperation(propertyOperation(change)));
    },
    runPropertyChange: async (_change, preview) => {
      await runRepositoryToolOperation(preview.previewId);
    },
    exportPatch: async (request) => {
      if (!info) throw new Error(t("appFeedback.activeWorkingCopyRequired"));
      const result = await runRepositoryToolRead(() => api.exportPatch(request.paths));
      const fileCount = new Set([...result.patch.matchAll(/^Index:\s+(.+)$/gmu)].map((match) => match[1])).size;
      return {
        name: `${scopeName(info.scopePath)}-r${info.revision}.patch`,
        text: result.patch,
        byteLength: result.byteLength,
        fileCount,
        rawBase64: result.patchBase64,
      };
    },
    previewPatch: async (request) => {
      if (!info || request.workingCopyRoot !== info.scopePath) {
        throw new Error(t("appFeedback.patchScopeMismatch"));
      }
      const preview = await previewRepositoryToolOperation({
        kind: "patch-apply",
        patch: request.rawBase64 ?? request.text,
        patchEncoding: request.rawBase64 ? "base64" : "utf8",
        strip: request.strip,
      });
      const patchByteLength = previewDetail(preview, "patch-bytes");
      const patchSha256 = previewDetail(preview, "patch-sha256");
      if (!patchByteLength || !/^\d+$/u.test(patchByteLength) || !patchSha256 || !/^[a-f0-9]{64}$/u.test(patchSha256)) {
        releaseRepositoryToolPreview(preview.previewId);
        throw new Error(t("appFeedback.patchPreviewMetadataMissing"));
      }
      return {
        previewId: preview.previewId,
        applicable: true,
        summary: t("appFeedback.patchPreviewSummary", { count: preview.paths.length, sha: patchSha256.slice(0, 12) }),
        byteLength: Number(patchByteLength),
        sha256: patchSha256,
        files: preview.paths.map((itemPath) => ({ path: itemPath, status: "applicable" as const })),
        warnings: visibleOperationWarnings(localizeOperationPreviewForDocument(preview)),
      };
    },
    applyPatch: async (request, preview) => {
      if (!info || request.workingCopyRoot !== info.scopePath) {
        throw new Error(t("appFeedback.patchScopeMismatch"));
      }
      const previewId = request.previewId ?? preview?.previewId;
      if (!previewId) throw new Error(t("appFeedback.patchDryRunRequired"));
      await runRepositoryToolOperation(previewId);
    },
    releaseWritePreview: releaseRepositoryToolPreview,
  }), [api, info, previewRepositoryToolOperation, releaseRepositoryToolPreview, runRepositoryToolOperation, runRepositoryToolRead, t]);

  const openConflictEditorFromProgress = useCallback((path?: string) => {
    void navigateToView("conflicts", () => {
      setConflictReviewPath(path);
      dismissForConflictEditor();
    });
  }, [dismissForConflictEditor, navigateToView]);

  const retryJobWithCredentials = useCallback((job: OperationJobSnapshot) => {
    const retry = prepareAuthenticationRetry(job);
    if (!retry) return;
    requestCredentials(async () => {
      await retry.run();
    }, retry.repositoryRoot);
  }, [prepareAuthenticationRetry, requestCredentials]);

  const clearCredentials = useCallback(async () => {
    setCredentials(await api.clearCredentials());
    showNotice(t("shell.sessionCredentialCleared"));
  }, [api, showNotice]);
  const refreshSvnEnvironment = useCallback(async () => {
    setSvnEnvironmentState((current) => ({ ...current, refreshing: true }));
    try {
      const value = await api.svnEnvironment();
      setSvnEnvironmentState({ value, refreshing: false });
    } catch (error) {
      setSvnEnvironmentState((current) => ({ ...current, refreshing: false }));
      showNotice(describeApiError(error, t, t("appFeedback.svnEnvironmentRefreshFailed")).message, "error");
    }
  }, [api, showNotice, t]);
  useAbortableEffect((bootstrapSignal) => {
    if (!token) {
      setFatalError(latestTranslator.current("shell.sessionTokenMissing"));
      setLoading(false);
      return;
    }
    Promise.all([api.session(), api.preferences(), api.credentialSummary(), api.svnEnvironment()])
      .then(async ([nextSession, nextPreferences, credentialSummary, nextSvnEnvironment]) => {
        const nextStorageScope = nextSession.workingCopyId ?? nextSession.sessionId;
        sessionStorageScope.current = nextStorageScope;
        const nextUiStateContext = nextSession.info
          ? {
              scopeId: nextStorageScope,
              repositoryUuid: nextSession.info.repositoryUuid,
            }
          : undefined;
        workingCopyUiStateContext.current = nextUiStateContext;
        const restoredUiState = nextUiStateContext
          ? readWorkingCopyUiState(window.sessionStorage, nextUiStateContext)
          : undefined;
        pendingInitialConflictView.current = restoredUiState?.shell.view === "conflicts";
        if (restoredUiState) {
          const restoredView = restoredUiState.shell.view === "conflicts"
            ? "changes"
            : restoredUiState.shell.view;
          setView(restoredView);
          setRepositoryToolsTab(restoredUiState.shell.repositoryToolsTab);
          setChangeFilters(new Set(restoredUiState.shell.changeFilters));
          setChangeKindFilters(new Set(restoredUiState.shell.changeKindFilters));
          setIncludeExternals(restoredUiState.shell.includeExternals);
        }
        const activeJobStorageKey = scopedSessionStorageKey(ACTIVE_JOB_STORAGE_KEY, nextStorageScope);
        const inlineStorageKey = scopedSessionStorageKey(INLINE_RESOLVE_STORAGE_KEY, nextStorageScope);
        const legacyActiveJob = window.sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
        const legacyInlineResolve = window.sessionStorage.getItem(INLINE_RESOLVE_STORAGE_KEY);
        if (!window.sessionStorage.getItem(activeJobStorageKey) && legacyActiveJob) {
          window.sessionStorage.setItem(activeJobStorageKey, legacyActiveJob);
        }
        if (!window.sessionStorage.getItem(inlineStorageKey) && legacyInlineResolve) {
          window.sessionStorage.setItem(inlineStorageKey, legacyInlineResolve);
        }
        window.sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
        window.sessionStorage.removeItem(INLINE_RESOLVE_STORAGE_KEY);
        setSession(nextSession);
        setSvnEnvironmentState({ value: nextSvnEnvironment, refreshing: false });
        const preferenceBootstrap = preferenceTransactions.current.bootstrap(
          normalizeUiPreferences(nextPreferences),
        );
        if (preferenceBootstrap.publish) setPreferences(preferenceBootstrap.preferences);
        setCredentials(credentialSummary);
        if (nextSession.info) {
          try {
            setAutomationProfiles(await api.automationProfiles());
          } catch (error) {
            setAutomationProfiles({ profiles: [] });
            showNotice(describeApiError(error, latestTranslator.current, latestTranslator.current("appFeedback.automationLoadFailed")).message, "error");
          }
        } else {
          setAutomationProfiles({ profiles: [] });
        }
        const handoffWarningKey = handoffWarningStorageKey(nextSession.sessionId);
        const handoffWarning = window.sessionStorage.getItem(handoffWarningKey);
        if (handoffWarning) {
          window.sessionStorage.removeItem(handoffWarningKey);
          showNotice(handoffWarning, "error");
        }
        if (nextSession.mode === "working-copy" && nextSvnEnvironment.status === "ready") {
          void loadInitialStatus(bootstrapSignal);
          void refreshInitialConflictInventory()
            .then((result) => {
              if (result.state !== "complete") {
                pendingInitialConflictView.current = false;
                return;
              }
              const next = result.value;
              if (pendingInitialConflictView.current) {
                pendingInitialConflictView.current = false;
                if (next.conflicts.length > 0 && viewRef.current === "changes") {
                  setView("conflicts");
                } else {
                  persistWorkingCopyUiState({ shell: { view: "changes" } });
                }
              }
            });
        }
        const storedRaw = window.sessionStorage.getItem(activeJobStorageKey);
        const storedPresentation = parseActiveJobPresentation(storedRaw);
        if (
          storedRaw
          && (
            !storedPresentation
            || (storedPresentation.acknowledged && !storedPresentation.postflightPending)
          )
        ) {
          restoreJob(undefined, undefined, undefined);
        }
        let restoredPresentation = storedPresentation?.acknowledged && !storedPresentation.postflightPending
          ? undefined
          : storedPresentation;
        let restoredResult = restoredPresentation
          ? await api.job(restoredPresentation.id).catch(() => undefined)
          : undefined;
        const runningJob = (await api.jobs().catch(() => []))
          .find((job) => !TERMINAL_JOB_STATES.has(job.state));
        const storedInlineContext = parseInlineResolveContext(
          window.sessionStorage.getItem(inlineStorageKey),
        );
        const restoredInlineContext = runningJob
          && restoredResult
          && runningJob.kind === "resolve"
          && storedInlineContext?.jobId === runningJob.id
          && storedInlineContext.parentJobId === restoredResult.id
          ? storedInlineContext
          : undefined;
        if (runningJob && (!restoredResult || (runningJob.id !== restoredResult.id && !restoredInlineContext))) {
          restoredResult = runningJob;
          restoredPresentation = {
            id: runningJob.id,
            visible: false,
            acknowledged: false,
            postflightPending: true,
          };
        }
        if (!restoredInlineContext && storedInlineContext) {
          window.sessionStorage.removeItem(inlineStorageKey);
        }
        if (restoredResult) {
          const restoredActive = restoredInlineContext && runningJob ? runningJob : restoredResult;
          restoreJob(restoredActive, restoredPresentation ?? {
            id: restoredResult.id,
            visible: false,
            acknowledged: false,
            postflightPending: true,
          }, restoredInlineContext);
        } else {
          restoreJob(undefined, undefined, undefined);
        }
      })
      .catch((error: unknown) => {
        if (!bootstrapSignal.aborted) {
          setFatalError(error instanceof Error ? error.message : latestTranslator.current("shell.openFailed"));
        }
      })
      .finally(() => {
        if (!bootstrapSignal.aborted) setLoading(false);
      });
  }, [api, loadInitialStatus, persistWorkingCopyUiState, refreshInitialConflictInventory, restoreJob, showNotice, token]);

  const presentedJob = presentedOperationJob
    && jobPresentation?.id === presentedOperationJob.id
    && (!jobPresentation.acknowledged || jobPresentation.postflightPending)
    ? presentedOperationJob
    : undefined;
  const backgroundJob = shouldShowOperationStatus(jobPresentation, presentedOperationJob?.id)
    ? activeInlineJob ?? presentedOperationJob
    : undefined;
  const automationFeedbackJob = backgroundJob?.kind === "automation-script" ? backgroundJob : undefined;
  const workingCopyBackgroundJob = automationFeedbackJob ? undefined : backgroundJob;
  const resultWindow = useResultWindow({
    job: presentedJob,
    terminal: isTerminalJob(presentedJob),
    postflightReady: presentedPostflightReady,
    conflictScanFailed,
    ...(conflictInventory ? { conflictInventory } : {}),
    operationEvents,
    resolvedConflictPaths,
  });
  setDocumentLocale(preferences.locale);
  const svnEnvironment = svnEnvironmentState.value;
  const startupFailed = Boolean(fatalError || !session || !svnEnvironment || (session.mode === "working-copy" && !info));
  useEffect(() => { document.title = loading ? t("app.opening", { productName: PRODUCT_DISPLAY_NAME }) : startupFailed ? t("app.openFailed", { productName: PRODUCT_DISPLAY_NAME }) : PRODUCT_DISPLAY_NAME; }, [loading, startupFailed, t]);

  if (loading) return <LaunchState label={t("app.opening", { productName: PRODUCT_DISPLAY_NAME })} />;
  if (fatalError || !session || !svnEnvironment || (session.mode === "working-copy" && !info)) {
    return (
      <main class="launch-state launch-state--error">
        <Icon name="error" /><h1>{t("app.openFailed", { productName: PRODUCT_DISPLAY_NAME })}</h1>
        <p>{fatalError ?? t("app.sessionUnavailable", {})}</p>
      </main>
    );
  }

  const workingCopyReady = Boolean(info && snapshot);
  const automationJobRunning = activeJob?.kind === "automation-script" && !isTerminalJob(activeJob);
  const menuItems = useMemo(() => ({
    file: [
      { id: "checkout-working-copy", label: t("shell.menu.checkoutWorkingCopy"), icon: "checkout", showIcon: true, disabled: session.readOnly, onSelect: () => beginOperation("checkout") },
    ],
    workingCopy: [
      { id: "open-working-copy-folder", label: t("explorer.openWorkingCopy"), icon: "folder-opened", showIcon: true, disabled: !workingCopyReady, onSelect: () => void revealLocalPath(api, ".", showNotice) },
      { id: "refresh-status", label: t("shell.menu.refreshStatus"), icon: "refresh", showIcon: true, disabled: !workingCopyReady || refreshing, onSelect: () => void refreshStatus() },
      { id: "update-working-copy", label: t("shell.menu.updateWorkingCopy"), icon: "cloud-download", showIcon: true, disabled: !workingCopyReady || session.readOnly || defaultUpdatePending || foregroundDialogOpen, onSelect: () => void runDefaultUpdate() },
      { id: "update-with-options", label: t("shell.menu.updateWithOptions"), icon: "cloud-download", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("update"), separatorBefore: true },
      { id: "cleanup-working-copy", label: t("shell.menu.cleanupWorkingCopy"), icon: "cleanup", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("cleanup") },
      { id: "delete-paths", label: t("shell.menu.deletePaths"), icon: "trash", showIcon: true, tone: "danger" as const, disabled: !workingCopyReady || session.readOnly, separatorBefore: true, onSelect: () => beginOperation("delete", changesActionTargets.versioned) },
      { id: "move-path", label: t("shell.menu.movePath"), icon: "move", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("move", changesActionTargets.versioned) },
      { id: "rename-path", label: t("shell.menu.renamePath"), icon: "edit", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("rename", changesActionTargets.versioned) },
      { id: "switch-location", label: t("shell.menu.switchLocation"), icon: "arrow-swap", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("switch") },
      { id: "revert-paths", label: t("shell.menu.revertLocalChanges"), icon: "discard", showIcon: true, tone: "danger" as const, disabled: !workingCopyReady || session.readOnly, separatorBefore: true, onSelect: changesActionTargets.versioned.length ? () => beginOperation("revert", changesActionTargets.versioned) : revertTask.openFromMenu },
      { id: "resolve-conflicts", label: t("shell.menu.resolveConflicts"), icon: "pass-filled", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("resolve", changesActionTargets.conflicted) },
      { id: "open-conflict-editor", label: t("shell.menu.openConflictEditor"), icon: "warning", showIcon: true, disabled: !workingCopyReady, onSelect: () => void navigateToView("conflicts") },
      ...(presentedJob && presentedJob.kind !== "automation-script" ? [{ id: "show-operation-progress", label: t("shell.menu.showOperationProgress"), icon: "pulse", showIcon: true, separatorBefore: true, onSelect: openJobProgress }] : []),
    ],
    repository: [
      { id: "check-repository", label: checkingRepository ? t("shell.menu.cancelRepositoryCheck") : t("shell.menu.checkRepository"), icon: checkingRepository ? CANCEL_ACTION_ICON : "repository-check", showIcon: true, disabled: !workingCopyReady, onSelect: checkingRepository ? cancelRepositoryCheck : () => void checkRepository() },
      { id: "show-incoming-changes", label: t("shell.menu.showIncomingChanges"), icon: "cloud-download", showIcon: true, disabled: !workingCopyReady, onSelect: () => void navigateToView("incoming") },
      { id: "browse-repository", label: t("shell.menu.browseRepository"), icon: "repo", showIcon: true, disabled: !workingCopyReady, onSelect: () => void navigateToView("repository") },
      { id: "branch-or-tag", label: t("shell.menu.branchOrTag"), icon: "branch-tag", showIcon: true, disabled: !workingCopyReady, separatorBefore: true, onSelect: () => openRepositoryTools("branch-tag") },
      { id: "merge-revisions", label: t("shell.menu.mergeRevisions"), icon: "merge-revisions", disabled: !workingCopyReady, onSelect: () => openRepositoryTools("merge") },
      { id: "blame", label: t("shell.menu.blame"), icon: "account", disabled: !workingCopyReady, onSelect: () => openRepositoryTools("blame") },
      { id: "properties", label: t("shell.menu.properties"), icon: "properties", disabled: !workingCopyReady, onSelect: () => openRepositoryTools("properties") },
      { id: "patch", label: t("shell.menu.patch"), icon: "diff", disabled: !workingCopyReady, onSelect: () => openRepositoryTools("patch") },
      { id: "lock-files", label: t("shell.menu.lockFiles"), icon: "lock", showIcon: true, disabled: !workingCopyReady || session.readOnly, separatorBefore: true, onSelect: () => beginOperation("lock", changesActionTargets.lockable) },
      { id: "unlock-files", label: t("shell.menu.unlockFiles"), icon: "unlock", disabled: !workingCopyReady || session.readOnly, onSelect: () => beginOperation("unlock", changesActionTargets.versioned) },
      { id: "relocate-repository-root", label: t("shell.menu.relocateRepositoryRoot"), icon: "link-external", showIcon: true, disabled: !workingCopyReady || session.readOnly, separatorBefore: true, onSelect: () => beginOperation("relocate") },
      { id: "show-revision-log", label: t("shell.menu.showRevisionLog"), icon: "history", showIcon: true, disabled: !workingCopyReady, separatorBefore: true, onSelect: () => void navigateToView("log") },
      { id: "session-credentials", label: credentials.configured ? t("shell.menu.replaceCredentials", { username: credentials.username ?? "" }) : t("shell.menu.setSessionCredentials"), icon: "key", showIcon: true, separatorBefore: true, onSelect: () => requestCredentials() },
      { id: "clear-session-credentials", label: t("shell.menu.clearSessionCredentials"), icon: "trash", disabled: !credentials.configured, onSelect: () => void clearCredentials() },
    ],
    help: [
      { id: "cli-help", label: t("cliHelp.title"), icon: "terminal", showIcon: true, onSelect: () => setCliHelpOpen(true) },
      { id: "recovered-content", label: t("recovery.page.title"), icon: "history", showIcon: true, onSelect: recoveryTask.openOverview },
      { id: "about", label: t("shell.menu.about", { productName: PRODUCT_DISPLAY_NAME }), icon: "info", showIcon: true, separatorBefore: true, indicator: updateCheck.notice, onSelect: () => setAboutOpen(true) },
      { id: "language-zh-CN", label: t("shell.menu.languageChinese"), icon: "globe", disabled: preferences.locale === "zh-CN", separatorBefore: true, onSelect: () => updatePreference("locale", "zh-CN") },
      { id: "language-en-US", label: t("shell.menu.languageEnglish"), icon: "globe", disabled: preferences.locale === "en-US", onSelect: () => updatePreference("locale", "en-US") },
    ],
  }), [
    beginOperation, cancelRepositoryCheck, changesActionTargets,
    checkRepository, checkingRepository,
    clearCredentials, credentials.configured, credentials.username,
    defaultUpdatePending,
    foregroundDialogOpen,
    navigateToView,
    openJobProgress,
    openRepositoryTools,
    presentedJob,
    refreshStatus,
    requestCredentials,
    runDefaultUpdate,
    session.readOnly,
    t, updatePreference, preferences.locale, api, showNotice, updateCheck.notice,
    workingCopyReady,
  ]);
  return (
    <main class="app-shell">
      <header class="app-header">
        <div class="app-menubar">
          <nav aria-label={t("shell.toolbar.applicationMenu")}>
            <ActionMenu label={t("shell.menu.file")} items={menuItems.file} align="start" />
            <ActionMenu label={t("shell.menu.workingCopy")} items={menuItems.workingCopy} align="start" />
            <ActionMenu label={t("shell.menu.repository")} items={menuItems.repository} align="start" />
            <ActionMenu label={t("shell.menu.help")} items={menuItems.help} align="start" indicator={updateCheck.notice} />
          </nav>
          <strong class="app-brand"><img src={sealMarkUrl} alt="" />{PRODUCT_DISPLAY_NAME}</strong>
        </div>
        <div class="app-toolbar">
          <div class="app-toolbar__group">
            <ToolbarAction icon="checkout" label={t("shell.toolbar.checkout")} disabled={session.readOnly} onClick={() => beginOperation("checkout")} />
            <ToolbarAction icon="refresh" label={t("shell.toolbar.refresh")} disabled={!workingCopyReady || refreshing} busy={refreshing} onClick={() => void refreshStatus()} />
            <ToolbarAction icon="cloud-download" label={t("shell.toolbar.update")} disabled={!workingCopyReady || session.readOnly || foregroundDialogOpen} busy={defaultUpdatePending} onClick={() => void runDefaultUpdate()} />
            <ToolbarAction icon="cleanup" label={t("shell.toolbar.cleanup")} disabled={!workingCopyReady || session.readOnly} onClick={() => beginOperation("cleanup")} />
          </div>
          <WorkingCopySwitcher
            api={api}
            session={session}
            locale={preferences.locale}
            backgroundJob={workingCopyBackgroundJob}
            onOpenOperation={openJobProgress}
            onAdoptSession={adoptWorkingCopySession}
            onNotice={showNotice}
            canSwitch={canSwitchWorkingCopy}
          />
          <div class="app-toolbar__right">
            <AutomationLauncher
              profiles={automationProfiles}
              disabled={!workingCopyReady || session.readOnly || foregroundDialogOpen}
              busy={automationBusy || automationProfileMutationBusy || Boolean(automationJobRunning)}
              feedbackJob={automationFeedbackJob}
              onRun={() => void runAutomationScript()}
              onOpenOutput={openJobProgress}
              onAdd={() => void addAutomationScript()}
              onRunProfile={(profileId) => void runAutomationScript(profileId)}
              onSetDefault={(profileId) => void setAutomationDefault(profileId)}
              onEdit={(profileId) => void editAutomationScript(profileId)}
              onRemove={(profileId) => void removeAutomationProfile(profileId)}
            />
            {session.readOnly ? (
              <div class="app-toolbar__mode" role="status" aria-label={t("shell.toolbar.readOnlySession")}>
                <Icon name="lock-small" />
                <span>{t("common.readOnly")}</span>
              </div>
            ) : null}
          </div>
        </div>
      </header>
      <WorkspaceSidebar
        snapshot={snapshot} statusLoading={Boolean(info && !snapshot)} refreshProgress={refreshProgress}
        conflictInventory={conflictInventory}
        conflictScanning={scanningConflicts}
        conflictScanFailed={conflictScanFailed}
        repositorySnapshot={repositorySnapshot}
        repositoryChecking={checkingRepository || repositoryCheckState.state === "checking"}
        repositoryStale={repositoryStale}
        view={view}
        changeFilters={changeFilters}
        changeKindFilters={changeKindFilters}
        onViewChange={(nextView) => { void navigateToView(nextView); }}
        onToggleChangeFilter={toggleChangeFilter}
        onToggleChangeKindFilter={toggleChangeKindFilter}
        onToggleAllChangeFilters={toggleAllChangeFilters}
      />
      <section class="workspace">
        {info ? (
          view === "changes" ? (!snapshot ? <StatusPending status={initialStatus} onRetry={() => void loadInitialStatus()} /> : (
            <ChangesView
              key={`${session.workingCopyId ?? session.sessionId}:${session.info!.repositoryUuid}:${session.info!.scopePath}`}
              api={api}
              snapshot={snapshot}
              repository={{ snapshot: repositorySnapshot, previousComplete: lastCompleteRepositorySnapshot, stale: repositoryStale, checkState: repositoryCheckState }}
              refreshing={refreshing}
              readOnly={session.readOnly}
              changeFilters={changeFilters}
              changeKindFilters={changeKindFilters}
              diffVisible={preferences.workingCopyDiffVisible}
              onDiffVisibleChange={(visible) => updatePreference("workingCopyDiffVisible", visible)}
              onRefresh={refreshChanges}
              onNotice={showNotice}
              onOperation={beginOperation}
              onActionTargetsChange={adoptChangesActionTargets}
              onAcquireWriteIntent={acquireWriteIntent}
              onReleaseWriteIntent={releaseWriteIntent}
              onJobStarted={(job, authenticationRetry, commitDraftRevision, writeIntent) => {
                handleJobStarted(
                  job,
                  authenticationRetry,
                  undefined,
                  commitDraftRevision,
                  writeIntent,
                );
              }}
              onAuthRequired={requestCredentials}
              storageScopeId={session.workingCopyId ?? session.sessionId}
              commitCompletionKey={commitCompletionKey}
            />
          )) : view === "incoming" ? (
            <IncomingChangesView
              onNotice={showNotice}
              api={api}
              snapshot={repositorySnapshot}
              checking={checkingRepository || refreshing}
              checkState={repositoryCheckState}
              stale={repositoryStale}
              readOnly={session.readOnly}
              includeExternals={includeExternals}
              onIncludeExternalsChange={handleIncludeExternalsChange}
              onCheck={() => void checkRepository()}
              onCancelCheck={cancelRepositoryCheck}
              onUpdate={(paths) => beginOperation("update", paths)}
            />
          ) : view === "conflicts" ? (
            <ConflictEditor
              api={api}
              paths={conflictedPaths}
              preferredPath={conflictReviewPath}
              stalePaths={staleConflictedPaths}
              inventoryState={conflictScanFailed || conflictInventory?.state === "partial" ? "partial" : "complete"}
              inventoryScanning={scanningConflicts}
              readOnly={session.readOnly}
              onRefreshInventory={() => { void refreshConflictInventory(false); }}
              onResolvePath={(path, choice) => beginOperation("resolve", [path], choice)}
              onDirtyChange={handleConflictDirtyChange}
              onRequestDiscardConfirmation={requestDiscardConfirmation}
              onNotice={showNotice}
              onAcquireWriteIntent={acquireWriteIntent}
              onReleaseWriteIntent={releaseWriteIntent}
              onJobStarted={handleConflictEditorJobStarted}
              activeJob={activeJob}
              conflictPostflight={conflictPostflight}
              onAuthenticationRequired={requestCredentials}
            />
          ) : view === "repository" ? (
            <RepositoryBrowserView
              api={api}
              repositoryRoot={info!.repositoryRoot}
              onNotice={showNotice}
              onAuthenticationRequired={requestCredentials}
            />
          ) : view === "tools" ? (
            <RepositoryToolsView
              context={{
                repositoryRoot: info!.repositoryRoot,
                workingCopyRoot: info!.workingCopyRoot,
                scopePath: info!.scopePath,
                targetPath: info!.scopePath,
                targetUrl: info!.repositoryUrl,
                revision: info!.revision,
                readOnly: session.readOnly,
              }}
              actions={repositoryToolActions}
              initialTab={repositoryToolsTab}
              busy={operationBusy}
              refreshKey={logRefreshKey}
              onNotice={showNotice}
              onTabChange={handleRepositoryToolsTabChange}
              onDraftDirtyChange={handleRepositoryToolsDirtyChange}
            />
          ) : (
            <LogView
              api={api}
              refreshKey={logRefreshKey}
              currentRevision={info?.revision}
              revisionDiffVisible={preferences.revisionDiffVisible}
              onRevisionDiffVisibleChange={(visible) => updatePreference("revisionDiffVisible", visible)}
              onAuthRequired={requestCredentials}
            />
          )
        ) : <CheckoutLauncher environment={svnEnvironment} refreshingEnvironment={svnEnvironmentState.refreshing} basePath={session.basePath} readOnly={session.readOnly} selecting={selectingExistingWorkingCopy} onRefreshEnvironment={() => void refreshSvnEnvironment()} onOpenExisting={() => void openExistingWorkingCopy()} onCheckout={() => beginOperation("checkout")} />}
      </section>
      {aboutOpen ? <AboutPage environment={svnEnvironment} refreshing={svnEnvironmentState.refreshing} onRefresh={() => void refreshSvnEnvironment()} update={updateCheck.about} onClose={() => setAboutOpen(false)} /> : null}
      {cliHelpOpen ? <CliHelpPage onClose={() => setCliHelpOpen(false)} /> : null}
      {recoveryTask.open ? <RecoveryPage api={api} onRestore={recoveryTask.openRestore} onClose={recoveryTask.closeOverview} /> : null}
      {taskDialogs}
      <PresentedOperationProgress
        visible={Boolean(presentedJob) && Boolean(jobPresentation?.visible) && !foregroundDialogOpen}
        job={presentedJob}
        resultState={resultWindow.state}
        activeInlineJob={activeInlineJob}
        inlinePostflightPending={inlinePostflightPending}
        rows={resultWindow.rows}
        conflicts={resultWindow.conflicts}
        focusConflictPath={focusedConflictPath}
        readOnly={session.readOnly}
        transcriptTruncated={transcriptTruncated}
        transcriptLoadFailed={transcriptLoadFailed}
        droppedEventCount={droppedTranscriptEventCount}
        authenticationRequired={
          activeInlineJob?.errorCode === "SVN_AUTH_REQUIRED"
            ? () => requestCredentials()
            : presentedJob?.errorCode === "SVN_AUTH_REQUIRED" && canRetryWithCredentials(presentedJob)
              ? () => retryJobWithCredentials(presentedJob)
              : undefined
        }
        onHide={dismissJobProgress}
        onInspectResult={() => { closeJobProgress(); void navigateToView(presentedJob?.remoteOutcomeNeedsVerification ? "log" : "changes"); }} onUpdateWorkingCopy={() => { closeJobProgress(); startUpdateAfterRejectedCommit(); }} recommitReady={isUpdateAfterRejectedCommit(presentedJob)} scopeLabel={scopeRootLabel(info, t)} rootRepositoryPath={workingCopyRootRepositoryPath(info)}
        onCancel={cancelPresentedOperation}
        onFocusConflictPath={focusConflictPath}
        onLoadConflict={loadInlineConflict}
        onPreviewResolve={previewInlineResolve}
        onExecuteResolve={executeInlineResolve}
        onReleaseResolvePreview={releaseInlineResolvePreview}
        onOpenConflictEditor={openConflictEditorFromProgress}
        onRevealPath={(path) => void revealLocalPath(api, path, showNotice)}
        onUpdate={updateTrackedJob}
      />
      <WorkbenchOverlays
        credentials={credentialTask.overlay}
        discard={{ request: discardConfirmation, onKeepEditing: cancelDiscard, onDiscard: confirmDiscard }}
        notice={notice}
        onDismissNotice={dismissNotice}
      />
    </main>
  );
}
