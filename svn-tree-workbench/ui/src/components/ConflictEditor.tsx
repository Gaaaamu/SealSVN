import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ApiClient, ApiError, isAuthRequired } from "../api";
import type {
  ConflictArtifact,
  ConflictDocument,
  ConflictResolutionChoice,
  ConflictResolutionMode,
  ConflictWritePreview,
  OperationJobSnapshot,
} from "../types";
import {
  applyResultConflictChoice,
  ConflictMarkerRangeError,
  decideConflictAdvance,
  isConflictDiscardIntentCurrent,
  nextConflictTargetId,
  nextHunkIndexAfterResolution,
  scanResultConflictMarkers,
  stepResultConflictHunk,
  type ConflictInventoryPostflight,
  type PendingConflictAdvance,
  type ResultConflictChoice,
} from "../lib/conflict-navigation";
import {
  beginConflictWriteRequest,
  conflictWriteIntentIsCurrent,
  conflictWriteRequestIsCurrent,
  createConflictWriteIntent,
  createConflictWriteRequestGate,
  disposeConflictWriteRequestGate,
  finishConflictWriteRequest,
  invalidateConflictWriteRequests,
  type ConflictWriteIntent,
} from "../lib/conflict-write-request";
import type { DiscardConfirmationRequest } from "../lib/discard-confirmation";
import { useConflictPaneScroll } from "../hooks/useConflictPaneScroll";
import type { DiffSide } from "../lib/diff-line-mapping";
import { conflictSaveAcknowledgements, decideConflictSave } from "../lib/conflict-save-policy";
import { conflictSideFact, isObstructedUpdateAdd, routeConflict } from "../lib/conflict-routing";
import {
  clampConflictPathsWidth,
  CONFLICT_PATHS_DEFAULT_WIDTH,
  CONFLICT_PATHS_MAX_WIDTH,
  CONFLICT_PATHS_MIN_WIDTH,
  readGlobalLayoutState,
  updateGlobalLayoutState,
} from "../lib/working-copy-ui-state";
import { createPointerDragController } from "../lib/pointer-drag";
import {
  canRedoResultEditorChange,
  canUndoResultEditorChange,
  createResultEditorHistory,
  recordResultEditorChange,
  redoResultEditorChange,
  undoResultEditorChange,
  type ResultEditorHistoryState,
} from "../lib/result-editor-history";
import type { ResultJoinOrder } from "../lib/conflict-navigation";
import { useDialogKeyboard } from "../lib/use-dialog-keyboard";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { localizeOperationPreviewForDocument, visibleOperationWarnings, visibleOperationDetails } from "../i18n/operation-presentation";
import type {
  AcquireWriteIntent,
  ReleaseWriteIntent,
  RequestCredentials,
  WriteIntentLease,
} from "../lib/write-intent";
import { Button, Icon, IconButton, Spinner } from "./primitives";

function displayBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function artifactFor(document: ConflictDocument | undefined, role: ConflictArtifact["role"]): ConflictArtifact | undefined {
  return document?.artifacts.find((artifact) => artifact.role === role);
}

function artifactMessage(artifact: ConflictArtifact | undefined): string {
  const t = documentTranslator();
  if (!artifact) return t("conflict.artifact.noSide");
  if (artifact.reason) return artifact.reason;
  if (artifact.state === "missing") return t("conflict.artifact.missing");
  if (artifact.state === "binary") return t("conflict.artifact.binary");
  if (artifact.state === "too-large") return t("conflict.artifact.tooLarge");
  return t("conflict.artifact.noText");
}

function artifactTextSummary(artifact: ConflictArtifact): string {
  const t = documentTranslator();
  const eol = artifact.eol === "crlf"
    ? "CRLF"
    : artifact.eol === "lf"
      ? "LF"
      : artifact.eol === "mixed"
        ? t("conflict.eol.mixed")
        : t("conflict.eol.none");
  return `${artifact.encoding ?? t("conflict.artifact.text")} · ${eol} · ${displayBytes(artifact.byteLength)}`;
}

function editorText(value: string): string {
  return value.replace(/\r\n|\r/gu, "\n");
}

function hasConflictMarkers(value: string): boolean {
  return /^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/mu.test(value);
}

function conflictLines(value: string): string[] {
  return value.split(/\r\n|\r|\n/u);
}

interface SubmittedConflictWrite {
  jobId: string;
  mode: ConflictResolutionMode;
  path: string;
}

interface ReviewedConflictWrite {
  preview: ConflictWritePreview;
  intent: Readonly<ConflictWriteIntent>;
  lease: WriteIntentLease;
}

interface CachedConflictDraft {
  /** The loaded document the draft was written against. */
  token: string;
  text: string;
  history: ResultEditorHistoryState;
}

function draftPathsMatch(paths: ReadonlySet<string>, drafts: ReadonlyMap<string, CachedConflictDraft>): boolean {
  return paths.size === drafts.size && [...paths].every((path) => drafts.has(path));
}

