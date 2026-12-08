import type { JSX } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { conflictResolutionLabel } from "../lib/conflict-resolution-labels";
import { isObstructedUpdateAdd } from "../lib/conflict-routing";
import { describeApiError } from "../api";
import { findAdjacentDialogTabbableElement } from "../lib/focus-navigation";
import type { OperationOutputRow } from "../lib/operation-output";
import { foldConflictSummaryRows, normalizeOperationPath, reportedConflictCount } from "../lib/operation-output";
import { groupOperationDiagnostics, operationDisplayPath, withOperationFailure, type OperationResultRow } from "../lib/operation-diagnostics";
import { RESULT_ROW_HEIGHT, useResultRowLayout } from "../hooks/useResultRowLayout";
import { CANCEL_ACTION_ICON, operationJobHeaderIcon, operationJobStatusPresentation, presentJobFeedback } from "../lib/operation-feedback";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { localizeOperationPreviewForDocument, visibleOperationWarnings, visibleOperationDetails, operationFollowUp } from "../i18n/operation-presentation";
import { documentTranslator } from "../i18n";
import { operationActionLabel, operationSummaryText } from "../i18n/operation-output-labels";
import type { MessageKey } from "../i18n/types";
import type {
  ConflictDocument,
  ConflictResolutionChoice,
  ConflictTarget,
  OperationJobSnapshot,
  OperationPreview,
} from "../types";
import { Button, Icon, IconButton } from "./primitives";

const TERMINAL_STATES = new Set(["succeeded", "failed", "cancelled"]);
const RESULT_HEADER_HEIGHT = 30;
const RESULT_OVERSCAN = 12;
const SECTION_RESOLUTION_CHOICES: readonly {
  choice: ConflictResolutionChoice;
  icon: string;
}[] = [
  { choice: "mine-conflict", icon: "arrow-left" },
  { choice: "theirs-conflict", icon: "arrow-right" },
  { choice: "working", icon: "edit" },
];

const ENTIRE_FILE_RESOLUTION_CHOICES: readonly {
  choice: ConflictResolutionChoice;
  icon: string;
}[] = [
  { choice: "mine-full", icon: "arrow-left" },
  { choice: "theirs-full", icon: "arrow-right" },
  { choice: "working", icon: "edit" },
];

const DIRECTORY_RESOLUTION_CHOICES: readonly {
  choice: ConflictResolutionChoice;
  icon: string;
}[] = [
  { choice: "merge-directories", icon: "combine" },
];

type QuickResolveMode = "sections" | "entire-file" | "merge-directories";

type QuickResolveEligibility =
  | { state: "idle" | "loading" }
  | { state: "available"; mode: QuickResolveMode; markerHunks: number }
  | { state: "unavailable"; reason: string };

interface ContextMenuState {
  path: string;
  conflict: boolean;
  scrollTop: number;
  left: number;
  top: number;
}

interface InlineResolveState {
  path: string;
  choice: ConflictResolutionChoice;
  /** Conflict marker blocks that stay in the file when the current content is kept. */
  remainingMarkers: number;
  phase: "previewing" | "ready" | "applying" | "submitted" | "error";
  preview?: OperationPreview;
  error?: string;
}

export interface OperationProgressDialogProps {
  /** The root Update / Commit job whose transcript remains visible. */
  job: OperationJobSnapshot;
  /** A Resolve child job, when a quick action is currently being executed. */
  activeInlineJob?: OperationJobSnapshot;
  inlinePostflightPending: boolean;
  rows: readonly OperationOutputRow[];
  conflicts: readonly ConflictTarget[];
  resultState: "running" | "scanning" | "complete" | "partial";
  focusConflictPath?: string;
  readOnly: boolean;
  transcriptTruncated?: boolean;
  transcriptLoadFailed?: boolean;
  droppedEventCount?: number;
  onUpdate: (job: OperationJobSnapshot) => void;
  onHide: () => void;
  onCancel: () => Promise<OperationJobSnapshot>;
  onAuthenticationRequired?: () => void;
  onFocusConflictPath: (path: string) => void;
  onLoadConflict: (path: string) => Promise<ConflictDocument>;
  onPreviewResolve: (path: string, choice: ConflictResolutionChoice) => Promise<OperationPreview>;
  onExecuteResolve: (previewId: string, path: string) => Promise<OperationJobSnapshot>;
  onReleaseResolvePreview: (previewId?: string) => void;
  onOpenConflictEditor: (path?: string) => void;
  onInspectResult?: () => void;
  onRevealPath?: (path: string) => void;
  /** Opens Update for the working copy after a commit was rejected as out of date. */
  onUpdateWorkingCopy?: () => void;
  /** This Update was started from a rejected commit; say when committing again is possible. */
  recommitReady?: boolean;
  /** How the session scope "." reads in result rows. */
  scopeLabel?: string;
  /** Repository path of the working-copy root, for folding repository echoes of one error. */
  rootRepositoryPath?: string;
}

function normalizedPath(path: string | undefined): string | undefined {
  return path === undefined ? undefined : normalizeOperationPath(path);
}

function ResultPath({ value }: { value: string }) {
  const split = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1;
  return <span class="operation-progress__filename" title={value}>
    {split ? <span class="operation-progress__directory">{value.slice(0, split)}</span> : null}
    <span class="operation-progress__basename">{value.slice(split)}</span>
  </span>;
}

function errorMessage(error: unknown, fallback: MessageKey): string {
  const t = documentTranslator();
  return describeApiError(error, t, t(fallback)).message;
}

function quickResolveEligibility(
  resultState: OperationProgressDialogProps["resultState"],
  readOnly: boolean,
  target: ConflictTarget | undefined,
  document: ConflictDocument,
): QuickResolveEligibility {
  const t = documentTranslator();
  if (readOnly) return { state: "unavailable", reason: t("operationProgress.readOnly") };
  if (resultState !== "complete") return { state: "unavailable", reason: t("operationProgress.scanIncomplete") };
  if (!target || target.stale) return { state: "unavailable", reason: t("operationProgress.stateStale") };
  if (isObstructedUpdateAdd(document)) {
    return { state: "available", mode: "merge-directories", markerHunks: 0 };
  }
  if (document.aspects.length !== 1 || document.aspects[0] !== "text") {
    return { state: "unavailable", reason: t("operationProgress.reviewEditor") };
  }
  if (document.classification === "text" && document.editable && document.markerHunks.length > 0) {
    return { state: "available", mode: "sections", markerHunks: document.markerHunks.length };
  }
  return { state: "available", mode: "entire-file", markerHunks: document.markerHunks.length };
}