function ConflictSide({
  title,
  artifact,
  scrollRef,
  onScroll,
}: {
  title: string;
  artifact?: ConflictArtifact;
  scrollRef: (element: HTMLDivElement | null) => void;
  onScroll: (event: Event) => void;
}) {
  const t = documentTranslator();
  const available = artifact?.state === "text";
  const lines = available ? conflictLines(artifact.text ?? "") : [];
  return (
    <section class={`conflict-pane${available ? "" : " conflict-pane--unavailable"}`}>
      <header>
        <span>{title}</span>
        {artifact ? <small>{artifact.state === "text" ? artifactTextSummary(artifact) : t(`conflict.artifact.state.${artifact.state}`)}</small> : null}
      </header>
      {available ? (
        <div ref={scrollRef} class="conflict-pane__content" role="region" tabIndex={0} onScroll={onScroll} aria-label={t("conflict.side.text", { title })}>
          {lines.map((line, index) => {
            const marker = /^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/u.test(line);
            return (
              <div class={`conflict-code-line${marker ? " conflict-code-line--marker" : ""}`} key={index}>
                <span class="conflict-code-line__number" aria-hidden="true">{index + 1}</span>
                <span class="conflict-code-line__text">{line || "\u00a0"}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="conflict-pane__empty">
          <Icon name={artifact?.state === "too-large" ? "files" : artifact?.state === "binary" ? "file-binary" : "warning"} />
          <span>{artifactMessage(artifact)}</span>
        </div>
      )}
    </section>
  );
}

function ConflictPreviewDialog({
  preview,
  path,
  mode,
  busy,
  onCancel,
  onConfirm,
}: {
  preview: ConflictWritePreview;
  path: string;
  mode: ConflictResolutionMode;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = documentTranslator();
  const displayPreview = localizeOperationPreviewForDocument(preview);
  const warnings = visibleOperationWarnings(displayPreview);
  const dialogReference = useDialogKeyboard(() => {
    if (!busy) onCancel();
  });
  return (
    <div class="modal-backdrop" role="presentation">
      <section ref={dialogReference} class="modal conflict-save-confirm" role="dialog" aria-modal="true" aria-labelledby="conflict-save-title" tabIndex={-1}>
        <header class="modal__header">
          <div class="modal__icon operation-tone--resolve"><Icon name={mode === "save-and-resolve" ? "pass-filled" : "save"} /></div>
          <div>
            <h2 id="conflict-save-title">{displayPreview.title}</h2>
          </div>
        </header>
        <dl class="operation-details">
          <div class="operation-details__row"><dt>{t("conflict.preview.path")}</dt><dd>{preview.paths[0] ?? path}</dd></div>
          <div class="operation-details__row"><dt>{t("conflict.preview.action")}</dt><dd>{t(mode === "save-and-resolve" ? "conflict.preview.saveAndResolve" : "conflict.preview.saveOnly")}</dd></div>
          {visibleOperationDetails(displayPreview).filter((detail) => detail.id !== "mode").map((detail) => <div class="operation-details__row" key={`${detail.label}-${detail.value}`}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}
        </dl>
        {warnings.length ? (
          <div class="operation-warnings">
            {warnings.map((warning) => <p key={warning}><Icon name="warning" /><span>{warning}</span></p>)}
          </div>
        ) : null}
        <footer class="modal__footer">
          <Button disabled={busy} onClick={onCancel}>{t("common.cancel")}</Button>
          <Button tone="primary" icon={mode === "save-and-resolve" ? "pass-filled" : "save"} disabled={busy} onClick={onConfirm}>
            {busy ? t("conflict.preview.requesting") : t(mode === "save-and-resolve" ? "conflict.action.saveAndResolve" : "conflict.action.save")}
          </Button>
        </footer>
      </section>
    </div>
  );
}

export function ConflictEditor({
  api,
  paths,
  preferredPath,
  stalePaths,
  inventoryState,
  inventoryScanning,
  readOnly,
  onRefreshInventory,
  onResolvePath,
  onDirtyChange,
  onRequestDiscardConfirmation,
  onNotice,
  onAcquireWriteIntent,
  onReleaseWriteIntent,
  onJobStarted,
  activeJob,
  conflictPostflight,
  joinOrder: joinOrderInput,
  onAuthenticationRequired,
}: {
  api: ApiClient;
  paths: string[];
  preferredPath?: string;
  stalePaths: ReadonlySet<string>;
  inventoryState: "complete" | "partial";
  inventoryScanning: boolean;
  readOnly: boolean;
  onRefreshInventory: () => void;
  onResolvePath: (path: string, choice?: ConflictResolutionChoice) => void;
  onDirtyChange: (dirty: boolean, draftChanged?: boolean) => void;
  onRequestDiscardConfirmation: (request: DiscardConfirmationRequest) => Promise<boolean>;
  onNotice: (message: string, tone?: "success" | "error") => void;
  onAcquireWriteIntent: AcquireWriteIntent;
  onReleaseWriteIntent: ReleaseWriteIntent;
  onJobStarted: (job: OperationJobSnapshot, writeIntent: WriteIntentLease) => void;
  activeJob?: OperationJobSnapshot;
  conflictPostflight?: ConflictInventoryPostflight;
  /** Which side comes first when both sides of a block are accepted. */
  joinOrder?: ResultJoinOrder;
  onAuthenticationRequired: RequestCredentials;
}) {
  const t = documentTranslator();
  const [selectedPath, setSelectedPath] = useState(
    preferredPath && paths.includes(preferredPath) ? preferredPath : paths[0] ?? "",
  );
  const [document, setDocument] = useState<ConflictDocument>();
  const [result, setResult] = useState("");
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  // The open path was resolved after the list was read (often outside SealSVN).
  const [resolvedElsewhere, setResolvedElsewhere] = useState(false);
  const [currentHunk, setCurrentHunk] = useState(0);
  const [acknowledgeAdditionalAspects, setAcknowledgeAdditionalAspects] = useState(false);
  const [acknowledgeMarkers, setAcknowledgeMarkers] = useState(false);
  const [reviewedWrite, setReviewedWrite] = useState<ReviewedConflictWrite>();
  const [saving, setSaving] = useState(false);
  const [submittedWrite, setSubmittedWrite] = useState<SubmittedConflictWrite>();
  const [pendingAdvance, setPendingAdvance] = useState<PendingConflictAdvance>();
  const [heldConflict, setHeldConflict] = useState<{ token: number; path: string; previousPaths: string[] }>();
  const resultReference = useRef<HTMLTextAreaElement>(null);
  const resultGutterReference = useRef<HTMLPreElement>(null);
  const selectedPathButtonReference = useRef<HTMLButtonElement>(null);
  const emptyStateReference = useRef<HTMLDivElement>(null);
  const requestController = useRef<AbortController>();
  const writeRequestGate = useRef(createConflictWriteRequestGate());
  const writeIntentReference = useRef<WriteIntentLease>();
  const writeExecutionReference = useRef<WriteIntentLease>();
  const draftVersion = useRef(0);
  const navigationIntent = useRef(0);
  const selectedPathCurrent = useRef(selectedPath);
  selectedPathCurrent.current = selectedPath;
  const documentCurrent = useRef(document);
  documentCurrent.current = document;
  const canWriteCurrent = useRef(false);
  const pathsCurrent = useRef(paths);
  pathsCurrent.current = paths;
  // The editor is a controlled textarea, so the browser cannot keep an undo
  // stack for it. This is that stack, and the supported persistence keeps the
  // restored value out of reach of a re-render.
  const historyReference = useRef<ResultEditorHistoryState>(createResultEditorHistory({
    text: "",
    selectionStart: 0,
    selectionEnd: 0,
  }));
  const [historyAvailability, setHistoryAvailability] = useState({ undo: false, redo: false });
  // Set while a composition is in progress, holding the text it started from.
  const composingReference = useRef<{ startText: string }>();
  // An unsaved result is kept per conflict, so switching files loses nothing.
  // The draft map itself is not rendered; the list of drafted paths is.
  const conflictDraftsCurrent = useRef<ReadonlyMap<string, CachedConflictDraft>>(new Map());
  const [draftPaths, setDraftPaths] = useState<ReadonlySet<string>>(() => new Set());

  const updateConflictDrafts = useCallback((
    update: (drafts: ReadonlyMap<string, CachedConflictDraft>) => ReadonlyMap<string, CachedConflictDraft>,
  ) => {
    const next = update(conflictDraftsCurrent.current);
    if (next === conflictDraftsCurrent.current) return;
    conflictDraftsCurrent.current = next;
    setDraftPaths((current) => (draftPathsMatch(current, next) ? current : new Set(next.keys())));
  }, []);

  const dropConflictDraft = useCallback((path: string) => {
    updateConflictDrafts((drafts) => {
      if (!drafts.has(path)) return drafts;
      const next = new Map(drafts);
      next.delete(path);
      return next;
    });
  }, [updateConflictDrafts]);

  // Each loaded document starts its own history, so an undo can only walk back
  // into the content this editor actually loaded.
  const restartResultHistory = useCallback((text: string) => {
    historyReference.current = createResultEditorHistory({
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    setHistoryAvailability({
      undo: canUndoResultEditorChange(historyReference.current),
      redo: canRedoResultEditorChange(historyReference.current),
    });
  }, []);

  const invalidateReviewedWrite = useCallback(() => {
    invalidateConflictWriteRequests(writeRequestGate.current);
    const lease = writeIntentReference.current;
    writeIntentReference.current = undefined;
    if (lease) onReleaseWriteIntent(lease);
    setReviewedWrite(undefined);
    setSaving(false);
  }, [onReleaseWriteIntent]);

  // The result being edited is mirrored under its own path as it changes, so a
  // conflict keeps its text and undo stack while another one is inspected. The
  // document is read from the ref: a switch may already have moved it on.
  const rememberConflictDraft = (text: string) => {
    const loaded = documentCurrent.current;
    if (!loaded) return;
    updateConflictDrafts((drafts) => new Map(drafts).set(loaded.path, {
      token: loaded.token,
      text,
      history: historyReference.current,
    }));
  };

  // A draft is only worth keeping while its conflict is still in the inventory;
  // a complete scan that no longer lists it means it was resolved elsewhere. A
  // partial scan may simply be missing paths, so its drafts stay.
  useEffect(() => {
    if (inventoryState !== "complete") return;
    updateConflictDrafts((drafts) => {
      const kept = [...drafts.keys()].filter((path) => path === selectedPath || paths.includes(path));
      if (kept.length === drafts.size) return drafts;
      return new Map(kept.map((path) => [path, drafts.get(path)!]));
    });
  }, [inventoryState, paths, selectedPath, updateConflictDrafts]);

  // The editor is dirty for the app while any conflict still holds a draft.
  const hasConflictDrafts = dirty || draftPaths.size > 0;
  useEffect(() => onDirtyChange(hasConflictDrafts), [hasConflictDrafts, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => () => {
    disposeConflictWriteRequestGate(writeRequestGate.current);
    const lease = writeIntentReference.current;
    writeIntentReference.current = undefined;
    if (lease) onReleaseWriteIntent(lease);
  }, [onReleaseWriteIntent]);

  useEffect(() => {
    if (pendingAdvance || heldConflict?.path === selectedPath) return;
    if (!paths.length) {
      if (dirty) return;
      invalidateReviewedWrite();
      setSelectedPath("");
      setError(undefined);
      setResolvedElsewhere(false);
      setDocument(undefined);
      setResult("");
      setDirty(false);
      return;
    }
    if (!paths.includes(selectedPath) && !dirty) setSelectedPath(paths[0]!);
  }, [dirty, heldConflict, invalidateReviewedWrite, paths, pendingAdvance, selectedPath]);

  const loadConflict = useCallback(async (path: string) => {
    if (!path) return;
    draftVersion.current += 1;
    invalidateReviewedWrite();
    requestController.current?.abort();
    const controller = new AbortController();
    requestController.current = controller;
    setLoading(true);
    setError(undefined);
    setResolvedElsewhere(false);
    setDocument(undefined);
    setResult("");
    setDirty(false);
    try {
      const next = await api.conflict(path, controller.signal);
      if (requestController.current !== controller || controller.signal.aborted) return;
      const working = artifactFor(next, "working");
      const nextResult = working?.state === "text" ? editorText(working.text ?? "") : "";
      const draft = conflictDraftsCurrent.current.get(next.path);
      const restored = draft && draft.token === next.token ? draft : undefined;
      // A draft written against another version of the document is stale;
      // say so rather than let the unsaved merge result vanish unnoticed.
      if (draft && !restored) {
        dropConflictDraft(next.path);
        onNotice(t("conflict.error.draftOutdated", { path: next.path }), "error");
      }
      if (restored) {
        historyReference.current = restored.history;
        setHistoryAvailability({
          undo: canUndoResultEditorChange(restored.history),
          redo: canRedoResultEditorChange(restored.history),
        });
      } else {
        restartResultHistory(nextResult);
      }
      setDocument(next);
      setResult(restored?.text ?? nextResult);
      setDirty(Boolean(restored));
      setCurrentHunk(0);
      setAcknowledgeAdditionalAspects(false);
      setAcknowledgeMarkers(false);
    } catch (caught) {
      if (requestController.current !== controller || controller.signal.aborted) return;
      if (isAuthRequired(caught)) {
        onAuthenticationRequired(async () => {
          if (requestController.current !== controller || controller.signal.aborted) return;
          await loadConflict(path);
        });
      } else if (caught instanceof ApiError && caught.code === "CONFLICT_RESOLVED") {
        // Nothing is left to edit here: drop its draft and reread the list,
        // which then moves on to the next conflict.
        dropConflictDraft(path);
        setResolvedElsewhere(true);
        setError(t("conflict.error.resolvedElsewhere"));
        onRefreshInventory();
      } else {
        setError(caught instanceof Error ? caught.message : t("conflict.error.load"));
      }
    } finally {
      if (requestController.current === controller && !controller.signal.aborted) setLoading(false);
    }
  }, [api, dropConflictDraft, invalidateReviewedWrite, onAuthenticationRequired, onNotice, onRefreshInventory, restartResultHistory, t]);

  const transitionToPath = useCallback((path: string) => {
    draftVersion.current += 1;
    invalidateReviewedWrite();
    requestController.current?.abort();
    setLoading(false);
    setError(undefined);
    setResolvedElsewhere(false);
    setDocument(undefined);
    setResult("");
    restartResultHistory("");
    setDirty(false);
    setCurrentHunk(0);
    setSelectedPath(path);
  }, [invalidateReviewedWrite, restartResultHistory]);

  useEffect(() => {
    if (
      !preferredPath
      || !paths.includes(preferredPath)
      || preferredPath === selectedPath
      || dirty
      || pendingAdvance
      || heldConflict
      || submittedWrite
    ) {
      return;
    }
    navigationIntent.current += 1;
    transitionToPath(preferredPath);
  }, [
    dirty,
    heldConflict,
    paths,
    pendingAdvance,
    preferredPath,
    selectedPath,
    submittedWrite,
    transitionToPath,
  ]);

  useEffect(() => {
    void loadConflict(selectedPath);
    return () => requestController.current?.abort();
  }, [loadConflict, selectedPath]);

  useEffect(() => {
    if (!submittedWrite || activeJob?.id !== submittedWrite.jobId || !["succeeded", "failed", "cancelled"].includes(activeJob.state)) return;
    setSubmittedWrite(undefined);
    if (activeJob.state === "succeeded") {
      // The written file is now the server's content, so its draft is spent.
      dropConflictDraft(submittedWrite.path);
      setDirty(false);
      if (submittedWrite.mode === "save") {
        void loadConflict(submittedWrite.path);
      } else {
        setPendingAdvance((current) => current?.jobId === submittedWrite.jobId
          ? { ...current, succeeded: true }
          : current);
      }
    } else if (submittedWrite.mode === "save-and-resolve") {
      setPendingAdvance((current) => current?.jobId === submittedWrite.jobId ? undefined : current);
    }
  }, [activeJob, dropConflictDraft, loadConflict, submittedWrite]);

  useEffect(() => {
    if (!pendingAdvance || inventoryScanning) return;
    const decision = decideConflictAdvance(pendingAdvance, conflictPostflight, paths);
    if (decision.kind === "waiting" || pendingAdvance.token !== navigationIntent.current) return;
    navigationIntent.current += 1;
    setPendingAdvance(undefined);
    setDirty(false);
    invalidateReviewedWrite();
    if (decision.kind === "stay") {
      if (decision.reason === "inventory-unverified") {
        setHeldConflict({
          token: navigationIntent.current,
          path: pendingAdvance.resolvedPath,
          previousPaths: pendingAdvance.previousPaths,
        });
      } else {
        setHeldConflict(undefined);
        void loadConflict(pendingAdvance.resolvedPath);
        onNotice(t("conflict.error.remains"), "error");
      }
      return;
    }
    setHeldConflict(undefined);
    if (decision.nextPath) {
      transitionToPath(decision.nextPath);
      requestAnimationFrame(() => selectedPathButtonReference.current?.focus());
      return;
    }
    transitionToPath("");
    requestAnimationFrame(() => emptyStateReference.current?.focus());
  }, [conflictPostflight, invalidateReviewedWrite, inventoryScanning, loadConflict, onNotice, paths, pendingAdvance, t, transitionToPath]);

  useEffect(() => {
    if (
      !heldConflict
      || inventoryScanning
      || inventoryState !== "complete"
      || heldConflict.token !== navigationIntent.current
    ) {
      return;
    }
    const heldPath = heldConflict.path;
    const nextPath = paths.includes(heldPath)
      ? heldPath
      : nextConflictTargetId(heldConflict.previousPaths, heldPath, paths);
    navigationIntent.current += 1;
    setHeldConflict(undefined);
    if (nextPath) {
      if (nextPath === heldPath) {
        void loadConflict(heldPath);
      } else {
        transitionToPath(nextPath);
      }
      requestAnimationFrame(() => selectedPathButtonReference.current?.focus());
      return;
    }
    transitionToPath("");
    requestAnimationFrame(() => emptyStateReference.current?.focus());
  }, [heldConflict, inventoryScanning, inventoryState, loadConflict, paths, transitionToPath]);

  // Switching conflicts is lossless: the result of the file being left stays in
  // its own draft, so no discard decision is asked for here.
  const choosePath = (path: string) => {
    if (path === selectedPath) return;
    navigationIntent.current += 1;
    setPendingAdvance(undefined);
    setHeldConflict(undefined);
    transitionToPath(path);
  };

  const workingArtifact = document ? artifactFor(document, "working") : undefined;
  const keepSelectedPath = selectedPath
    && !paths.includes(selectedPath)
    && (
      dirty
      || heldConflict?.path === selectedPath
      || pendingAdvance?.resolvedPath === selectedPath
    );
  const visiblePaths = keepSelectedPath ? [selectedPath, ...paths] : paths;
  const writeInFlight = Boolean(submittedWrite);
  const awaitingPostflight = Boolean(pendingAdvance);
  const selectedPathStale = stalePaths.has(selectedPath) || heldConflict?.path === selectedPath;
  const canEditDocument = Boolean(
    document?.editable
    && workingArtifact?.state === "text"
    && !readOnly
    && !writeInFlight
    && !awaitingPostflight
    && !selectedPathStale,
  );
  canWriteCurrent.current = canEditDocument;
  useEffect(() => {
    if (!canEditDocument) invalidateReviewedWrite();
  }, [canEditDocument, invalidateReviewedWrite]);
  const editable = canEditDocument && !saving;
  const hasAdditionalAspects = Boolean(document?.aspects.some((aspect) => aspect === "property" || aspect === "tree"));
  const routing = routeConflict(document
    ? { ...document, ...(workingArtifact?.state ? { workingState: workingArtifact.state } : {}) }
    : { classification: "text", aspects: [], editable: false, treeConflicts: [] });
  const routedAway = routing.route === "whole-file" || routing.route === "tree";
  const canMergeDirectories = Boolean(document && isObstructedUpdateAdd(document));
  const markersRemain = hasConflictMarkers(result);
  const markerScan = useMemo(() => scanResultConflictMarkers(result), [result]);
  const hunks = markerScan.hunks;
  const activeHunk = hunks[currentHunk];
  const activeHunkAvailable = Boolean(activeHunk);
  const canAcceptHunk = editable && activeHunkAvailable && !markerScan.malformed;
  const currentPathIndex = visiblePaths.indexOf(selectedPath);
  const canNavigatePaths = visiblePaths.length > 1 && !loading && !saving && !writeInFlight;
  const editingUnavailableReason = readOnly
    ? t("conflict.editor.readOnly")
    : writeInFlight
      ? t("conflict.editor.writeInFlight")
      : awaitingPostflight
        ? t("conflict.editor.awaitingPostflight")
        : selectedPathStale
          ? t("conflict.editor.stale")
          : document?.unavailableReason ?? artifactMessage(workingArtifact);
  const resultLineNumbers = useMemo(
    () => conflictLines(result).map((_, index) => String(index + 1)).join("\n"),
    [result],
  );

  useEffect(() => {
    if (!hunks.length && currentHunk !== 0) {
      setCurrentHunk(0);
    } else if (hunks.length && currentHunk >= hunks.length) {
      setCurrentHunk(hunks.length - 1);
    }
  }, [currentHunk, hunks.length]);

  // the four panes follow their real line correspondence instead of
  // copying scrollTop, so a side whose conflict blocks differ in size can no
  // longer drift out of register with the others.
  const artifactTexts = useMemo(() => ({
    base: artifactFor(document, "base")?.text,
    mine: artifactFor(document, "mine")?.text,
    incoming: artifactFor(document, "incoming")?.text,
  }), [document]);
  const paneContent = useMemo(() => ({
    base: { text: artifactTexts.base },
    mine: { text: artifactTexts.mine },
    incoming: { text: artifactTexts.incoming },
    result: { text: result },
  }), [artifactTexts, result]);
  const keepResultGutterInRegister = useCallback((source: { side: DiffSide; top: number; left: number }) => {
    if (source.side === "result" && resultGutterReference.current) resultGutterReference.current.scrollTop = source.top;
  }, []);
  const paneScroll = useConflictPaneScroll(paneContent, keepResultGutterInRegister);

  const focusHunk = useCallback((index: number) => {
    if (!hunks[index]) return;
    const hunk = hunks[index]!;
    setCurrentHunk(index);
    requestAnimationFrame(() => {
      resultReference.current?.focus();
      resultReference.current?.setSelectionRange(hunk.start, hunk.end);
    });
  }, [hunks]);

  const stepHunk = (direction: -1 | 1) => {
    const next = stepResultConflictHunk(hunks.length, currentHunk, direction);
    if (next !== undefined) focusHunk(next);
  };

  // The join order is a global editor preference, so it lives with the other
  // layout preferences and is restored on the next conflict.
  const [joinOrder, setJoinOrder] = useState<ResultJoinOrder>(() => (
    joinOrderInput ?? readGlobalLayoutState(window.localStorage).conflictJoinOrder
  ));
  const changeJoinOrder = (order: ResultJoinOrder) => {
    setJoinOrder(order);
    updateGlobalLayoutState(window.localStorage, { conflictJoinOrder: order });
  };

  // The path column is dragged wider for long paths; its width is a global
  // layout preference like the join order. The workspace keeps room for its
  // own controls.
  const layoutReference = useRef<HTMLDivElement>(null);
  const [pathsWidth, setPathsWidth] = useState(() => readGlobalLayoutState(window.localStorage).conflictPathsWidth);
  const pathsDrag = useMemo(() => createPointerDragController(window), []);
  useEffect(() => () => pathsDrag.dispose(), [pathsDrag]);
  const resizePaths = (width: number) => {
    const layoutWidth = layoutReference.current?.getBoundingClientRect().width ?? 0;
    const ceiling = layoutWidth > 0 ? Math.max(CONFLICT_PATHS_MIN_WIDTH, layoutWidth - 360) : Number.POSITIVE_INFINITY;
    const next = clampConflictPathsWidth(Math.min(width, ceiling));
    setPathsWidth(next);
    updateGlobalLayoutState(window.localStorage, { conflictPathsWidth: next });
  };
  const beginPathsResize = (event: PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = pathsWidth;
    pathsDrag.start((moveEvent) => resizePaths(startWidth + moveEvent.clientX - startX));
  };

  const commitResultText = (nextText: string) => {
    setResult(nextText);
    draftVersion.current += 1;
    onDirtyChange(true, true);
    setDirty(true);
    setAcknowledgeMarkers(false);
    invalidateReviewedWrite();
    rememberConflictDraft(nextText);
  };

  const applyResult = (nextText: string, kind: string, caret: number, choice?: ResultConflictChoice) => {
    historyReference.current = recordResultEditorChange(historyReference.current, {
      text: nextText,
      selectionStart: caret,
      selectionEnd: caret,
      kind: kind === "typing" ? "typing" : kind.startsWith("block-accept") ? "block-accept" : "whole-file",
      timestamp: Date.now(),
      ...(choice ? { choice } : {}),
    });
    setHistoryAvailability({
      undo: canUndoResultEditorChange(historyReference.current),
      redo: canRedoResultEditorChange(historyReference.current),
    });
    commitResultText(nextText);
  };

  const restoreResultStep = (step: ReturnType<typeof undoResultEditorChange>) => {
    if (!step) return;
    historyReference.current = step.state;
    setHistoryAvailability({
      undo: canUndoResultEditorChange(step.state),
      redo: canRedoResultEditorChange(step.state),
    });
    setResult(step.snapshot.text);
    setCurrentHunk(0);
    draftVersion.current += 1;
    onDirtyChange(true, true);
    setDirty(true);
    setAcknowledgeMarkers(false);
    invalidateReviewedWrite();
    rememberConflictDraft(step.snapshot.text);
    requestAnimationFrame(() => {
      const editor = resultReference.current;
      if (!editor) return;
      editor.focus();
      editor.setSelectionRange(step.snapshot.selectionStart, step.snapshot.selectionEnd);
    });
  };

  const undoResult = () => restoreResultStep(undoResultEditorChange(historyReference.current));
  const redoResult = () => restoreResultStep(redoResultEditorChange(historyReference.current));
  /**
   * Applies an accepted block as one editing transaction. The textarea is
   * controlled, which discards the browser's own undo stack, so the editor
   * keeps its own history and restores the caret for a step it undoes.
   */
  const acceptHunk = (choice: ResultConflictChoice) => {
    if (!activeHunk) return;
    if (markerScan.malformed) {
      onNotice(t("conflict.error.malformedMarkers"), "error");
      return;
    }
    try {
      const caret = resultReference.current?.selectionStart ?? activeHunk.start;
      const nextResult = applyResultConflictChoice(result, activeHunk, choice, joinOrder);
      const nextScan = scanResultConflictMarkers(nextResult);
      const nextIndex = nextHunkIndexAfterResolution(currentHunk, nextScan.hunks.length);
      applyResult(nextResult, `block-accept:${choice}`, caret);
      setCurrentHunk(nextIndex ?? 0);
      const nextHunk = nextIndex === undefined ? undefined : nextScan.hunks[nextIndex];
      if (nextHunk) {
        requestAnimationFrame(() => {
          resultReference.current?.focus();
          resultReference.current?.setSelectionRange(nextHunk.start, nextHunk.end);
        });
      }
    } catch (caught) {
      // the two failure modes here are "the markers moved since they
      // were scanned" and "the range no longer matches this text". Both have a
      // user-facing explanation, so report the specific one and keep the
      // generic message for an unexpected failure.
      onNotice(
        caught instanceof ConflictMarkerRangeError
          ? t(caught.reason === "stale" ? "conflict.error.staleHunk" : "conflict.error.hunkOutOfRange")
          : t("conflict.error.acceptHunk"),
        "error",
      );
    }
  };

  const stepPath = (direction: -1 | 1) => {
    const nextPath = nextConflictTargetId(visiblePaths, selectedPath, visiblePaths, direction);
    if (nextPath) choosePath(nextPath);
  };

  // The preview callback continues into the executor; a ref breaks the hook
  // ordering cycle without making the executor unstable.
  const executeSaveRef = useRef<(pending?: ReviewedConflictWrite) => Promise<void>>();

  const writeIntentIsCurrent = useCallback((
    intent: Readonly<ConflictWriteIntent>,
  ): boolean => conflictWriteIntentIsCurrent(intent, {
    selectedPath: selectedPathCurrent.current,
    documentPath: documentCurrent.current?.path,
    documentToken: documentCurrent.current?.token,
    draftVersion: draftVersion.current,
    canWrite: canWriteCurrent.current,
  }), []);

  const requestConflictPreview = useCallback(async (
    intent: Readonly<ConflictWriteIntent>,
    existingLease?: WriteIntentLease,
    autoExecute = false,
  ): Promise<void> => {
    if (!writeIntentIsCurrent(intent)) return;
    if (writeRequestGate.current.disposed) return;
    const lease = onAcquireWriteIntent("conflicts:write", existingLease);
    if (!lease) return;
    const ticket = beginConflictWriteRequest(writeRequestGate.current, "preview");
    if (!ticket) {
      onReleaseWriteIntent(lease);
      return;
    }
    writeIntentReference.current = lease;
    setReviewedWrite(undefined);
    setSaving(true);
    try {
      const next = await api.previewConflict(intent.request);
      if (
        !conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
        || !writeIntentIsCurrent(intent)
      ) {
        return;
      }
      setReviewedWrite({ preview: next, intent, lease });
      // A routine save continues straight into the write: the server validated
      // the exact bytes, and the user already reviewed the content by editing
      // it, so a second sheet would be a redundant approval.
      if (autoExecute) await executeSaveRef.current?.({ preview: next, intent, lease });
    } catch (caught) {
      if (
        !conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
        || !writeIntentIsCurrent(intent)
      ) {
        return;
      }
      if (isAuthRequired(caught)) {
        onAuthenticationRequired(async () => {
          if (
            !conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
            || !writeIntentIsCurrent(intent)
          ) {
            return;
          }
          await requestConflictPreview(intent, lease);
        }, undefined, () => {
          if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
          onReleaseWriteIntent(lease);
        });
      } else {
        if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
        onReleaseWriteIntent(lease);
        const resolved = caught instanceof ApiError && caught.code === "CONFLICT_RESOLVED";
        onNotice(resolved ? t("conflict.error.resolvedElsewhere") : caught instanceof Error ? caught.message : t("conflict.error.previewWrite"), "error");
        if (resolved) onRefreshInventory();
      }
    } finally {
      if (finishConflictWriteRequest(writeRequestGate.current, ticket)) setSaving(false);
    }
  }, [api, onAcquireWriteIntent, onAuthenticationRequired, onNotice, onRefreshInventory, onReleaseWriteIntent, t, writeIntentIsCurrent]);

  const reviewSave = useCallback(async (mode: ConflictResolutionMode) => {
    if (!document || !canEditDocument) return;
    const decision = decideConflictSave({
      mode,
      markerScan,
      additionalAspectCount: document.propertyConflicts.length + document.treeConflicts.length,
    });
    // An escalated save is the user's decision to make, so it never proceeds
    // without the acknowledgement the reason calls for.
    if (decision.needsReview) {
      if (decision.reasons.includes("markers-remain") && !acknowledgeMarkers) return;
      if (decision.reasons.includes("additional-aspects") && !acknowledgeAdditionalAspects) return;
    }
    const acknowledgements = conflictSaveAcknowledgements({
      decision,
      acknowledgeAdditionalAspects,
      acknowledgeMarkers,
    });
    const intent = createConflictWriteIntent({
      path: document.path,
      token: document.token,
      result,
      mode,
      ...acknowledgements,
    }, draftVersion.current);
    await requestConflictPreview(intent, undefined, !decision.needsReview);
  }, [
    acknowledgeAdditionalAspects,
    acknowledgeMarkers,
    canEditDocument,
    document,
    markerScan,
    requestConflictPreview,
    result,
  ]);

  const reloadConflict = async () => {
    const intent = {
      originPath: selectedPath,
      targetPath: selectedPath,
      draftVersion: draftVersion.current,
      navigationIntent: navigationIntent.current,
    };
    if (dirty && !await onRequestDiscardConfirmation({
      title: t("conflict.discard.reloadTitle"),
      description: t("conflict.discard.description"),
      confirmLabel: t("conflict.discard.reloadConfirm"),
    })) return;
    if (!isConflictDiscardIntentCurrent(intent, {
      selectedPath: selectedPathCurrent.current,
      draftVersion: draftVersion.current,
      navigationIntent: navigationIntent.current,
      paths: pathsCurrent.current,
    })) return;
    // Reloading is the explicit "discard my result" action for this conflict.
    dropConflictDraft(intent.originPath);
    void loadConflict(intent.originPath);
  };

  const executeSave = useCallback(async (pending?: ReviewedConflictWrite) => {
    const pendingWrite = pending ?? reviewedWrite;
    if (!pendingWrite) return;
    if (writeExecutionReference.current) return;
    if (!writeIntentIsCurrent(pendingWrite.intent)) {
      invalidateReviewedWrite();
      return;
    }
    const lease = onAcquireWriteIntent("conflicts:write", pendingWrite.lease);
    if (!lease) {
      invalidateReviewedWrite();
      return;
    }
    writeExecutionReference.current = lease;
    const ticket = beginConflictWriteRequest(writeRequestGate.current, "execute");
    if (!ticket) {
      writeExecutionReference.current = undefined;
      if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
      onReleaseWriteIntent(lease);
      return;
    }
    setSaving(true);
    const submittedPath = pendingWrite.intent.request.path;
    const submittedPaths = [...visiblePaths];
    const submittedMode = pendingWrite.intent.request.mode;
    try {
      const job = await api.executeConflict(pendingWrite.preview.previewId);
      if (
        conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
        && writeIntentIsCurrent(pendingWrite.intent)
      ) {
        setReviewedWrite(undefined);
        setSubmittedWrite({ jobId: job.id, mode: submittedMode, path: submittedPath });
        if (submittedMode === "save-and-resolve") {
          const token = navigationIntent.current + 1;
          navigationIntent.current = token;
          setHeldConflict(undefined);
          setPendingAdvance({
            jobId: job.id,
            token,
            resolvedPath: submittedPath,
            previousPaths: submittedPaths,
            succeeded: false,
          });
        }
      }
      if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
      onJobStarted(job, lease);
    } catch (caught) {
      if (
        !conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
        || !writeIntentIsCurrent(pendingWrite.intent)
      ) {
        return;
      }
      setReviewedWrite(undefined);
      if (isAuthRequired(caught)) {
        onAuthenticationRequired(async () => {
          if (
            !conflictWriteRequestIsCurrent(writeRequestGate.current, ticket)
            || !writeIntentIsCurrent(pendingWrite.intent)
          ) {
            return;
          }
          await requestConflictPreview(pendingWrite.intent, lease);
        }, undefined, () => {
          if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
          onReleaseWriteIntent(lease);
        });
      } else {
        if (writeIntentReference.current === lease) writeIntentReference.current = undefined;
        onReleaseWriteIntent(lease);
        onNotice(caught instanceof Error ? caught.message : t("conflict.error.startWrite"), "error");
      }
    } finally {
      if (writeExecutionReference.current === lease) writeExecutionReference.current = undefined;
      if (finishConflictWriteRequest(writeRequestGate.current, ticket)) setSaving(false);
    }
  }, [
    api,
    invalidateReviewedWrite,
    onAcquireWriteIntent,
    onAuthenticationRequired,
    onJobStarted,
    onNotice,
    onReleaseWriteIntent,
    requestConflictPreview,
    reviewedWrite,
    t,
    visiblePaths,
    writeIntentIsCurrent,
  ]);

  // Kept in a ref so the preview callback can continue into the executor.
  useEffect(() => {
    executeSaveRef.current = executeSave;
  }, [executeSave]);

  const changeAcknowledgement = (kind: "additional" | "markers", checked: boolean) => {
    draftVersion.current += 1;
    onDirtyChange(true, true);
    if (kind === "additional") setAcknowledgeAdditionalAspects(checked);
    else setAcknowledgeMarkers(checked);
    invalidateReviewedWrite();
  };

  const canResolve = editable && !saving && (!hasAdditionalAspects || acknowledgeAdditionalAspects) && (!markersRemain || acknowledgeMarkers);

  if (!visiblePaths.length) {
    return (
      <div class="conflict-layout conflict-layout--empty">
        {inventoryScanning ? (
          <Spinner label={t("conflict.empty.scanning")} />
        ) : inventoryState === "partial" ? (
          <div class="conflict-advisory conflict-advisory--warning" role="status" aria-live="polite">
            <Icon name="warning" />
            <span>{t("conflict.empty.partial")}</span>
            <Button
              compact
              icon={inventoryScanning ? "loading" : "refresh"}
              className={inventoryScanning ? "conflict-scan-control--running" : ""}
              disabled={inventoryScanning}
              onClick={onRefreshInventory}
            >
              {t("conflict.action.retryScan")}
            </Button>
          </div>
        ) : (
          <div ref={emptyStateReference} class="empty-state" role="status" aria-live="polite" tabIndex={-1}><Icon name="pass-filled" /><span>{t("conflict.empty.none")}</span></div>
        )}
      </div>
    );
  }

  return (
    <div ref={layoutReference} class="conflict-layout">
      <aside class="conflict-paths" style={{ width: `${pathsWidth}px` }} aria-label={t("conflict.editor.pathsAria")}>
        <header><span>{t("conflict.editor.paths")}</span><strong>{visiblePaths.length}</strong></header>
        <div class="conflict-paths__list">
          {visiblePaths.map((path) => {
            const stale = stalePaths.has(path) || heldConflict?.path === path;
            const draft = path === selectedPath ? dirty : draftPaths.has(path);
            const draftNotice = draft ? ` · ${t("conflict.discard.unsavedDraft")}` : "";
            const nameStart = path.lastIndexOf("/") + 1;
            return (
              <button
                ref={path === selectedPath ? selectedPathButtonReference : undefined}
                key={path}
                type="button"
                disabled={writeInFlight}
                aria-current={path === selectedPath ? "true" : undefined}
                aria-label={stale ? `${t("conflict.editor.lastKnownAria", { path })}${draftNotice}` : `${path}${draftNotice}`}
                class={`${path === selectedPath ? "conflict-path conflict-path--active" : "conflict-path"}${stale ? " conflict-path--stale" : ""}`}
                onClick={() => choosePath(path)}
                title={stale ? `${t("conflict.editor.lastKnownTitle", { path })}${draftNotice}` : `${path}${draftNotice}`}
              >
                <Icon name="warning" />
                <span class="conflict-path__text">
                  <span class="conflict-path__name">{path.slice(nameStart)}{draft ? <span class="conflict-dirty">{draftNotice}</span> : null}</span>
                  {nameStart > 0 ? <span class="conflict-path__folder">{path.slice(0, nameStart - 1)}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      </aside>
      <div
        class="split-handle split-handle--vertical split-handle--conflict-paths"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("conflict.editor.resizePaths")}
        aria-valuemin={CONFLICT_PATHS_MIN_WIDTH}
        aria-valuemax={CONFLICT_PATHS_MAX_WIDTH}
        aria-valuenow={pathsWidth}
        tabIndex={0}
        onPointerDown={beginPathsResize}
        onDblClick={() => resizePaths(CONFLICT_PATHS_DEFAULT_WIDTH)}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          if (event.key === "Home") resizePaths(CONFLICT_PATHS_MIN_WIDTH);
          else if (event.key === "End") resizePaths(CONFLICT_PATHS_MAX_WIDTH);
          else resizePaths(pathsWidth + (event.key === "ArrowRight" ? 24 : -24));
        }}
      />

      <section class="conflict-workspace">
        <header class="panel-header">
          <div class="panel-header__title">
            <span>{t("conflict.editor.title")}</span>
            <span class="panel-header__path" title={selectedPath}>{selectedPath}</span>
            {document ? <span class={`conflict-classification conflict-classification--${document.classification}`}>{t(document.classification === "text" && artifactFor(document, "working")?.state === "binary" ? "conflict.classification.binary" : `conflict.classification.${document.classification}` as MessageKey)}</span> : null}
          </div>
          <div class="panel-header__actions">
            <div class="conflict-file-navigation" role="group" aria-label={t("conflict.editor.navigation")}>
              <IconButton icon="chevron-left" label={t("conflict.action.previousPath")} disabled={!canNavigatePaths} onClick={() => stepPath(-1)} />
              <span class="conflict-file-position" role="status" aria-live="polite" aria-atomic="true">
                <span aria-hidden="true">{currentPathIndex >= 0 ? `${currentPathIndex + 1} / ${visiblePaths.length}` : `– / ${visiblePaths.length}`}</span>
                <span class="sr-only">{currentPathIndex >= 0 ? t("conflict.editor.position", { current: currentPathIndex + 1, total: visiblePaths.length, path: selectedPath }) : t("conflict.editor.count", { count: visiblePaths.length })}</span>
              </span>
              <IconButton icon="chevron-right" label={t("conflict.action.nextPath")} disabled={!canNavigatePaths} onClick={() => stepPath(1)} />
            </div>
            {writeInFlight || awaitingPostflight ? <span class="conflict-task-state" role="status">{t(writeInFlight ? "conflict.editor.writeInFlight" : "conflict.editor.awaitingPostflight")}</span> : null}
            {dirty ? <span class="conflict-dirty"><Icon name="circle-filled" />{t("conflict.editor.unsaved")}</span> : null}
            <IconButton icon="refresh" label={t(dirty ? "conflict.action.discardAndReload" : "conflict.action.reload")} disabled={loading || saving || writeInFlight || awaitingPostflight || selectedPathStale} onClick={() => { void reloadConflict(); }} />
          </div>
        </header>

        {inventoryState === "partial" ? (
          <div class="conflict-advisory conflict-advisory--warning" role="status" aria-live="polite">
            <Icon name="warning" />
            <span>{t("conflict.editor.partialInventory")}</span>
            <IconButton
              icon={inventoryScanning ? "loading" : "refresh"}
              label={t("conflict.action.retryScan")}
              className={inventoryScanning ? "conflict-scan-control--running" : ""}
              disabled={inventoryScanning}
              onClick={onRefreshInventory}
            />
          </div>
        ) : null}

        {loading ? <div class="conflict-loading"><Spinner label={t("conflict.editor.loading")} /></div> : error ? (
          resolvedElsewhere ? (
            <div class="empty-state" role="status"><span>{error}</span>{inventoryScanning ? <Spinner label={t("conflict.editor.updatingList")} /> : null}</div>
          ) : <div class="error-state"><span>{error}</span><Button compact icon="refresh" onClick={() => void loadConflict(selectedPath)}>{t("conflict.action.tryAgain")}</Button></div>
        ) : document ? (
          <>
            {selectedPathStale || (!readOnly && !writeInFlight && !awaitingPostflight && !routedAway && !canEditDocument) ? (
              <div class="conflict-advisory conflict-advisory--warning"><Icon name="warning" /><span>{editingUnavailableReason}</span></div>
            ) : null}
            {routedAway ? (
              <div class="conflict-advisory conflict-advisory--route" data-testid="conflict-routing">
                {/* A conflict the merge editor cannot save is resolved by
                    choosing a whole version; the choices and their
                    consequences are stated before they are offered. */}
                <p>{t(routing.reasonKey as MessageKey)}</p>
                {/* What is known about each side without reading its bytes. A
                    conflict with no content artifacts at all (a pure property
                    conflict) has nothing to compare, so the grid is skipped. */}
                {(["base", "mine", "incoming", "result"] as const).some((role) => conflictSideFact(artifactFor(document, role === "result" ? "working" : role)).kind !== "missing") ? (
                <dl class="conflict-route-sides">
                  {(["base", "mine", "incoming", "result"] as const).map((role) => {
                    // The result pane shows the working file, whose artifact
                    // role is "working".
                    const fact = conflictSideFact(artifactFor(document, role === "result" ? "working" : role));
                    const value = fact.kind === "text"
                      ? t("conflict.route.sideText", { lines: fact.lines, encoding: fact.encoding ?? t("conflict.artifact.text") })
                      : fact.kind === "binary"
                        ? t("conflict.route.sideBinary", { size: displayBytes(fact.byteLength) })
                        : fact.kind === "too-large"
                          ? t("conflict.route.sideTooLarge", { size: displayBytes(fact.byteLength) })
                          : t("conflict.route.sideMissing");
                    return (
                      <div key={role} class="conflict-route-side">
                        <dt>{t(`conflict.side.${role}` as MessageKey)}</dt>
                        <dd>{value}</dd>
                      </div>
                    );
                  })}
                </dl>
                ) : null}
                <ul class="conflict-route-options">
                  {routing.options.filter((option) => option.choice !== "merge-directories" || canMergeDirectories).map((option) => (
                    <li key={option.choice} class={`conflict-route-option conflict-route-option--${option.tone}`}>
                      <Button
                        compact
                        tone={option.tone === "destructive" ? "danger" : "default"}
                        disabled={readOnly || writeInFlight || awaitingPostflight || selectedPathStale}
                        title={readOnly || writeInFlight || awaitingPostflight || selectedPathStale ? editingUnavailableReason : undefined}
                        onClick={() => onResolvePath(selectedPath, option.choice)}
                      >
                        {t(option.labelKey as MessageKey)}
                      </Button>
                      <span>{t(option.consequenceKey as MessageKey)}</span>
                    </li>
                  ))}
                </ul>
                {routing.needsExternalTool ? (
                  <p class="conflict-route-external">{t("conflict.route.externalTool")}</p>
                ) : null}
              </div>
            ) : null}
            {hasAdditionalAspects && routing.mergeEditor ? (
              // A routed (whole-file/tree) conflict states its extra aspects in
              // the acknowledgement checkbox; the banner only earns its place
              // when the merge editor can fix the content aspect but not these.
              <div class="conflict-advisory conflict-advisory--danger">
                <Icon name="warning" />
                <span>{t("conflict.editor.additionalAspects", { aspects: [document.propertyConflicts.length ? t("conflict.editor.propertyCount", { count: document.propertyConflicts.length }) : "", document.treeConflicts.length ? t("conflict.editor.treeCount", { count: document.treeConflicts.length }) : ""].filter(Boolean).join(t("conflict.editor.and")) })}</span>
              </div>
            ) : null}

            {routing.mergeEditor ? <>
            <div class="panel-commandbar conflict-commandbar">
              <span class="conflict-commandbar__label">{t("conflict.editor.markerHunk")}</span>
              <IconButton icon="chevron-left" label={t("conflict.action.previousHunk")} disabled={!hunks.length || !markersRemain} onClick={() => stepHunk(-1)} />
              <button class="conflict-hunk-position" type="button" disabled={!hunks.length || !activeHunkAvailable} onClick={() => focusHunk(currentHunk)}>{hunks.length ? `${currentHunk + 1} / ${hunks.length}` : t("conflict.editor.none")}</button>
              <IconButton icon="chevron-right" label={t("conflict.action.nextHunk")} disabled={!hunks.length || !markersRemain} onClick={() => stepHunk(1)} />
              {activeHunk ? <span class="conflict-hunk-label" title={`${activeHunk.labels.mine} ↔ ${activeHunk.labels.incoming}`}>{activeHunk.labels.mine} ↔ {activeHunk.labels.incoming}</span> : null}
              {markerScan.malformed ? (
                <IconButton
                  id="conflict-marker-warning"
                  icon="warning"
                  className="conflict-marker-warning"
                  label={t("conflict.error.malformedMarkers")}
                  onClick={() => onNotice(t("conflict.error.malformedMarkers"), "error")}
                />
              ) : null}
              <span class="commandbar-spacer" />
              <IconButton icon="discard" label={t("conflict.action.undo")} data-testid="conflict-undo" disabled={!historyAvailability.undo} onClick={undoResult} />
              <IconButton icon="redo" label={t("conflict.action.redo")} data-testid="conflict-redo" disabled={!historyAvailability.redo} onClick={redoResult} />
              <label class="conflict-join-order">
                <span>{t("conflict.action.joinOrder")}</span>
                <select
                  aria-label={t("conflict.action.joinOrder")}
                  value={joinOrder}
                  onChange={(event) => changeJoinOrder(event.currentTarget.value === "incoming-first" ? "incoming-first" : "mine-first")}
                >
                  <option value="mine-first">{t("conflict.action.joinOrderMineFirst")}</option>
                  <option value="incoming-first">{t("conflict.action.joinOrderIncomingFirst")}</option>
                </select>
              </label>
              <Button compact icon="arrow-left" aria-label={t("conflict.action.acceptMine")} title={t("conflict.action.acceptMine")} aria-describedby={markerScan.malformed ? "conflict-marker-warning" : undefined} disabled={!canAcceptHunk} onClick={() => acceptHunk("mine")}>{t("conflict.action.acceptMine")}</Button>
              <Button compact icon="arrow-right" aria-label={t("conflict.action.acceptIncoming")} title={t("conflict.action.acceptIncoming")} aria-describedby={markerScan.malformed ? "conflict-marker-warning" : undefined} disabled={!canAcceptHunk} onClick={() => acceptHunk("incoming")}>{t("conflict.action.acceptIncoming")}</Button>
              <Button compact icon="combine" aria-label={t("conflict.action.acceptBoth")} title={t("conflict.action.acceptBoth")} aria-describedby={markerScan.malformed ? "conflict-marker-warning" : undefined} disabled={!canAcceptHunk} onClick={() => acceptHunk("both")}>{t("conflict.action.acceptBoth")}</Button>
            </div>

            </> : null}
            {routing.mergeEditor ? (
            <div class="conflict-grid">
              <ConflictSide title={t("conflict.side.base")} artifact={artifactFor(document, "base")} scrollRef={paneScroll.registerPane("base")} onScroll={paneScroll.onPaneScroll} />
              <ConflictSide title={t("conflict.side.mine")} artifact={artifactFor(document, "mine")} scrollRef={paneScroll.registerPane("mine")} onScroll={paneScroll.onPaneScroll} />
              <ConflictSide title={t("conflict.side.incoming")} artifact={artifactFor(document, "incoming")} scrollRef={paneScroll.registerPane("incoming")} onScroll={paneScroll.onPaneScroll} />
              <section class={`conflict-pane conflict-pane--result${editable ? "" : " conflict-pane--unavailable"}`}>
                <header>
                  <span>{t("conflict.side.result")}</span>
                  <small>{workingArtifact?.state === "text" ? `${artifactTextSummary(workingArtifact)} · ${t("conflict.editor.characterCount", { count: result.length.toLocaleString() })}` : workingArtifact ? t(`conflict.artifact.state.${workingArtifact.state}`) : undefined}</small>
                </header>
                <div class="conflict-result-editor">
                  <pre ref={resultGutterReference} class="conflict-result-editor__gutter" aria-hidden="true">{resultLineNumbers}</pre>
                  <textarea
                    ref={(element) => {
                      resultReference.current = element;
                      paneScroll.registerPane("result")(element);
                    }}
                    aria-label={t("conflict.editor.resultAria")}
                    value={result}
                    disabled={!editable}
                    spellcheck={false}
                    wrap="off"
                    onScroll={paneScroll.onPaneScroll}
                    onInput={(event) => {
                      const nextText = event.currentTarget.value;
                      if (nextText === result) return;
                      // A composing IME only changes the displayed text until it
                      // commits as one typing step.
                      if (composingReference.current) {
                        commitResultText(nextText);
                        return;
                      }
                      // Typing coalesces into one undo step; a block acceptance
                      // never does.
                      applyResult(nextText, "typing", event.currentTarget.selectionStart);
                    }}
                    onCompositionStart={() => {
                      composingReference.current = { startText: result };
                    }}
                    onCompositionEnd={(event) => {
                      const composition = composingReference.current;
                      composingReference.current = undefined;
                      if (!composition || event.currentTarget.value === composition.startText) return;
                      applyResult(event.currentTarget.value, "typing", event.currentTarget.selectionEnd);
                    }}
                    onKeyDown={(event) => {
                      if (event.isComposing || composingReference.current) return;
                      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
                      event.preventDefault();
                      if (event.shiftKey) redoResult();
                      else undoResult();
                    }}
                  />
                </div>
              </section>
            </div>
            ) : null}

            <div class="conflict-footer">
              <details class="conflict-details" open={hasAdditionalAspects}>
                <summary>{t("conflict.details.title")}</summary>
                <div class="conflict-details__body">
                  {document.propertyConflicts.length ? (
                    <section><strong>{t("conflict.details.property")}</strong>{document.propertyConflicts.map((conflict, index) => <p key={`${conflict.operation}-${index}`}>{conflict.operation}{conflict.rejectArtifact ? ` · ${conflict.rejectArtifact}` : ""}</p>)}</section>
                  ) : null}
                  {document.treeConflicts.length ? (
                    <section><strong>{t("conflict.details.tree")}</strong>{document.treeConflicts.map((conflict, index) => <p key={`${conflict.victim}-${index}`}>{conflict.operation} · {conflict.action} · {conflict.reason}</p>)}</section>
                  ) : null}
                  {!hasAdditionalAspects ? <span>{t("conflict.details.none")}</span> : null}
                </div>
              </details>
              {routing.mergeEditor ? <div class="conflict-footer__actions">
                {hasAdditionalAspects ? (
                  <label class="conflict-acknowledgement"><input type="checkbox" checked={acknowledgeAdditionalAspects} disabled={saving || writeInFlight} onChange={(event) => changeAcknowledgement("additional", event.currentTarget.checked)} /><span>{t("conflict.acknowledgement.additional")}</span></label>
                ) : null}
                {markersRemain ? (
                  <label class="conflict-acknowledgement"><input type="checkbox" checked={acknowledgeMarkers} disabled={saving || writeInFlight} onChange={(event) => changeAcknowledgement("markers", event.currentTarget.checked)} /><span>{t("conflict.acknowledgement.markers")}</span></label>
                ) : null}
                <div class="conflict-save-actions">
                  <Button icon="save" disabled={!editable || !dirty || saving} onClick={() => void reviewSave("save")}>{t("conflict.action.save")}</Button>
                  <Button tone="primary" icon="pass-filled" disabled={!canResolve} onClick={() => void reviewSave("save-and-resolve")}>{t("conflict.action.saveAndResolve")}</Button>
                </div>
              </div> : null}
            </div>
          </>
        ) : null}
      </section>
      {reviewedWrite ? (
        <ConflictPreviewDialog
          preview={reviewedWrite.preview}
          path={reviewedWrite.intent.request.path}
          mode={reviewedWrite.intent.request.mode}
          busy={saving}
          onCancel={invalidateReviewedWrite}
          onConfirm={() => void executeSave()}
        />
      ) : null}
    </div>
  );
}