function resolutionChoiceLabel(choice: ConflictResolutionChoice): string {
  const t = documentTranslator();
  switch (choice) {
    case "mine-conflict":
      return t("operationProgress.useMineConflicts");
    case "mine-full":
      return t("operationProgress.useMineFile");
    case "theirs-conflict":
      return t("operationProgress.useTheirsConflicts");
    case "theirs-full":
      return t("operationProgress.useTheirsFile");
    case "working":
      return t("operationProgress.keepCurrent");
    case "merge-directories":
      return t("operationProgress.mergeDirectories");
    default:
      return conflictResolutionLabel(choice);
  }
}

export function OperationProgressDialog({
  job,
  activeInlineJob,
  inlinePostflightPending,
  rows: sourceRows,
  conflicts,
  resultState,
  focusConflictPath,
  readOnly,
  transcriptTruncated = false,
  transcriptLoadFailed = false,
  droppedEventCount = 0,
  onUpdate,
  onHide,
  onCancel,
  onAuthenticationRequired,
  onFocusConflictPath,
  onLoadConflict,
  onPreviewResolve,
  onExecuteResolve,
  onReleaseResolvePreview,
  onOpenConflictEditor,
  onRevealPath,
  onInspectResult,
  onUpdateWorkingCopy,
  recommitReady,
  scopeLabel,
  rootRepositoryPath,
}: OperationProgressDialogProps) {
  const t = documentTranslator();
  const [cancelError, setCancelError] = useState<string>();
  const [cancelling, setCancelling] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>();
  const [eligibility, setEligibility] = useState<QuickResolveEligibility>({ state: "idle" });
  const [inlineResolve, setInlineResolve] = useState<InlineResolveState>();
  const [visibleRange, setVisibleRange] = useState({ start: 0, end: 48 });
  const [focusedErrorId, setFocusedErrorId] = useState<string>();
  const [rawOutputOpen, setRawOutputOpen] = useState(false);
  const [rawOutputPage, setRawOutputPage] = useState(0);
  const followOutput = useRef(true);
  const previousOutputCount = useRef(-1);
  const initialErrorJob = useRef<string>();
  const transcriptReference = useRef<HTMLDivElement>(null);
  const contextMenuReference = useRef<HTMLDivElement>(null);
  const resolvePreviewReference = useRef<HTMLElement>(null);
  const conflictRowReferences = useRef(new Map<string, HTMLDivElement>());
  const eligibilityRequestReference = useRef(0);
  const previewRequestReference = useRef(0);
  const contextMenuFocusGeneration = useRef(0);
  const restoreGridFocusReference = useRef(false);
  const inlineResolveReference = useRef(inlineResolve);
  inlineResolveReference.current = inlineResolve;
  const displayInlineResolvePreview = inlineResolve?.preview
    ? localizeOperationPreviewForDocument(inlineResolve.preview)
    : undefined;
  const closeContextMenu = useCallback(() => {
    contextMenuFocusGeneration.current += 1;
    setContextMenu(undefined);
  }, []);
  const dialogReference = useDialogKeyboard(() => {
    if (contextMenu) {
      closeContextMenu();
      transcriptReference.current?.focus();
      return;
    }
    if (inlineResolve && inlineResolve.phase !== "applying" && inlineResolve.phase !== "submitted") {
      if (inlineResolve.preview) onReleaseResolvePreview(inlineResolve.preview.previewId);
      previewRequestReference.current += 1;
      restoreGridFocusReference.current = true;
      setInlineResolve(undefined);
      return;
    }
    onHide();
  });

  useEffect(() => () => {
    previewRequestReference.current += 1;
    const preview = inlineResolveReference.current?.preview;
    onReleaseResolvePreview(preview?.previewId);
  }, [onReleaseResolvePreview]);
  const rootTerminal = TERMINAL_STATES.has(job.state);
  const inlineTerminal = !activeInlineJob || TERMINAL_STATES.has(activeInlineJob.state);
  const operationBusy = !rootTerminal
    || !inlineTerminal
    || inlinePostflightPending
    || resultState === "scanning";
  const quickResolveRoot = job.kind === "update" || job.kind === "commit";
  const quickResolutionChoices = eligibility.state === "available" && eligibility.mode === "entire-file"
    ? ENTIRE_FILE_RESOLUTION_CHOICES
    : eligibility.state === "available" && eligibility.mode === "merge-directories"
      ? DIRECTORY_RESOLUTION_CHOICES
      : SECTION_RESOLUTION_CHOICES;
  const cancellableJob = !inlineTerminal ? activeInlineJob : !rootTerminal ? job : undefined;
  const jobPresentation = operationJobStatusPresentation(job.kind, job.state);
  const reportedConflicts = useMemo(() => reportedConflictCount(sourceRows), [sourceRows]);
  const feedback = presentJobFeedback(job, resultState, conflicts.length, reportedConflicts);
  const isAutomationJob = job.kind === "automation-script";
  const rows = useMemo<readonly OperationResultRow[]>(() => isAutomationJob ? sourceRows : foldConflictSummaryRows(groupOperationDiagnostics(withOperationFailure(sourceRows, job.error), job.resourceKey, rootRepositoryPath)), [sourceRows, isAutomationJob, job.resourceKey, job.error, rootRepositoryPath]);
  const rowLayout = useResultRowLayout(rows);
  const errorRowIndexes = useMemo(() => rows.flatMap((row, index) => row.kind === "error" ? [index] : []), [rows]);
  const focusedErrorIndex = errorRowIndexes.findIndex((index) => rows[index]?.id === focusedErrorId);
  const feedbackDetails = [
    job.resultMayBePartial && feedback.key !== "operationProgress.partialWorkingCopy" ? t("operationProgress.partialWorkingCopy") : undefined,
    resultState === "partial" && feedback.key !== "operationProgress.scanStatusIncomplete" ? t("operationProgress.scanStatusIncomplete") : undefined,
    conflicts.length && feedback.key !== "feedback.conflictsRemain" && feedback.key !== "feedback.conflictsPending" ? t("operationProgress.knownConflicts", { count: conflicts.length }) : undefined,
    job.error,
    transcriptTruncated ? t("operationProgress.earlierUnavailable", { detail: droppedEventCount > 0 ? t("operationProgress.droppedLines", { count: droppedEventCount }) : "" }) : undefined,
    transcriptLoadFailed ? t("operationProgress.outputLoadFailed") : undefined,
  ].filter((detail): detail is string => typeof detail === "string" && detail.length > 0);
  const jobStatus = t("job.status", { operation: t(jobPresentation.operationKey), state: t(jobPresentation.stateKey) });
  const jobHeaderIcon = job.state === "failed" ? "warning" : operationJobHeaderIcon(job.kind, job.state);
  const transcriptHeaderHeight = isAutomationJob ? 0 : RESULT_HEADER_HEIGHT;
  const heading = job.remoteOutcomeNeedsVerification
    ? t("operationProgress.remoteOutcomeTitle", { operation: t(jobPresentation.operationKey) })
    : feedback.key === "operationProgress.partialWorkingCopy"
      ? (job.state === "failed" || job.state === "cancelled" ? jobStatus : t("operationProgress.partialResultTitle", { operation: t(jobPresentation.operationKey) }))
      : feedback.key ? t(feedback.key, feedback.params ?? { count: conflicts.length }) : jobStatus;
  const outOfDateCommit = job.kind === "commit" && job.state === "failed" && job.errorCode === "SVN_OUT_OF_DATE";
  const conflictedCommit = job.kind === "commit" && job.state === "failed" && job.errorCode === "SVN_COMMIT_CONFLICTED";
  const outcomeNote = job.remoteOutcomeNeedsVerification ? t(job.state === "cancelled" ? "operationProgress.verifyCancelledOutcome" : "operationProgress.verifyBeforeRetry")
    : outOfDateCommit ? t("operationProgress.outOfDateNote")
    : conflictedCommit ? t("operationProgress.commitConflictedNote")
    : recommitReady && job.kind === "update" && job.state === "succeeded" && resultState === "complete" && conflicts.length === 0 && !job.resultMayBePartial ? t("operationProgress.readyToRecommit")
    : feedback.key === "operationProgress.partialWorkingCopy" ? t("operationProgress.partialResultNote") : undefined;
  const rawPageSize = 200;
  const rawPageCount = Math.max(1, Math.ceil(sourceRows.length / rawPageSize));
  const currentRawPage = Math.min(rawOutputPage, rawPageCount - 1);

  const conflictByPath = useMemo(() => {
    const result = new Map<string, ConflictTarget>();
    for (const conflict of conflicts) result.set(normalizeOperationPath(conflict.path), conflict);
    return result;
  }, [conflicts]);
  const { conflictPaths, conflictRowIndexByPath } = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const rowIndexes = new Map<string, number>();
    rows.forEach((row, rowIndex) => {
      if (!row.postflightConflict) return;
      const key = normalizeOperationPath(row.path);
      const target = conflictByPath.get(key);
      if (!target || seen.has(key)) return;
      seen.add(key);
      ordered.push(target.path);
      rowIndexes.set(key, rowIndex);
    });
    for (const [key, target] of conflictByPath) {
      if (!seen.has(key)) ordered.push(target.path);
    }
    return { conflictPaths: ordered, conflictRowIndexByPath: rowIndexes };
  }, [conflictByPath, rows]);
  const focusedPathKey = normalizedPath(focusConflictPath);
  const pathRowCount = useMemo(
    () => new Set(rows.filter((row) => row.kind === "path").map((row) => normalizeOperationPath(row.path))).size,
    [rows],
  );
  const focusedRowIndex = focusedErrorIndex >= 0 ? errorRowIndexes[focusedErrorIndex]
    : focusedPathKey === undefined ? undefined : conflictRowIndexByPath.get(focusedPathKey);
  const activeDescendantId = focusedRowIndex === undefined
    || focusedRowIndex < visibleRange.start
    || focusedRowIndex >= visibleRange.end
    ? undefined
    : `operation-result-row-${focusedRowIndex}`;
  const visibleRows = rows.slice(visibleRange.start, visibleRange.end);

  const updateVisibleRange = (element: HTMLDivElement) => {
    const contentScrollTop = Math.max(0, element.scrollTop - transcriptHeaderHeight);
    const start = Math.max(0, rowLayout.indexAt(contentScrollTop) - RESULT_OVERSCAN);
    const end = Math.min(rows.length, rowLayout.indexAt(contentScrollTop + element.clientHeight) + RESULT_OVERSCAN + 1);
    setVisibleRange((current) => current.start === start && current.end === end ? current : { start, end });
  };

  const revealRow = (rowIndex: number, focus = false) => {
    const transcript = transcriptReference.current;
    if (rowIndex < 0 || !transcript) return;
    followOutput.current = false;
    const rowTop = transcriptHeaderHeight + rowLayout.offsets[rowIndex]!;
    const rowBottom = transcriptHeaderHeight + rowLayout.offsets[rowIndex + 1]!;
    if (rowTop < transcript.scrollTop + RESULT_HEADER_HEIGHT || rowBottom > transcript.scrollTop + transcript.clientHeight) {
      transcript.scrollTop = Math.max(0, rowTop - RESULT_HEADER_HEIGHT);
    }
    updateVisibleRange(transcript);
    if (focus) {
      requestAnimationFrame(() => {
        transcriptReference.current?.focus();
      });
    }
  };

  const revealConflict = (path: string, focus = false) => {
    setFocusedErrorId(undefined);
    revealRow(conflictRowIndexByPath.get(normalizeOperationPath(path)) ?? -1, focus);
  };

  const jumpToNextError = () => {
    const rowIndex = errorRowIndexes[(focusedErrorIndex + 1) % errorRowIndexes.length];
    if (rowIndex === undefined) return;
    setFocusedErrorId(rows[rowIndex]!.id);
    revealRow(rowIndex);
  };

  useLayoutEffect(() => {
    const transcript = transcriptReference.current;
    if (!transcript) return;
    if (previousOutputCount.current !== sourceRows.length) followOutput.current = true;
    previousOutputCount.current = sourceRows.length;
    if (followOutput.current) transcript.scrollTop = transcript.scrollHeight;
    updateVisibleRange(transcript);
  }, [sourceRows.length, rowLayout.totalHeight]);

  useLayoutEffect(() => {
    if (focusedErrorIndex >= 0 && !followOutput.current) revealRow(errorRowIndexes[focusedErrorIndex]!);
  }, [focusedErrorId, rowLayout.totalHeight]);

  useEffect(() => {
    setFocusedErrorId(undefined);
    setRawOutputPage(0);
    setRawOutputOpen(false);
  }, [job.id]);

  useEffect(() => {
    const first = errorRowIndexes[0];
    if (isAutomationJob || !rootTerminal || first === undefined || initialErrorJob.current === job.id) return;
    initialErrorJob.current = job.id;
    setFocusedErrorId(rows[first]!.id);
    revealRow(first);
  }, [job.id, rootTerminal, errorRowIndexes, isAutomationJob]);

  useEffect(() => {
    if (!focusedPathKey) return;
    const path = conflictByPath.get(focusedPathKey)?.path;
    if (path) revealConflict(path);
  }, [focusedPathKey, rows.length]);

  useEffect(() => {
    const transcript = transcriptReference.current;
    if (!transcript) return;
    if (typeof ResizeObserver === "undefined") {
      updateVisibleRange(transcript);
      return;
    }
    const observer = new ResizeObserver(() => updateVisibleRange(transcript));
    observer.observe(transcript);
    updateVisibleRange(transcript);
    return () => observer.disconnect();
  }, [rowLayout]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = (event: PointerEvent) => {
      if (!contextMenuReference.current?.contains(event.target as Node)) closeContextMenu();
    };
    const closeForViewportChange = () => closeContextMenu();
    document.addEventListener("pointerdown", close);
    window.addEventListener("resize", closeForViewportChange);
    return () => {
      document.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", closeForViewportChange);
    };
  }, [closeContextMenu, contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const generation = contextMenuFocusGeneration.current;
    requestAnimationFrame(() => {
      if (generation !== contextMenuFocusGeneration.current) return;
      const focusTarget = contextMenu.conflict ? contextMenuReference.current
        : contextMenuReference.current?.querySelector<HTMLButtonElement>('[role="menuitem"]');
      focusTarget?.focus({ preventScroll: true });
      const menu = contextMenuReference.current;
      if (!menu) return;
      const bounds = menu.getBoundingClientRect();
      const nextLeft = Math.max(8, Math.min(contextMenu.left, window.innerWidth - bounds.width - 8));
      const nextTop = Math.max(8, Math.min(contextMenu.top, window.innerHeight - bounds.height - 8));
      if (nextLeft !== contextMenu.left || nextTop !== contextMenu.top) {
        setContextMenu((current) => current ? { ...current, left: nextLeft, top: nextTop } : current);
      }
    });
  }, [contextMenu?.left, contextMenu?.path, contextMenu?.top]);

  useEffect(() => {
    if (!contextMenu || eligibility.state === "loading" || eligibility.state === "idle") return;
    const generation = contextMenuFocusGeneration.current;
    requestAnimationFrame(() => {
      if (generation !== contextMenuFocusGeneration.current) return;
      contextMenuReference.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
        ?.focus();
    });
  }, [contextMenu?.path, eligibility.state]);

  useEffect(() => {
    if (!inlineResolve) return;
    requestAnimationFrame(() => resolvePreviewReference.current?.focus());
  }, [inlineResolve?.phase, inlineResolve?.path]);

  useEffect(() => {
    if (inlineResolve || !restoreGridFocusReference.current) return;
    restoreGridFocusReference.current = false;
    requestAnimationFrame(() => {
      const nextPath = focusConflictPath
        && conflictByPath.has(normalizeOperationPath(focusConflictPath))
        ? focusConflictPath
        : conflictPaths[0];
      if (nextPath) revealConflict(nextPath, true);
      else dialogReference.current
        ?.querySelector<HTMLButtonElement>("[data-dialog-initial-focus]")
        ?.focus();
    });
  }, [conflictByPath, conflictPaths, focusConflictPath, inlineResolve]);

  useEffect(() => {
    if (!inlineResolve || inlineResolve.phase !== "submitted") return;
    if (activeInlineJob?.state === "failed" || activeInlineJob?.state === "cancelled") {
      setInlineResolve((current) => current ? {
        ...current,
        phase: "error",
        error: activeInlineJob.error ?? t("operationProgress.resolveFailed"),
      } : current);
    } else if (!inlinePostflightPending
      && (!activeInlineJob || activeInlineJob.state === "succeeded")) {
      restoreGridFocusReference.current = true;
      setInlineResolve(undefined);
    }
  }, [
    activeInlineJob?.id,
    activeInlineJob?.state,
    activeInlineJob?.error,
    inlinePostflightPending,
    inlineResolve?.phase,
  ]);

  useEffect(() => {
    if (!inlineResolve) return;
    if (!inlinePostflightPending
      && !conflictByPath.has(normalizeOperationPath(inlineResolve.path))) {
      restoreGridFocusReference.current = true;
      setInlineResolve(undefined);
    }
  }, [conflictByPath, inlinePostflightPending, inlineResolve?.path]);

  const inspectConflict = async (path: string) => {
    const requestId = eligibilityRequestReference.current + 1;
    eligibilityRequestReference.current = requestId;
    const target = conflictByPath.get(normalizeOperationPath(path));
    if (!quickResolveRoot || readOnly || resultState !== "complete" || !target || target.stale) {
      const reason = !quickResolveRoot
        ? t("operationProgress.quickOnlyUpdateCommit")
        : readOnly
        ? t("operationProgress.readOnly")
        : resultState !== "complete"
          ? t("operationProgress.scanIncomplete")
          : t("operationProgress.stateStale");
      setEligibility({ state: "unavailable", reason });
      return;
    }
    setEligibility({ state: "loading" });
    try {
      const document = await onLoadConflict(path);
      if (eligibilityRequestReference.current !== requestId) return;
      setEligibility(quickResolveEligibility(resultState, readOnly, target, document));
    } catch (error) {
      if (eligibilityRequestReference.current !== requestId) return;
      setEligibility({ state: "unavailable", reason: errorMessage(error, "operationProgress.inspectFailed") });
    }
  };

  const openContextMenu = (path: string, left: number, top: number, conflict = true) => {
    const menuWidth = 340;
    setEligibility({ state: "loading" });
    setContextMenu({
      path,
      conflict,
      scrollTop: transcriptReference.current?.scrollTop ?? 0,
      left: Math.max(8, Math.min(left, window.innerWidth - menuWidth - 8)),
      top: Math.max(8, top),
    });
    if (conflict) {
      onFocusConflictPath(path);
      void inspectConflict(path);
    }
  };

  const requestPreview = async (path: string, choice: ConflictResolutionChoice) => {
    const previousPreview = inlineResolveReference.current?.preview;
    if (previousPreview) onReleaseResolvePreview(previousPreview.previewId);
    const requestId = previewRequestReference.current + 1;
    previewRequestReference.current = requestId;
    closeContextMenu();
    const remainingMarkers = choice === "working" && eligibility.state === "available" ? eligibility.markerHunks : 0;
    setInlineResolve({ path, choice, remainingMarkers, phase: "previewing" });
    try {
      const preview = await onPreviewResolve(path, choice);
      if (previewRequestReference.current !== requestId) {
        onReleaseResolvePreview(preview.previewId);
        return;
      }
      setInlineResolve({ path, choice, remainingMarkers, phase: "ready", preview });
    } catch (error) {
      if (previewRequestReference.current !== requestId) return;
      setInlineResolve({
        path,
        choice,
        remainingMarkers,
        phase: "error",
        error: errorMessage(error, "operationProgress.previewFailed"),
      });
    }
  };

  const dismissInlineResolve = () => {
    const preview = inlineResolveReference.current?.preview;
    onReleaseResolvePreview(preview?.previewId);
    previewRequestReference.current += 1;
    restoreGridFocusReference.current = true;
    setInlineResolve(undefined);
  };

  const applyPreview = async () => {
    if (!inlineResolve?.preview || inlineResolve.phase !== "ready") return;
    const { path, preview } = inlineResolve;
    setInlineResolve((current) => current ? { ...current, phase: "applying", error: undefined } : current);
    try {
      const childJob = await onExecuteResolve(preview.previewId, path);
      onUpdate(childJob);
      setInlineResolve((current) => current ? { ...current, phase: "submitted" } : current);
    } catch (error) {
      setInlineResolve((current) => current ? {
        ...current,
        phase: "error",
        error: errorMessage(error, "operationProgress.startFailed"),
      } : current);
    }
  };

  const cancel = async () => {
    if (!cancellableJob?.cancellable || cancelling) return;
    setCancelling(true);
    try {
      onUpdate(await onCancel());
      setCancelError(undefined);
    } catch (error) {
      setCancelError(errorMessage(error, "operationProgress.cancelFailed"));
    } finally {
      setCancelling(false);
    }
  };

  const jumpToNextConflict = () => {
    if (!conflictPaths.length) return;
    const currentIndex = focusedPathKey
      ? conflictPaths.findIndex((path) => normalizeOperationPath(path) === focusedPathKey)
      : -1;
    const nextPath = conflictPaths[(currentIndex + 1) % conflictPaths.length]!;
    onFocusConflictPath(nextPath);
    revealConflict(nextPath, true);
  };

  const handleContextMenuKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      const transcript = transcriptReference.current;
      const dialog = dialogReference.current;
      const menu = contextMenuReference.current;
      const nextFocus = transcript && dialog && menu
        ? findAdjacentDialogTabbableElement(
            transcript,
            dialog,
            menu,
            event.shiftKey,
          )
        : undefined;
      closeContextMenu();
      (nextFocus ?? transcript ?? dialog)?.focus();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      const path = contextMenu?.path;
      closeContextMenu();
      if (path && contextMenu?.conflict) {
        onFocusConflictPath(path);
        revealConflict(path, true);
      } else {
        transcriptReference.current?.focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const menuItems = [...(contextMenuReference.current
      ?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (!menuItems.length) return;
    event.preventDefault();
    const currentIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
    const nextIndex = event.key === "Home"
      ? 0
      : event.key === "End"
        ? menuItems.length - 1
        : event.key === "ArrowDown"
          ? (currentIndex + 1 + menuItems.length) % menuItems.length
      : (currentIndex - 1 + menuItems.length) % menuItems.length;
    menuItems[nextIndex]?.focus();
  };

  const openConflictMenuFromGrid = (path: string) => {
    onFocusConflictPath(path);
    revealConflict(path, true);
    requestAnimationFrame(() => {
      const row = conflictRowReferences.current.get(normalizeOperationPath(path));
      if (!row) return;
      const bounds = row.getBoundingClientRect();
      openContextMenu(path, bounds.left + 48, bounds.top + 22);
    });
  };

  const handleGridKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (!contextMenu && errorRowIndexes.length && (focusedErrorId || !conflictPaths.length)
      && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? errorRowIndexes.length - 1
        : event.key === "ArrowDown" ? (focusedErrorIndex + 1) % errorRowIndexes.length
          : (focusedErrorIndex - 1 + errorRowIndexes.length) % errorRowIndexes.length;
      const rowIndex = errorRowIndexes[next]!;
      setFocusedErrorId(rows[rowIndex]!.id);
      revealRow(rowIndex, true);
      return;
    }
    if (!conflictPaths.length || contextMenu) return;
    const currentIndex = focusedPathKey
      ? conflictPaths.findIndex((path) => normalizeOperationPath(path) === focusedPathKey)
      : -1;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const nextIndex = event.key === "Home"
        ? 0
        : event.key === "End"
          ? conflictPaths.length - 1
          : event.key === "ArrowDown"
            ? Math.min(conflictPaths.length - 1, Math.max(0, currentIndex + 1))
            : Math.max(0, currentIndex < 0 ? 0 : currentIndex - 1);
      const nextPath = conflictPaths[nextIndex]!;
      onFocusConflictPath(nextPath);
      revealConflict(nextPath, true);
      return;
    }
    if (
      event.key === "ContextMenu"
      || (event.key === "F10" && event.shiftKey)
      || event.key === "Enter"
    ) {
      event.preventDefault();
      openConflictMenuFromGrid(conflictPaths[Math.max(0, currentIndex)]!);
    }
  };

  return (
    <div class="modal-backdrop" role="presentation">
      <section
        ref={dialogReference}
        class={`modal operation-progress operation-progress--${job.state}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="operation-progress-title"
        tabIndex={-1}
      >
        <header class="modal__header operation-progress__header">
          <span class={`modal__icon operation-progress__header-icon operation-progress__header-icon--${feedback.icon === "warning" ? "warning" : feedback.icon === "clock" ? "running" : job.state}`}>
            <Icon name={feedback.icon ?? jobHeaderIcon} />
          </span>
          <div>
            <h2 id="operation-progress-title" aria-live="polite">{heading}</h2>
            <p>{isAutomationJob ? t("operationProgress.liveTerminal") : t("operationProgress.pathRecords", { count: pathRowCount })}{!isAutomationJob && errorRowIndexes.length ? ` · ${t("operationProgress.errorCount", { count: errorRowIndexes.length })}` : ""}</p>
            {outcomeNote ? <p class="operation-progress__outcome-note">{outcomeNote}</p> : null}
          </div>
        </header>

        <div class="operation-progress__body">
          {isAutomationJob ? (
            <div
              ref={transcriptReference}
              class="operation-progress__terminal"
              role="log"
              tabIndex={0}
              aria-label={t("job.terminalOutput", { operation: t(jobPresentation.operationKey) })}
              onScroll={(event) => {
                const element = event.currentTarget;
                updateVisibleRange(element);
              }}
            >
              <div class="operation-progress__terminal-lines" style={{ height: `${rows.length * RESULT_ROW_HEIGHT}px` }}>
                {visibleRows.map((row, visibleIndex) => {
                  const rowIndex = visibleRange.start + visibleIndex;
                  return (
                    <div
                      key={row.id}
                      class={`operation-progress__terminal-line operation-progress__terminal-line--${row.stream}`}
                      style={{ transform: `translateY(${rowIndex * RESULT_ROW_HEIGHT}px)` }}
                      title={row.raw}
                    >
                      {row.raw}
                    </div>
                  );
                })}
              </div>
              {!rows.length ? (
                <div class="operation-progress__empty" role="status">
                  {rootTerminal ? t("operationProgress.scriptNoOutput") : t("operationProgress.scriptWaiting")}
                </div>
              ) : null}
            </div>
          ) : (
            <div
              ref={transcriptReference}
              class="operation-progress__transcript"
              data-testid="operation-result-grid"
              role="grid"
              tabIndex={0}
              aria-label={t("job.output", { operation: t(jobPresentation.operationKey) })}
              aria-rowcount={rows.length + 1}
              aria-colcount={3}
              aria-activedescendant={activeDescendantId}
              onFocus={() => {
                if (!focusedErrorId && !focusedPathKey && conflictPaths[0]) {
                  onFocusConflictPath(conflictPaths[0]);
                  revealConflict(conflictPaths[0]);
                }
              }}
              onKeyDown={handleGridKeyDown}
              onScroll={(event) => {
                const element = event.currentTarget;
                followOutput.current = element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
                if (contextMenu && element.scrollTop !== contextMenu.scrollTop) closeContextMenu();
                updateVisibleRange(element);
              }}
            >
            <div class="operation-progress__table">
              <div class="operation-progress__table-header" role="row" aria-rowindex={1}>
                <div role="columnheader">{t("operationProgress.action")}</div>
                <div role="columnheader">{t("operationProgress.pathOrInfo")}</div>
                <div role="columnheader"><span class="sr-only">{t("operationProgress.rowActions")}</span></div>
              </div>
              <div
                class="operation-progress__table-body"
                role="rowgroup"
                style={{ height: `${rowLayout.totalHeight}px` }}
              >
                {visibleRows.map((row, visibleIndex) => {
                  const rowIndex = visibleRange.start + visibleIndex;
                  const pathKey = normalizeOperationPath(row.path);
                  const target = row.postflightConflict ? conflictByPath.get(pathKey) : undefined;
                  const revealable = Boolean(onRevealPath && row.path && row.kind === "path" && (job.kind === "update" || job.kind === "commit"));
                  const selected = row.diagnostic ? row.id === focusedErrorId : Boolean(target && !focusedErrorId && focusedPathKey === pathKey);
                  const actionCode = row.tone === "resolved" ? "resolved" : row.actionCode?.toLowerCase() ?? row.tone;
                  // A reported conflict resolved since: its label is struck through, and says so to a screen reader.
                  const resolvedConflict = row.tone === "resolved";
                  return (
                    <div
                      key={row.id}
                      id={`operation-result-row-${rowIndex}`}
                      role="row"
                      aria-rowindex={rowIndex + 2}
                      ref={(element) => {
                        if (row.diagnostic) rowLayout.register(row.id, element);
                        if (!target) return;
                        if (element) conflictRowReferences.current.set(pathKey, element);
                        else conflictRowReferences.current.delete(pathKey);
                      }}
                      data-result-row-id={row.id}
                      data-result-row-text={row.raw}
                      class={`operation-progress__row operation-progress__row--${row.tone} ${row.diagnostic ? "operation-progress__row--diagnostic" : ""} ${target ? "operation-progress__row--actionable" : ""} ${selected ? "operation-progress__row--selected" : ""}`}
                      style={{ transform: `translateY(${rowLayout.offsets[rowIndex]}px)` }}
                      aria-selected={target || row.diagnostic ? selected : undefined}
                      tabIndex={revealable && !target ? 0 : undefined}
                      onKeyDown={(event) => {
                        if (!revealable || (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))) return;
                        event.preventDefault(); event.stopPropagation();
                        const box = event.currentTarget.getBoundingClientRect();
                        openContextMenu(target?.path ?? row.path, box.left, box.bottom, Boolean(target));
                      }}
                      onClick={() => {
                        if (row.diagnostic) { setFocusedErrorId(row.id); return; }
                        if (!target) return;
                        setFocusedErrorId(undefined);
                        onFocusConflictPath(target.path);
                        transcriptReference.current?.focus();
                      }}
                      onContextMenu={(event) => {
                        if (!target && !revealable) return;
                        event.preventDefault();
                        openContextMenu(target?.path ?? row.path, event.clientX, event.clientY, Boolean(target));
                      }}
                    >
                      <div role="gridcell" class={`operation-progress__action operation-progress__action--${actionCode}`} title={resolvedConflict ? t("operationOutput.resolved") : undefined}>
                        {row.diagnostic ? t("operationProgress.errorLabel") : operationActionLabel(row.action, t)}
                        {resolvedConflict ? <span class="sr-only">{t("operationOutput.resolved")}</span> : null}
                      </div>
                      <div role="gridcell" class="operation-progress__path" title={row.path}>
                        {row.diagnostic ? <>
                          {row.path ? <ResultPath value={row.path} /> : <span class="operation-progress__error-scope">{t(jobPresentation.operationKey)}</span>}
                          <span class="operation-progress__error-reason">{row.diagnostic.reasonKey ? t(row.diagnostic.reasonKey) : row.diagnostic.reason}</span>
                        </> : row.kind === "path" || row.kind === "section" ? (row.path === "." ? <span class="operation-progress__filename">{scopeLabel ?? t("confirmation.workingCopyRoot")}</span> : <ResultPath value={operationDisplayPath(row.path, job.resourceKey)} />) : operationSummaryText(row, t)}
                        {row.binary ? <span class="operation-progress__binary">{t("operationProgress.binary")}</span> : null}
                      </div>
                      <div role="gridcell" class="operation-progress__row-actions">
                        {target ? (
                          <IconButton
                            icon="ellipsis"
                            label={t("operationProgress.conflictActions", { path: target.path })}
                            tabIndex={-1}
                            onClick={(event) => {
                              event.stopPropagation();
                              const bounds = event.currentTarget.getBoundingClientRect();
                              openContextMenu(target.path, bounds.right - 340, bounds.bottom + 2);
                            }}
                          />
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            {!rows.length ? (
              <div class="operation-progress__empty" role="status">
                {rootTerminal ? t("operationProgress.noOutput") : t("operationProgress.waitingOutput")}
              </div>
            ) : null}
            </div>
          )}

          {transcriptTruncated || transcriptLoadFailed ? <p class="operation-progress__output-notice" role="status"><Icon name="warning" />{t("operationProgress.outputIncomplete")}</p> : null}
          {cancelError ? <p class="operation-progress__error" role="alert"><Icon name="warning" />{cancelError}</p> : null}

          {inlineResolve ? (
            <section
              ref={resolvePreviewReference}
              tabIndex={-1}
              class={`operation-progress__resolve-preview operation-progress__resolve-preview--${inlineResolve.phase}`}
              aria-label={t("operationProgress.previewTitle")}
            >
              <header>
                <Icon name={inlineResolve.phase === "error" ? "error" : "eye"} />
                <div>
                  <strong>{resolutionChoiceLabel(inlineResolve.choice)}</strong>
                  <span title={inlineResolve.path}>{inlineResolve.path}</span>
                </div>
                {inlineResolve.phase !== "applying" && inlineResolve.phase !== "submitted" ? (
                  <IconButton icon="close" label={t("operationProgress.closePreview")} onClick={dismissInlineResolve} />
                ) : null}
              </header>
              {inlineResolve.phase === "previewing" ? (
                <p class="operation-progress__resolve-state"><Icon name="clock" />{t("operationProgress.preparing")}</p>
              ) : null}
              {displayInlineResolvePreview ? (
                <div class="operation-progress__resolve-content">
                  {visibleOperationDetails(displayInlineResolvePreview).some((detail) => detail.id !== "accept") ? (
                    <dl>
                      {visibleOperationDetails(displayInlineResolvePreview).filter((detail) => detail.id !== "accept").map((detail) => (
                        <div key={`${detail.label}-${detail.value}`} class={`operation-progress__resolve-detail operation-progress__resolve-detail--${detail.tone ?? "default"}`}>
                          <dt>{detail.label}</dt>
                          <dd title={detail.value}>{detail.value}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                  {visibleOperationWarnings(displayInlineResolvePreview).filter((warning) => warning !== operationFollowUp(displayInlineResolvePreview)).map((warning) => (
                    <p key={warning} class="operation-progress__resolve-warning"><Icon name="warning" />{warning}</p>
                  ))}
                  {operationFollowUp(displayInlineResolvePreview) ? <p>{operationFollowUp(displayInlineResolvePreview)}</p> : null}
                </div>
              ) : null}
              {inlineResolve.remainingMarkers > 0 && inlineResolve.phase !== "submitted" ? (
                <p class="operation-progress__resolve-warning" role="alert" data-testid="quick-resolve-markers-warning">
                  <Icon name="warning" />
                  {t("operationProgress.markersRemain", { count: inlineResolve.remainingMarkers })}
                </p>
              ) : null}
              {inlineResolve.phase === "applying" ? (
                <p class="operation-progress__resolve-state"><Icon name="shield" />{t("operationProgress.submitting")}</p>
              ) : null}
              {inlineResolve.phase === "submitted" ? (
                <p class="operation-progress__resolve-state">
                  <Icon name="clock" />
                  {activeInlineJob && !TERMINAL_STATES.has(activeInlineJob.state)
                    ? t("operationProgress.resolving")
                    : inlinePostflightPending
                      ? t("operationProgress.verifying")
                      : t("operationProgress.resolutionProgress")}
                </p>
              ) : null}
              {inlineResolve.error ? (
                <p class="operation-progress__error" role="alert"><Icon name="error" />{inlineResolve.error}</p>
              ) : null}
              {inlineResolve.phase === "ready" ? (
                <footer>
                  <Button onClick={dismissInlineResolve}>{t("operationProgress.cancel")}</Button>
                  {inlineResolve.remainingMarkers > 0 ? (
                    <Button icon="go-to-file" data-testid="quick-resolve-open-editor" onClick={() => { const { path } = inlineResolve; dismissInlineResolve(); onOpenConflictEditor(path); }}>{t("operationProgress.openInConflictEditor")}</Button>
                  ) : null}
                  {inlineResolve.remainingMarkers > 0 ? (
                    <Button tone="danger" icon="warning" onClick={() => void applyPreview()}>{t("operationProgress.applyWithMarkers")}</Button>
                  ) : (
                    <Button tone="primary" icon="check" onClick={() => void applyPreview()}>{t("operationProgress.apply")}</Button>
                  )}
                </footer>
              ) : null}
            </section>
          ) : null}

          {job.result?.outcome ? <details class="task-details"><summary>{t("feedback.verifiedTargets", { count: job.result.outcome.completedTargets.length, unresolved: job.result.outcome.unresolvedTargets.length })}</summary><ul>{job.result.outcome.completedTargets.map((path) => <li key={path}>{t("feedback.targetVerified", { path })}</li>)}{job.result.outcome.unresolvedTargets.map((path) => <li key={path}>{t("feedback.targetUnverified", { path })}</li>)}</ul></details> : null}
          <details class="operation-progress__technical" onToggle={(event) => setRawOutputOpen(event.currentTarget.open)}>
            <summary data-testid="operation-details">
              <span class="operation-progress__disclosure"><Icon name="chevron-right" /></span>
              <Icon name="terminal" />
              <span>{t("operationProgress.rawOutput")}</span>
            </summary>
            <div class="operation-progress__technical-body">
              {feedbackDetails.length ? <ul class="operation-progress__diagnostic-notes">{feedbackDetails.map((detail, index) => <li key={index}>{detail}</li>)}</ul> : null}
              {rawOutputOpen ? <>
                <pre class="operation-progress__raw-output" tabIndex={0}>{sourceRows.slice(currentRawPage * rawPageSize, (currentRawPage + 1) * rawPageSize).map((row) => row.raw).join("\n")}</pre>
                {rawPageCount > 1 ? <div class="operation-progress__raw-pagination">
                  <Button compact disabled={currentRawPage === 0} onClick={() => setRawOutputPage(currentRawPage - 1)}>{t("operationProgress.previousOutputPage")}</Button>
                  <span>{t("operationProgress.outputPage", { current: currentRawPage + 1, total: rawPageCount })}</span>
                  <Button compact disabled={currentRawPage === rawPageCount - 1} onClick={() => setRawOutputPage(currentRawPage + 1)}>{t("operationProgress.nextOutputPage")}</Button>
                </div> : null}
              </> : null}
              <dl class="operation-progress__metadata">
                <div><dt>{t("operationProgress.phase")}</dt><dd>{job.progress.phase}</dd></div>
                <div><dt>{t("operationProgress.outputLines")}</dt><dd>{job.progress.processedItems}</dd></div>
                {job.progress.currentPath ? <div><dt>{t("operationProgress.currentOutput")}</dt><dd title={job.progress.currentPath}>{job.progress.currentPath}</dd></div> : null}
              </dl>
            </div>
          </details>

        </div>

        <div class="operation-progress__footer">
          {!isAutomationJob && (conflicts.length > 0 || resultState === "scanning" || resultState === "partial") ? (
            <div
              class={`operation-progress__result-summary operation-progress__result-summary--${resultState}`}
            >
              <span>
                {resultState === "complete" ? (
                  <>
                    {t("operationProgress.conflicts", { count: conflicts.length })}
                  </>
                ) : resultState === "scanning" ? (
                  <>
                    <Icon name="clock" />
                    <span class="sr-only">{t("operationProgress.checkingConflicts")}</span>
                  </>
                ) : resultState === "partial" ? (
                  <>
                    <Icon name="warning" />
                    {conflicts.length
                      ? t("operationProgress.knownConflicts", { count: conflicts.length })
                      : <span class="sr-only">{t("operationProgress.scanStatusIncomplete")}</span>}
                  </>
                ) : null}
              </span>
              {resultState === "complete" && conflicts.length ? (
                <Button
                  data-dialog-initial-focus={!operationBusy ? true : undefined}
                  icon="arrow-down"
                  onClick={jumpToNextConflict}
                >
                  {t("operationProgress.jumpNext")}
                </Button>
              ) : null}
            </div>
          ) : null}
          <footer class="modal__footer">
            <div class="operation-progress__footer-navigation">
              {!isAutomationJob && errorRowIndexes.length > 0 ? <>
                <button type="button" class="operation-progress__next-error" onClick={jumpToNextError}><Icon name="arrow-down" />{t("operationProgress.nextError")}</button>
                <span class="operation-progress__error-position" role="status" aria-live="polite">{t("operationProgress.errorPosition", { current: focusedErrorIndex + 1, total: errorRowIndexes.length })}</span>
              </> : null}
              {feedback.inspect && onInspectResult ? <button type="button" class="operation-progress__inspect" onClick={onInspectResult}><Icon name="search" />{t("feedback.inspectResult")}</button> : null}
            </div>
            {operationBusy ? (
              <>
                <Button data-dialog-initial-focus onClick={onHide}>{t("operationProgress.hide")}</Button>
                {cancellableJob ? (
                  <Button
                    tone="danger"
                    disabled={!cancellableJob.cancellable || cancelling || cancellableJob.state === "cancelling"}
                    onClick={() => void cancel()}
                    icon={CANCEL_ACTION_ICON}
                  >
                    {cancelling || cancellableJob.state === "cancelling" ? t("operationProgress.cancelling") : t("operationProgress.cancelOperation")}
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                {(activeInlineJob?.errorCode ?? job.errorCode) === "SVN_AUTH_REQUIRED" && onAuthenticationRequired ? (
                  <Button icon="key" onClick={onAuthenticationRequired}>{t("operationProgress.credentials")}</Button>
                ) : null}
                {outOfDateCommit && onUpdateWorkingCopy && !readOnly ? (
                  <Button tone="primary" icon="cloud-download" data-testid="operation-update-after-out-of-date" onClick={onUpdateWorkingCopy}>
                    {t("operationProgress.updateWorkingCopy")}
                  </Button>
                ) : null}
                {conflictedCommit ? (
                  <Button tone="primary" icon="warning" data-testid="operation-open-conflicts-after-commit" onClick={() => onOpenConflictEditor(conflicts[0]?.path)}>
                    {t("operationProgress.openConflictEditor")}
                  </Button>
                ) : null}
                <Button
                  data-dialog-initial-focus={conflicts.length ? undefined : true}
                  tone={job.state === "succeeded" ? "primary" : "default"}
                  onClick={onHide}
                >
                  {t("operationProgress.close")}
                </Button>
              </>
            )}
          </footer>
        </div>

        {contextMenu ? (
          <div
            ref={contextMenuReference}
            class="operation-progress__context-menu"
            data-testid="operation-quick-resolve-menu"
            role="menu"
            tabIndex={-1}
            aria-label={contextMenu.conflict ? t("operationProgress.resolveMenu", { path: contextMenu.path }) : t("explorer.reveal")}
            style={{ left: `${contextMenu.left}px`, top: `${contextMenu.top}px` }}
            onKeyDown={handleContextMenuKeyDown}
          >
            {onRevealPath ? <button type="button" role="menuitem" class="operation-progress__context-item" onClick={() => {
              onRevealPath(contextMenu.path); closeContextMenu();
            }}><Icon name="folder-opened" /><span>{t("explorer.reveal")}</span></button> : null}
            {contextMenu.conflict ? <>
            {quickResolutionChoices.map((item) => (
              <button
                key={item.choice}
                data-testid={`quick-resolve-${item.choice}`}
                type="button"
                role="menuitem"
                class={`operation-progress__context-item ${item.choice === "working" ? "operation-progress__context-item--separated" : ""}`}
                disabled={eligibility.state !== "available" || Boolean(inlineResolve) || operationBusy}
                onClick={() => void requestPreview(contextMenu.path, item.choice)}
              >
                <Icon name={item.icon} />
                <span>{resolutionChoiceLabel(item.choice)}</span>
              </button>
            ))}
            {eligibility.state === "loading" ? (
              <p class="operation-progress__context-note"><Icon name="clock" />{t("operationProgress.checkingConflict")}</p>
            ) : eligibility.state === "unavailable" ? (
              <p class="operation-progress__context-note"><Icon name="warning" />{eligibility.reason}</p>
            ) : null}
            <button
              type="button"
              role="menuitem"
              class="operation-progress__context-item operation-progress__context-item--separated"
              disabled={operationBusy}
              onClick={() => {
                closeContextMenu();
                onOpenConflictEditor(contextMenu.path);
              }}
            >
              <Icon name="open-preview" />
              <span>{t("operationProgress.reviewInEditor")}</span>
            </button>
            </> : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
