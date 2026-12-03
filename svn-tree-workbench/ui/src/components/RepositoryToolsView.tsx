import type { ComponentChildren, JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import "../repository-tools.css";
import {
  beginPreviewRequest,
  createPreviewRequestGenerations,
  invalidatePreviewRequest,
  previewRequestIsCurrent,
  type PreviewRequestChannel,
} from "../lib/request-generation";
import {
  asyncPublicationIsCurrent,
  beginAsyncPublication,
  createAsyncPublicationGate,
  disposeAsyncPublicationGate,
  finishAsyncPublication,
  syncAsyncPublicationContext,
} from "../lib/async-publication";
import { parseNonNegativeSafeInteger } from "../lib/numeric-input";
import { describeApiError } from "../api";
import { documentTranslator } from "../i18n";
import type { MessageKey } from "../i18n/types";
import { Button, Icon, IconButton, Spinner } from "./primitives";

export type RepositoryToolsTab = "branch-tag" | "merge" | "blame" | "properties" | "patch";

export interface RepositoryToolsContext {
  repositoryRoot: string;
  workingCopyRoot: string;
  scopePath: string;
  targetPath: string;
  targetUrl: string;
  revision: number;
  readOnly: boolean;
}

export interface BranchTagRequest {
  kind: "branch" | "tag";
  sourceUrl: string;
  /** "HEAD" lets the server pin the repository's newest revision in the preview. */
  sourceRevision: number | "HEAD";
  targetRelativePath: string;
  message: string;
}

export interface RepositoryOperationPreview {
  previewId: string;
  title: string;
  description: string;
  paths: string[];
  details: Array<{ label: string; value: string; tone?: "default" | "warning" | "danger" }>;
  warnings: string[];
}

export interface MergeRequest {
  targetPath: string;
  sourceUrl: string;
  startRevision: number;
  endRevision: number;
}

export interface MergePreviewPath {
  path: string;
  action: string;
  conflicted?: boolean;
}

export interface MergePreview {
  previewId?: string;
  summary: string;
  paths: MergePreviewPath[];
  warnings: string[];
}

export interface BlameRequest {
  path: string;
  startRevision: number;
  endRevision: number;
}

export interface BlameLine {
  lineNumber: number;
  revision?: number;
  author?: string;
  date?: string;
  text: string;
}

export interface BlameResult {
  path: string;
  revision: number;
  lines: BlameLine[];
  truncated?: boolean;
}

export interface PropertyEntry {
  name: string;
  value: string;
  encoding: "utf8" | "base64";
  byteLength: number;
  empty: boolean;
}

export interface PropertyListRequest {
  path: string;
}

export interface PropertySetRequest {
  path: string;
  name: string;
  value: string;
}

export interface PropertyDeleteRequest {
  path: string;
  name: string;
}

export interface PatchExportRequest {
  paths: string[];
}

export interface PatchDocument {
  name?: string;
  text: string;
  byteLength: number;
  fileCount?: number;
  rawBase64?: string;
}

export interface PatchPreviewRequest {
  workingCopyRoot: string;
  text: string;
  rawBase64?: string;
  strip: number;
}

export interface PatchPreviewFile {
  path: string;
  status: "applicable" | "skipped" | "rejected";
  detail?: string;
}

export interface PatchPreview {
  previewId?: string;
  applicable: boolean;
  summary: string;
  byteLength: number;
  sha256: string;
  files: PatchPreviewFile[];
  warnings: string[];
}

export interface PatchApplyRequest extends PatchPreviewRequest {
  previewId?: string;
}

export interface RepositoryToolsActions {
  previewBranchOrTag: (request: BranchTagRequest) => Promise<RepositoryOperationPreview>;
  runBranchOrTag: (request: BranchTagRequest, preview: RepositoryOperationPreview) => Promise<void>;
  previewMerge: (request: MergeRequest) => Promise<MergePreview>;
  runMerge: (request: MergeRequest, preview: MergePreview) => Promise<void>;
  loadBlame: (request: BlameRequest) => Promise<BlameResult>;
  loadProperties: (request: PropertyListRequest) => Promise<PropertyEntry[]>;
  previewPropertyChange: (change: PropertyChange) => Promise<RepositoryOperationPreview>;
  runPropertyChange: (change: PropertyChange, preview: RepositoryOperationPreview) => Promise<void>;
  exportPatch: (request: PatchExportRequest) => Promise<PatchDocument>;
  previewPatch: (request: PatchPreviewRequest) => Promise<PatchPreview>;
  applyPatch: (request: PatchApplyRequest, preview?: PatchPreview) => Promise<void>;
  releaseWritePreview: (previewId: string | undefined) => void;
}

export interface RepositoryToolsViewProps {
  context: RepositoryToolsContext;
  actions: RepositoryToolsActions;
  initialTab?: RepositoryToolsTab;
  busy?: boolean;
  onNotice?: (message: string, tone?: "success" | "error") => void;
  refreshKey?: number;
  onTabChange?: (tab: RepositoryToolsTab) => void;
  onDraftDirtyChange?: (dirty: boolean, draftChanged?: boolean) => void;
}

export type PropertyChange =
  | { type: "set"; request: PropertySetRequest }
  | { type: "delete"; request: PropertyDeleteRequest };

const tabs: { id: RepositoryToolsTab; label: MessageKey; icon: string }[] = [
  { id: "branch-tag", label: "repositoryTools.tabBranchTag", icon: "branch-tag" },
  { id: "merge", label: "repositoryTools.tabMerge", icon: "merge-revisions" },
  { id: "blame", label: "repositoryTools.tabBlame", icon: "account" },
  { id: "properties", label: "repositoryTools.tabProperties", icon: "properties" },
  { id: "patch", label: "repositoryTools.tabPatch", icon: "diff" },
];

const maxPatchBytes = 4 * 1024 * 1024;

function errorMessage(caught: unknown, fallback: string): string {
  const t = documentTranslator();
  // A user-entered field that fails validation has its own localized sentence;
  // everything else keeps the API-error mapping and the panel's own fallback.
  if (caught instanceof RevisionInputError) return t("repositoryTools.invalidRevision");
  return describeApiError(caught, t, fallback).message;
}

function validRevision(value: string): boolean {
  return parseNonNegativeSafeInteger(value) !== undefined;
}

/**
 * a revision field the user typed can be invalid, so the panel error
 * is a message key rather than a raw English sentence. The buttons are disabled
 * while `validRevision` is false, so this is the race where the field changed
 * between the check and the click.
 */
class RevisionInputError extends Error {
  constructor() {
    super("The revision field must contain a non-negative whole number.");
  }
}

function revisionNumber(value: string): number {
  const revision = parseNonNegativeSafeInteger(value);
  if (revision === undefined) throw new RevisionInputError();
  return revision;
}

function validRelativeRepositoryPath(value: string): boolean {
  const normalized = value.trim().replace(/\\/gu, "/");
  return Boolean(normalized) && !normalized.startsWith("/") && !normalized.split("/").some((part) => part === ".." || !part);
}

/**
 * The first field a Branch / Tag review still needs, shown beside the disabled
 * review button. Same checks, same order as the request builder.
 */
export function branchTagMissingKey(fields: { sourceUrl: string; revision: string; target: string; message: string }): MessageKey | undefined {
  if (!fields.sourceUrl.trim()) return "repositoryTools.branchNeedsSource";
  if (fields.revision.trim() !== "" && !validRevision(fields.revision)) return "repositoryTools.branchNeedsRevision";
  if (!validRelativeRepositoryPath(fields.target)) return "repositoryTools.branchNeedsTarget";
  if (!fields.message.trim()) return "repositoryTools.branchNeedsMessage";
  return undefined;
}

function displayDate(value: string | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function displayBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(chunks.join(""));
}

function base64ByteLength(value: string): number {
  return Math.floor(value.length * 3 / 4) - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
}

function repositoryContextSnapshot(context: RepositoryToolsContext): string {
  return JSON.stringify([
    context.repositoryRoot,
    context.workingCopyRoot,
    context.scopePath,
    context.targetPath,
    context.targetUrl,
    context.revision,
    context.readOnly,
  ]);
}

function ToolCallout({ tone = "info", icon, children }: {
  tone?: "info" | "warning" | "danger" | "success";
  icon: string;
  children: ComponentChildren;
}) {
  return <div class={`repository-tools__callout repository-tools__callout--${tone}`}><Icon name={icon} /><div>{children}</div></div>;
}

function ToolConfirmation({ title, detail, busy, danger = false, confirmDisabled = false, returnFocus, onCancel, onConfirm }: {
  title: string;
  detail: ComponentChildren;
  busy: boolean;
  danger?: boolean;
  confirmDisabled?: boolean;
  returnFocus?: HTMLElement | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = documentTranslator();
  const confirmationReference = useRef<HTMLElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    const activeFocus = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : undefined;
    const focusTarget = returnFocus ?? activeFocus;
    const confirmation = confirmationReference.current;
    confirmation?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => {
      const focusRemainedInside = document.activeElement instanceof Node && Boolean(confirmation?.contains(document.activeElement));
      if (restoreFocus.current || focusRemainedInside) focusTarget?.focus();
    };
  }, []);
  const cancel = () => {
    restoreFocus.current = true;
    onCancel();
  };
  const confirm = () => {
    restoreFocus.current = true;
    onConfirm();
  };
  return (
    <section ref={confirmationReference} class="repository-tools__confirmation" role="alertdialog" aria-modal="false" aria-label={title} onKeyDown={(event) => {
      if (event.key === "Escape" && !busy) {
        event.preventDefault();
        cancel();
      }
    }}>
      <Icon name={danger ? "warning" : "eye"} />
      <div class="repository-tools__confirmation-copy">
        <strong>{title}</strong>
        {detail}
      </div>
      <div class="repository-tools__confirmation-actions">
        <Button compact disabled={busy} onClick={cancel}>{t("repositoryTools.cancel")}</Button>
        <Button compact tone={danger ? "danger" : "primary"} icon="check" disabled={busy || confirmDisabled} onClick={confirm}>{busy ? t("repositoryTools.working") : t("repositoryTools.confirm")}</Button>
      </div>
    </section>
  );
}

function PanelError({ message, onDismiss }: { message?: string; onDismiss: () => void }) {
  if (!message) return null;
  const t = documentTranslator();
  return (
    <div class="repository-tools__error" role="alert">
      <Icon name="error" />
      <span>{message}</span>
      <IconButton icon="close" label={t("repositoryTools.dismissError")} onClick={onDismiss} />
    </div>
  );
}

function OperationPreviewDetails({ preview }: { preview: RepositoryOperationPreview }) {
  const t = documentTranslator();
  return (
    <>
      <dl>{preview.details.map((detail) => <div key={detail.label}><dt>{detail.label}</dt><dd>{detail.value}</dd></div>)}</dl>
      <div class="repository-tools__confirmation-paths">
        <span>{t("repositoryTools.exactPaths")}</span>
        {preview.paths.length
          ? preview.paths.map((itemPath) => <code key={itemPath}>{itemPath}</code>)
          : <small>{t("repositoryTools.noChangedPaths")}</small>}
      </div>
      {preview.warnings.map((warning) => <p class="repository-tools__warning" key={warning}><Icon name="warning" />{warning}</p>)}
    </>
  );
}

export function RepositoryToolsView({
  context,
  actions,
  initialTab = "branch-tag",
  busy = false,
  onNotice,
  refreshKey = 0,
  onTabChange,
  onDraftDirtyChange,
}: RepositoryToolsViewProps) {
  const t = documentTranslator();
  const [activeTab, setActiveTab] = useState<RepositoryToolsTab>(initialTab);
  const tabReferences = useRef<(HTMLButtonElement | null)[]>([]);
  const [pendingAction, setPendingAction] = useState<string>();
  const [errors, setErrors] = useState<Partial<Record<RepositoryToolsTab, string>>>({});
  const [announcement, setAnnouncement] = useState("");

  const [branchKind, setBranchKind] = useState<"branch" | "tag">("branch");
  const [branchSourceUrl, setBranchSourceUrl] = useState(context.targetUrl);
  // Empty means repository HEAD: the working-copy root revision lags behind
  // the user's own commits, so it must not be the silent default source.
  const [branchRevision, setBranchRevision] = useState("");
  const [branchTarget, setBranchTarget] = useState("");
  const [branchMessage, setBranchMessage] = useState("");
  const [branchReview, setBranchReview] = useState<{ request: BranchTagRequest; preview: RepositoryOperationPreview }>();

  const [mergeTarget, setMergeTarget] = useState(context.targetPath);
  const [mergeSource, setMergeSource] = useState("");
  const [mergeStart, setMergeStart] = useState(String(Math.max(0, context.revision - 1)));
  const [mergeEnd, setMergeEnd] = useState(String(context.revision));
  const [mergePreview, setMergePreview] = useState<MergePreview>();

  const [blamePath, setBlamePath] = useState("");
  const [blameStart, setBlameStart] = useState("1");
  const [blameEnd, setBlameEnd] = useState(String(context.revision));
  const [blameResult, setBlameResult] = useState<BlameResult>();

  const [propertyPath, setPropertyPath] = useState(context.targetPath);
  const [properties, setProperties] = useState<PropertyEntry[]>();
  const [selectedProperty, setSelectedProperty] = useState<string>();
  const [propertyName, setPropertyName] = useState("");
  const [propertyValue, setPropertyValue] = useState("");
  const [propertyReview, setPropertyReview] = useState<{ change: PropertyChange; preview: RepositoryOperationPreview }>();

  const [patchExportPath, setPatchExportPath] = useState(context.targetPath);
  const [patchName, setPatchName] = useState("");
  const [patchText, setPatchText] = useState("");
  const [patchRawBase64, setPatchRawBase64] = useState<string>();
  const [patchRawOnly, setPatchRawOnly] = useState(false);
  const [patchStrip, setPatchStrip] = useState("0");
  const [patchPreview, setPatchPreview] = useState<PatchPreview>();
  const [patchReview, setPatchReview] = useState<{ request: PatchApplyRequest; name: string; preview: PatchPreview }>();
  const branchReviewReference = useRef(branchReview);
  const mergePreviewReference = useRef(mergePreview);
  const propertyReviewReference = useRef(propertyReview);
  const patchPreviewReference = useRef(patchPreview);
  branchReviewReference.current = branchReview;
  mergePreviewReference.current = mergePreview;
  propertyReviewReference.current = propertyReview;
  patchPreviewReference.current = patchPreview;

  const operationBusy = busy || Boolean(pendingAction);
  const currentPatchBytes = useMemo(
    () => patchRawBase64 ? base64ByteLength(patchRawBase64) : byteLength(patchText),
    [patchRawBase64, patchText],
  );
  const selectedPropertyEntry = useMemo(() => properties?.find((property) => property.name === selectedProperty), [properties, selectedProperty]);
  const publicationContext = repositoryContextSnapshot(context);
  const previousContext = useRef(context);
  const latestContext = useRef(context);
  const previewGenerations = useRef(createPreviewRequestGenerations());
  const publicationGate = useRef(createAsyncPublicationGate(publicationContext));
  const confirmationReturnFocus = useRef<HTMLElement | null>(null);
  const acceptedBranchDraft = useRef<string>();
  const acceptedMergeDraft = useRef<string>();
  const acceptedPropertyDraft = useRef<string>();
  const patchContentRevision = useRef(0);
  const acceptedPatchContentRevision = useRef(0);
  const acceptedPatchStrip = useRef("0");
  latestContext.current = context;
  syncAsyncPublicationContext(publicationGate.current, publicationContext);

  const branchDraftSignature = JSON.stringify([
    branchSourceUrl.trim(),
    branchRevision.trim(),
    branchTarget.trim(),
    branchMessage.trim(),
  ]);
  const defaultBranchDraftSignature = JSON.stringify([
    previousContext.current.targetUrl.trim(),
    "",
    "",
    "",
  ]);
  const mergeDraftSignature = JSON.stringify([
    mergeTarget.trim(),
    mergeSource.trim(),
    mergeStart.trim(),
    mergeEnd.trim(),
  ]);
  const defaultMergeDraftSignature = JSON.stringify([
    previousContext.current.targetPath.trim(),
    "",
    String(Math.max(0, previousContext.current.revision - 1)),
    String(previousContext.current.revision),
  ]);
  const propertyDraftSignature = JSON.stringify([
    selectedProperty ?? "",
    propertyName,
    propertyValue,
  ]);
  const protectedDraftIdentity = JSON.stringify([
    ["branch", branchKind, branchSourceUrl, branchRevision, branchTarget, branchMessage],
    ["merge", mergeTarget, mergeSource, mergeStart, mergeEnd],
    ["property", selectedProperty ?? "", propertyName, propertyValue],
    ["patch", patchContentRevision.current, patchStrip],
  ]);
  const previousProtectedDraftIdentity = useRef(protectedDraftIdentity);
  const propertyEditorMatchesSelection = selectedPropertyEntry?.encoding === "base64"
    ? propertyName === selectedPropertyEntry.name && propertyValue === ""
    : Boolean(
        selectedPropertyEntry
        && propertyName === selectedPropertyEntry.name
        && propertyValue === selectedPropertyEntry.value
      );
  const propertyEditorEmpty = !selectedProperty && !propertyName.trim() && !propertyValue;
  const draftDirty = (
    branchDraftSignature !== defaultBranchDraftSignature
    && branchDraftSignature !== acceptedBranchDraft.current
  ) || (
    mergeDraftSignature !== defaultMergeDraftSignature
    && mergeDraftSignature !== acceptedMergeDraft.current
  ) || (
    Boolean(propertyReview)
    || (
      !propertyEditorMatchesSelection
      && !propertyEditorEmpty
      && propertyDraftSignature !== acceptedPropertyDraft.current
    )
  ) || (
    Boolean(patchText || patchRawBase64)
    && (
      patchContentRevision.current !== acceptedPatchContentRevision.current
      || patchStrip !== acceptedPatchStrip.current
    )
  );

  useEffect(() => {
    const draftChanged = previousProtectedDraftIdentity.current !== protectedDraftIdentity;
    previousProtectedDraftIdentity.current = protectedDraftIdentity;
    onDraftDirtyChange?.(draftDirty, draftChanged);
  }, [draftDirty, onDraftDirtyChange, protectedDraftIdentity]);

  useEffect(() => () => onDraftDirtyChange?.(false), [onDraftDirtyChange]);
  useEffect(
    () => () => disposeAsyncPublicationGate(publicationGate.current),
    [],
  );

  const rememberConfirmationOrigin = () => {
    confirmationReturnFocus.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null;
  };

  const previewStillCurrent = (ticket: ReturnType<typeof beginPreviewRequest>) => previewRequestIsCurrent(
    previewGenerations.current,
    ticket,
    repositoryContextSnapshot(latestContext.current),
  );
  const releasePreviews = (...previewIds: Array<string | undefined>) => {
    actions.releaseWritePreview(undefined);
    for (const previewId of new Set(previewIds.filter((value): value is string => Boolean(value)))) {
      actions.releaseWritePreview(previewId);
    }
  };
  const invalidateReview = (channel: PreviewRequestChannel) => {
    invalidatePreviewRequest(previewGenerations.current, channel);
    if (channel === "branch") {
      releasePreviews(branchReviewReference.current?.preview.previewId);
      branchReviewReference.current = undefined;
      setBranchReview(undefined);
    }
    if (channel === "merge") {
      releasePreviews(mergePreviewReference.current?.previewId);
      mergePreviewReference.current = undefined;
      setMergePreview(undefined);
    }
    if (channel === "property") {
      releasePreviews(propertyReviewReference.current?.preview.previewId);
      propertyReviewReference.current = undefined;
      setPropertyReview(undefined);
    }
    if (channel === "patch") {
      releasePreviews(patchPreviewReference.current?.previewId);
      patchPreviewReference.current = undefined;
      setPatchPreview(undefined);
      setPatchReview(undefined);
    }
  };

  useEffect(() => () => {
    releasePreviews(
      branchReviewReference.current?.preview.previewId,
      mergePreviewReference.current?.previewId,
      propertyReviewReference.current?.preview.previewId,
      patchPreviewReference.current?.previewId,
    );
  }, [actions]);

  useEffect(() => {
    if (activeTab === initialTab) return;
    if (activeTab === "branch-tag") invalidateReview("branch");
    if (activeTab === "merge") invalidateReview("merge");
    if (activeTab === "properties") invalidateReview("property");
    if (activeTab === "patch") invalidateReview("patch");
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const previous = previousContext.current;
    setBranchSourceUrl((current) => current === previous.targetUrl ? context.targetUrl : current);
    setMergeTarget((current) => current === previous.targetPath ? context.targetPath : current);
    setMergeStart((current) => current === String(Math.max(0, previous.revision - 1))
      ? String(Math.max(0, context.revision - 1))
      : current);
    setMergeEnd((current) => current === String(previous.revision) ? String(context.revision) : current);
    setBlameEnd((current) => current === String(previous.revision) ? String(context.revision) : current);
    setPropertyPath((current) => current === previous.targetPath ? context.targetPath : current);
    setPatchExportPath((current) => current === previous.targetPath ? context.targetPath : current);
    if (
      previous.repositoryRoot !== context.repositoryRoot ||
      previous.workingCopyRoot !== context.workingCopyRoot ||
      previous.scopePath !== context.scopePath ||
      previous.targetPath !== context.targetPath ||
      previous.targetUrl !== context.targetUrl ||
      previous.revision !== context.revision ||
      previous.readOnly !== context.readOnly
    ) {
      invalidatePreviewRequest(previewGenerations.current);
      invalidateReview("branch");
      invalidateReview("merge");
      invalidateReview("property");
      invalidateReview("patch");
      setPendingAction(undefined);
    }
    previousContext.current = context;
  }, [context.readOnly, context.repositoryRoot, context.revision, context.scopePath, context.targetPath, context.targetUrl, context.workingCopyRoot]);

  const report = (message: string, tone: "success" | "error" = "success") => {
    setAnnouncement(message);
    onNotice?.(message, tone);
  };

  const setPanelError = (tab: RepositoryToolsTab, caught?: unknown, fallback = t("repositoryTools.operationFailed")) => {
    setErrors((current) => ({ ...current, [tab]: caught === undefined ? undefined : errorMessage(caught, fallback) }));
  };

  const setTab = (tab: RepositoryToolsTab, focus = false) => {
    if (tab !== activeTab) {
      if (activeTab === "branch-tag") invalidateReview("branch");
      if (activeTab === "merge") invalidateReview("merge");
      if (activeTab === "properties") invalidateReview("property");
      if (activeTab === "patch") invalidateReview("patch");
    }
    setActiveTab(tab);
    onTabChange?.(tab);
    if (focus) requestAnimationFrame(() => tabReferences.current[tabs.findIndex((item) => item.id === tab)]?.focus());
  };

  const handleTabKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | undefined;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (index + 1) % tabs.length;
    if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = (index - 1 + tabs.length) % tabs.length;
    if (event.key === "Home") nextIndex = 0;
    if (event.key === "End") nextIndex = tabs.length - 1;
    if (nextIndex === undefined) return;
    event.preventDefault();
    setTab(tabs[nextIndex]!.id, true);
  };

  const branchRequest = (): BranchTagRequest | undefined => {
    if (branchTagMissingKey({ sourceUrl: branchSourceUrl, revision: branchRevision, target: branchTarget, message: branchMessage })) return undefined;
    return {
      kind: branchKind,
      sourceUrl: branchSourceUrl.trim(),
      sourceRevision: branchRevision.trim() === "" ? "HEAD" : revisionNumber(branchRevision),
      targetRelativePath: branchTarget.trim().replace(/\\/gu, "/"),
      message: branchMessage.trim(),
    };
  };

  const branchHintKey = operationBusy || context.readOnly
    ? undefined
    : branchTagMissingKey({ sourceUrl: branchSourceUrl, revision: branchRevision, target: branchTarget, message: branchMessage });

  const previewBranch = async () => {
    const request = branchRequest();
    if (!request || context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    rememberConfirmationOrigin();
    invalidateReview("branch");
    const ticket = beginPreviewRequest(previewGenerations.current, "branch", repositoryContextSnapshot(context));
    setPendingAction("branch-preview");
    setPanelError("branch-tag");
    try {
      const preview = await actions.previewBranchOrTag(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      if (!previewStillCurrent(ticket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      branchReviewReference.current = { request, preview };
      setBranchReview({ request, preview });
      report(t(request.kind === "branch" ? "repositoryTools.branchPreviewReady" : "repositoryTools.tagPreviewReady"));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      if (!previewStillCurrent(ticket)) return;
      setPanelError("branch-tag", caught, t(request.kind === "branch" ? "repositoryTools.branchPreviewFailed" : "repositoryTools.tagPreviewFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const submitBranch = async () => {
    if (!branchReview || context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction("branch-tag");
    setPanelError("branch-tag");
    try {
      await actions.runBranchOrTag(branchReview.request, branchReview.preview);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      report(t(branchReview.request.kind === "branch" ? "repositoryTools.branchStarted" : "repositoryTools.tagStarted"));
      branchReviewReference.current = undefined;
      setBranchReview(undefined);
      setBranchTarget("");
      setBranchMessage("");
      acceptedBranchDraft.current = JSON.stringify([
        branchSourceUrl.trim(),
        branchRevision.trim(),
        "",
        "",
      ]);
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      invalidateReview("branch");
      setPanelError("branch-tag", caught, t(branchReview.request.kind === "branch" ? "repositoryTools.branchCreateFailed" : "repositoryTools.tagCreateFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const invalidateMerge = () => invalidateReview("merge");
  const mergeRequest = (): MergeRequest | undefined => {
    if (!mergeTarget.trim() || !mergeSource.trim() || !validRevision(mergeStart) || !validRevision(mergeEnd)) return undefined;
    return {
      targetPath: mergeTarget.trim(),
      sourceUrl: mergeSource.trim(),
      startRevision: revisionNumber(mergeStart),
      endRevision: revisionNumber(mergeEnd),
    };
  };

  const previewMerge = async () => {
    const request = mergeRequest();
    if (!request) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    invalidateReview("merge");
    const ticket = beginPreviewRequest(previewGenerations.current, "merge", repositoryContextSnapshot(context));
    setPendingAction("merge-preview");
    setPanelError("merge");
    try {
      const preview = await actions.previewMerge(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      if (!previewStillCurrent(ticket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      mergePreviewReference.current = preview;
      setMergePreview(preview);
      report(t("repositoryTools.mergeDryRunDone"));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      if (!previewStillCurrent(ticket)) return;
      setPanelError("merge", caught, t("repositoryTools.mergePreviewFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const runMerge = async () => {
    const request = mergeRequest();
    if (!request || !mergePreview || context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction("merge-run");
    setPanelError("merge");
    try {
      await actions.runMerge(request, mergePreview);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      report(t("repositoryTools.mergeStarted"));
      mergePreviewReference.current = undefined;
      setMergePreview(undefined);
      acceptedMergeDraft.current = mergeDraftSignature;
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      invalidateReview("merge");
      setPanelError("merge", caught, t("repositoryTools.mergeStartFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const loadBlame = async () => {
    if (!blamePath.trim() || !validRevision(blameStart) || !validRevision(blameEnd)) return;
    const request = {
      path: blamePath.trim(),
      startRevision: revisionNumber(blameStart),
      endRevision: revisionNumber(blameEnd),
    };
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction("blame-load");
    setPanelError("blame");
    setBlameResult(undefined);
    try {
      const next = await actions.loadBlame(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setBlameResult(next);
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setPanelError("blame", caught, t("repositoryTools.blameFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const loadProperties = async () => {
    if (!propertyPath.trim()) return;
    const request = { path: propertyPath.trim() };
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    invalidateReview("property");
    setPendingAction("properties-load");
    setPanelError("properties");
    try {
      const next = await actions.loadProperties(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setProperties(next);
      setSelectedProperty((current) => next.some((item) => item.name === current) ? current : undefined);
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setPanelError("properties", caught, t("repositoryTools.propertiesFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const observedRefreshKey = useRef(refreshKey);
  useEffect(() => {
    if (observedRefreshKey.current === refreshKey) return;
    if (properties === undefined || !propertyPath.trim()) {
      observedRefreshKey.current = refreshKey;
      return;
    }
    if (operationBusy) return;
    observedRefreshKey.current = refreshKey;
    void loadProperties();
  }, [operationBusy, properties, propertyPath, refreshKey]);

  const previewPropertyChange = async (change: PropertyChange) => {
    if (context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    rememberConfirmationOrigin();
    const pending = `property-${change.type}-preview`;
    invalidateReview("property");
    const ticket = beginPreviewRequest(previewGenerations.current, "property", repositoryContextSnapshot(context));
    setPendingAction(pending);
    setPanelError("properties");
    try {
      const preview = await actions.previewPropertyChange(change);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      if (!previewStillCurrent(ticket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      propertyReviewReference.current = { change, preview };
      setPropertyReview({ change, preview });
      report(t("repositoryTools.propertyPreviewReady", { name: change.request.name }));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      if (!previewStillCurrent(ticket)) return;
      setPanelError("properties", caught, t("repositoryTools.propertyPreviewFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const confirmPropertyChange = async () => {
    if (!propertyReview || context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction(`property-${propertyReview.change.type}`);
    setPanelError("properties");
    try {
      await actions.runPropertyChange(propertyReview.change, propertyReview.preview);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      report(t("repositoryTools.propertyChangeStarted", { name: propertyReview.change.request.name }));
      const completedChange = propertyReview.change;
      propertyReviewReference.current = undefined;
      setPropertyReview(undefined);
      if (completedChange.type === "delete") {
        setSelectedProperty(undefined);
        setPropertyName("");
        setPropertyValue("");
        acceptedPropertyDraft.current = JSON.stringify(["", "", ""]);
      } else {
        acceptedPropertyDraft.current = propertyDraftSignature;
      }
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      invalidateReview("property");
      setPanelError("properties", caught, t("repositoryTools.propertyChangeFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const exportPatch = async () => {
    if (!patchExportPath.trim()) return;
    const request = { paths: [patchExportPath.trim()] };
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    invalidateReview("patch");
    setPendingAction("patch-export");
    setPanelError("patch");
    try {
      const document = await actions.exportPatch(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      const name = document.name ?? "working-copy.patch";
      patchContentRevision.current += 1;
      setPatchName(name);
      setPatchText(document.text);
      setPatchRawBase64(document.rawBase64);
      setPatchRawOnly(false);
      report(document.fileCount === undefined ? t("repositoryTools.patchExported", { name }) : t("repositoryTools.patchExportedCount", { count: document.fileCount, name }));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setPanelError("patch", caught, t("repositoryTools.patchExportFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const loadPatchFile = async (event: JSX.TargetedEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    invalidateReview("patch");
    if (file.size > maxPatchBytes) {
      setPanelError("patch", new Error(t("repositoryTools.patchFileTooLarge", { size: displayBytes(maxPatchBytes) })));
      return;
    }
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction("patch-file");
    setPanelError("patch");
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      let text = "";
      let rawOnly = false;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        rawOnly = true;
      }
      patchContentRevision.current += 1;
      setPatchName(file.name);
      setPatchText(text);
      setPatchRawBase64(bytesToBase64(bytes));
      setPatchRawOnly(rawOnly);
      report(rawOnly
        ? t("repositoryTools.patchLoadedRaw", { name: file.name })
        : t("repositoryTools.patchLoaded", { name: file.name }));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      setPanelError("patch", caught, t("repositoryTools.patchReadFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const patchRequest = (): PatchPreviewRequest | undefined => {
    const strip = parseNonNegativeSafeInteger(patchStrip);
    if (
      !context.scopePath.trim() ||
      (!patchText && !patchRawBase64) ||
      currentPatchBytes > maxPatchBytes ||
      strip === undefined ||
      strip > 100
    ) return undefined;
    return {
      workingCopyRoot: context.scopePath,
      text: patchText,
      ...(patchRawBase64 ? { rawBase64: patchRawBase64 } : {}),
      strip,
    };
  };

  const downloadPatch = () => {
    if (!patchText && !patchRawBase64) return;
    const bytes = patchRawBase64
      ? Uint8Array.from(atob(patchRawBase64), (character) => character.charCodeAt(0))
      : new TextEncoder().encode(patchText);
    const url = URL.createObjectURL(new Blob([bytes], { type: "text/x-diff" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = patchName || "working-copy.patch";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    report(t("repositoryTools.patchSaved", { name: link.download }));
  };

  const previewPatch = async () => {
    const request = patchRequest();
    if (!request) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    invalidateReview("patch");
    const ticket = beginPreviewRequest(previewGenerations.current, "patch", repositoryContextSnapshot(context));
    setPendingAction("patch-preview");
    setPanelError("patch");
    try {
      const preview = await actions.previewPatch(request);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      if (!previewStillCurrent(ticket)) {
        actions.releaseWritePreview(preview.previewId);
        return;
      }
      patchPreviewReference.current = preview;
      setPatchPreview(preview);
      report(t("repositoryTools.patchDryRunDone"));
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      if (!previewStillCurrent(ticket)) return;
      setPanelError("patch", caught, t("repositoryTools.patchPreviewFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  const applyPatch = async () => {
    if (!patchReview || context.readOnly) return;
    const publicationTicket = beginAsyncPublication(publicationGate.current);
    if (!publicationTicket) return;
    setPendingAction("patch-apply");
    setPanelError("patch");
    try {
      await actions.applyPatch(patchReview.request, patchReview.preview);
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      report(t("repositoryTools.patchApplyStarted"));
      patchPreviewReference.current = undefined;
      setPatchReview(undefined);
      setPatchPreview(undefined);
      acceptedPatchContentRevision.current = patchContentRevision.current;
      acceptedPatchStrip.current = patchStrip;
    } catch (caught) {
      if (!asyncPublicationIsCurrent(publicationGate.current, publicationTicket)) return;
      invalidateReview("patch");
      setPanelError("patch", caught, t("repositoryTools.patchApplyFailed"));
    } finally {
      if (finishAsyncPublication(publicationGate.current, publicationTicket)) setPendingAction(undefined);
    }
  };

  return (
    <div class="repository-tools">
      <header class="panel-header repository-tools__header">
        <div class="panel-header__title">
          <span>{t("repositoryTools.title")}</span>
          <span class="panel-header__path" title={context.targetPath}>{context.targetPath || context.workingCopyRoot}</span>
        </div>
        <span class={`repository-tools__mode${context.readOnly ? " repository-tools__mode--readonly" : ""}`}><Icon name={context.readOnly ? "lock" : "verified"} />{context.readOnly ? t("repositoryTools.readOnly") : t("repositoryTools.workingCopyRevision", { revision: context.revision })}</span>
      </header>

      <div class="repository-tools__tabs" role="tablist" aria-label={t("repositoryTools.title")}>
        {tabs.map((tab, index) => (
          <button
            ref={(element) => { tabReferences.current[index] = element; }}
            key={tab.id}
            id={`repository-tool-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-label={t(tab.label)}
            title={t(tab.label)}
            tabIndex={activeTab === tab.id ? 0 : -1}
            aria-selected={activeTab === tab.id}
            aria-controls={`repository-tool-panel-${tab.id}`}
            onClick={() => setTab(tab.id)}
            onKeyDown={(event) => handleTabKeyDown(event, index)}
          >
            <Icon name={tab.icon} />
            <span>{t(tab.label)}</span>
          </button>
        ))}
      </div>

      <div class="repository-tools__panels">
        <section id="repository-tool-panel-branch-tag" role="tabpanel" aria-labelledby="repository-tool-tab-branch-tag" hidden={activeTab !== "branch-tag"} class="repository-tools__panel">
          <div class="repository-tools__panel-heading">
            <div><h2>{t("repositoryTools.branchHeading")}</h2></div>
            <div class="repository-tools__segmented" aria-label={t("repositoryTools.copyType")}>
              <button type="button" aria-pressed={branchKind === "branch"} onClick={() => { setBranchKind("branch"); invalidateReview("branch"); }}>{t("repositoryTools.branch")}</button>
              <button type="button" aria-pressed={branchKind === "tag"} onClick={() => { setBranchKind("tag"); invalidateReview("branch"); }}>{t("repositoryTools.tag")}</button>
            </div>
          </div>
          <PanelError message={errors["branch-tag"]} onDismiss={() => setPanelError("branch-tag")} />
          {context.readOnly ? <ToolCallout tone="warning" icon="lock">{t("repositoryTools.branchReadOnly")}</ToolCallout> : null}
          <form class="repository-tools__form repository-tools__form--branch" onSubmit={(event) => { event.preventDefault(); void previewBranch(); }}>
            <label class="repository-tools__field repository-tools__field--wide"><span>{t("repositoryTools.sourceUrl")}</span><input value={branchSourceUrl} spellcheck={false} disabled={operationBusy} onInput={(event) => { setBranchSourceUrl(event.currentTarget.value); invalidateReview("branch"); }} /></label>
            <label class="repository-tools__field"><span>{t("repositoryTools.sourceRevision")}</span><input type="number" min="0" inputMode="numeric" placeholder="HEAD" title={t("repositoryTools.sourceRevisionHint")} aria-description={t("repositoryTools.sourceRevisionHint")} data-testid="branch-source-revision" value={branchRevision} disabled={operationBusy} onInput={(event) => { setBranchRevision(event.currentTarget.value); invalidateReview("branch"); }} /></label>
            <label class="repository-tools__field"><span>{t("repositoryTools.targetPath")}</span><input value={branchTarget} placeholder={branchKind === "branch" ? "branches/feature-name" : "tags/release-name"} spellcheck={false} disabled={operationBusy} aria-invalid={Boolean(branchTarget) && !validRelativeRepositoryPath(branchTarget)} onInput={(event) => { setBranchTarget(event.currentTarget.value); invalidateReview("branch"); }} /><small>{t("repositoryTools.relativeTo", { root: context.repositoryRoot })}</small></label>
            <label class="repository-tools__field repository-tools__field--wide"><span>{t("repositoryTools.logMessage")}</span><textarea rows={3} value={branchMessage} placeholder={t(branchKind === "branch" ? "repositoryTools.branchMessagePlaceholder" : "repositoryTools.tagMessagePlaceholder")} disabled={operationBusy} onInput={(event) => { setBranchMessage(event.currentTarget.value); invalidateReview("branch"); }} /></label>
            <div class="repository-tools__form-actions repository-tools__field--wide">{branchHintKey ? <span id="repository-tools-branch-hint" class="repository-tools__action-hint" data-testid="branch-review-hint">{t(branchHintKey)}</span> : null}<Button tone="primary" icon="eye" aria-describedby={branchHintKey ? "repository-tools-branch-hint" : undefined} disabled={operationBusy || context.readOnly || !branchRequest()}>{pendingAction === "branch-preview" ? t("repositoryTools.preparingPreview") : t(branchKind === "branch" ? "repositoryTools.reviewBranch" : "repositoryTools.reviewTag")}</Button></div>
          </form>
          {branchReview ? <ToolConfirmation title={branchReview.preview.title} busy={operationBusy} confirmDisabled={context.readOnly} returnFocus={confirmationReturnFocus.current} onCancel={() => invalidateReview("branch")} onConfirm={() => void submitBranch()} detail={<OperationPreviewDetails preview={branchReview.preview} />} /> : null}
        </section>

        <section id="repository-tool-panel-merge" role="tabpanel" aria-labelledby="repository-tool-tab-merge" hidden={activeTab !== "merge"} class="repository-tools__panel">
          <div class="repository-tools__panel-heading"><div><h2>{t("repositoryTools.mergeHeading")}</h2></div></div>
          <PanelError message={errors.merge} onDismiss={() => setPanelError("merge")} />
          {context.readOnly ? <ToolCallout tone="warning" icon="lock">{t("repositoryTools.mergeReadOnly")}</ToolCallout> : null}
          <div class="repository-tools__form">
            <label class="repository-tools__field repository-tools__field--wide"><span>{t("repositoryTools.mergeTarget")}</span><input value={mergeTarget} spellcheck={false} disabled={operationBusy} onInput={(event) => { setMergeTarget(event.currentTarget.value); invalidateMerge(); }} /></label>
            <label class="repository-tools__field repository-tools__field--wide"><span>{t("repositoryTools.sourceUrl")}</span><input value={mergeSource} spellcheck={false} placeholder={`${context.repositoryRoot}/branches/example`} disabled={operationBusy} onInput={(event) => { setMergeSource(event.currentTarget.value); invalidateMerge(); }} /></label>
            <div class="repository-tools__field"><span>{t("repositoryTools.revisionRange")}</span><div class="repository-tools__range"><input aria-label={t("repositoryTools.mergeStart")} type="number" min="0" value={mergeStart} disabled={operationBusy} onInput={(event) => { setMergeStart(event.currentTarget.value); invalidateMerge(); }} /><Icon name="arrow-right" /><input aria-label={t("repositoryTools.mergeEnd")} type="number" min="0" value={mergeEnd} disabled={operationBusy} onInput={(event) => { setMergeEnd(event.currentTarget.value); invalidateMerge(); }} /></div></div>
            <div class="repository-tools__form-actions repository-tools__field--wide"><Button icon="beaker" disabled={operationBusy || context.readOnly || !mergeRequest()} onClick={() => void previewMerge()}>{pendingAction === "merge-preview" ? t("repositoryTools.runningDryRun") : t("repositoryTools.runDryRun")}</Button></div>
          </div>
          {pendingAction === "merge-preview" ? <div class="repository-tools__loading"><Spinner label={t("repositoryTools.calculatingMerge")} /></div> : mergePreview ? (
            <section class="repository-tools__preview" aria-label={t("repositoryTools.mergePreviewLabel")}>
              <header><div><strong>{t("repositoryTools.dryRunPreview")}</strong><span>{mergePreview.summary}</span></div><span class={`repository-tools__preview-status${mergePreview.warnings.length ? " repository-tools__preview-status--warning" : ""}`}><Icon name={mergePreview.warnings.length ? "warning" : "pass-filled"} />{t("repositoryTools.pathCount", { count: mergePreview.paths.length })}</span></header>
              {mergePreview.warnings.map((warning) => <ToolCallout key={warning} tone="warning" icon="warning">{warning}</ToolCallout>)}
              {mergePreview.paths.length ? <div class="repository-tools__preview-list">{mergePreview.paths.map((item) => <div key={`${item.action}-${item.path}`}><span class={`repository-tools__path-action${item.conflicted ? " repository-tools__path-action--conflicted" : ""}`}>{item.action}</span><span title={item.path}>{item.path}</span>{item.conflicted ? <Icon name="warning" /> : null}</div>)}</div> : <div class="repository-tools__empty"><Icon name="check" /><span>{t("repositoryTools.mergeNoChanges")}</span></div>}
              <footer><span>{t("repositoryTools.mergeInvalidated")}</span><Button tone="primary" icon="merge-revisions" disabled={operationBusy || context.readOnly} onClick={() => void runMerge()}>{pendingAction === "merge-run" ? t("repositoryTools.merging") : t("repositoryTools.applyMerge")}</Button></footer>
            </section>
          ) : <div class="repository-tools__empty"><Icon name="beaker" /><span>{t("repositoryTools.mergeEmpty")}</span></div>}
        </section>

        <section id="repository-tool-panel-blame" role="tabpanel" aria-labelledby="repository-tool-tab-blame" hidden={activeTab !== "blame"} class="repository-tools__panel repository-tools__panel--flush">
          <div class="repository-tools__panel-heading"><div><h2>{t("repositoryTools.blameHeading")}</h2></div></div>
          <PanelError message={errors.blame} onDismiss={() => setPanelError("blame")} />
          <div class="repository-tools__commandbar">
            <label class="repository-tools__inline-field repository-tools__inline-field--grow"><span>{t("repositoryTools.filePath")}</span><input value={blamePath} placeholder="relative/path/to/file.txt" disabled={operationBusy} spellcheck={false} onInput={(event) => setBlamePath(event.currentTarget.value)} /></label>
            <label class="repository-tools__inline-field"><span>{t("repositoryTools.from")}</span><input class="repository-tools__revision-input" aria-label={t("repositoryTools.blameStart")} type="number" min="0" value={blameStart} disabled={operationBusy} onInput={(event) => setBlameStart(event.currentTarget.value)} /></label>
            <label class="repository-tools__inline-field"><span>{t("repositoryTools.to")}</span><input class="repository-tools__revision-input" aria-label={t("repositoryTools.blameEnd")} type="number" min="0" value={blameEnd} disabled={operationBusy} onInput={(event) => setBlameEnd(event.currentTarget.value)} /></label>
            <Button compact icon="history" disabled={operationBusy || !blamePath.trim() || !validRevision(blameStart) || !validRevision(blameEnd)} onClick={() => void loadBlame()}>{t("repositoryTools.load")}</Button>
          </div>
          {pendingAction === "blame-load" ? <div class="repository-tools__loading repository-tools__loading--fill"><Spinner label={t("repositoryTools.loadingBlame")} /></div> : blameResult ? (
            <div class="repository-tools__blame">
              <div class="repository-tools__blame-meta"><span title={blameResult.path}>{blameResult.path}</span><strong>{t("repositoryTools.atRevision", { revision: blameResult.revision })}</strong>{blameResult.truncated ? <span class="repository-tools__warning"><Icon name="warning" />{t("repositoryTools.resultTruncated")}</span> : null}</div>
              {blameResult.lines.length ? <div class="repository-tools__table-scroll"><table><thead><tr><th scope="col">{t("repositoryTools.line")}</th><th scope="col">{t("repositoryTools.revision")}</th><th scope="col">{t("repositoryTools.author")}</th><th scope="col">{t("repositoryTools.date")}</th><th scope="col">{t("repositoryTools.text")}</th></tr></thead><tbody>{blameResult.lines.map((line) => <tr key={`${line.lineNumber}-${line.revision ?? "local"}`}><th scope="row">{line.lineNumber}</th><td>{line.revision === undefined ? "—" : `r${line.revision}`}</td><td title={line.author}>{line.author || "—"}</td><td title={line.date}>{displayDate(line.date)}</td><td><code>{line.text || "\u00a0"}</code></td></tr>)}</tbody></table></div> : <div class="repository-tools__empty repository-tools__empty--fill"><Icon name="file" /><span>{t("repositoryTools.blameNoLines")}</span></div>}
            </div>
          ) : <div class="repository-tools__empty repository-tools__empty--fill"><Icon name="account" /><span>{t("repositoryTools.blameEmpty")}</span></div>}
        </section>

        <section id="repository-tool-panel-properties" role="tabpanel" aria-labelledby="repository-tool-tab-properties" hidden={activeTab !== "properties"} class="repository-tools__panel repository-tools__panel--flush">
          <div class="repository-tools__panel-heading"><div><h2>{t("repositoryTools.propertiesHeading")}</h2></div></div>
          <PanelError message={errors.properties} onDismiss={() => setPanelError("properties")} />
          {context.readOnly ? <ToolCallout tone="warning" icon="lock">{t("repositoryTools.propertiesReadOnly")}</ToolCallout> : null}
          <div class="repository-tools__commandbar">
            <label class="repository-tools__inline-field repository-tools__inline-field--grow"><span>{t("repositoryTools.target")}</span><input value={propertyPath} disabled={operationBusy} spellcheck={false} onInput={(event) => { setPropertyPath(event.currentTarget.value); setProperties(undefined); setSelectedProperty(undefined); invalidateReview("property"); }} /></label>
            <Button compact icon="refresh" disabled={operationBusy || !propertyPath.trim()} onClick={() => void loadProperties()}>{pendingAction === "properties-load" ? t("repositoryTools.loading") : t("repositoryTools.refresh")}</Button>
          </div>
          <div class="repository-tools__properties-layout">
            <section class="repository-tools__property-list" aria-label={t("repositoryTools.propertyList")}>
              <header><span>{t("repositoryTools.name")}</span><span>{t("repositoryTools.value")}</span><span>{t("repositoryTools.encoding")}</span><span aria-hidden="true" /></header>
              {pendingAction === "properties-load" ? <div class="repository-tools__loading"><Spinner label={t("repositoryTools.loadingProperties")} /></div> : properties?.length ? properties.map((property) => (
                <div class={`repository-tools__property-row${selectedProperty === property.name ? " repository-tools__property-row--selected" : ""}`} key={property.name}>
                  <button type="button" aria-pressed={selectedProperty === property.name} onClick={() => { setSelectedProperty(property.name); setPropertyName(property.name); setPropertyValue(property.encoding === "base64" ? "" : property.value); invalidateReview("property"); }}>
                    <span title={property.name}>{property.name}</span><code title={property.encoding === "base64" ? t("repositoryTools.base64Value") : property.value}>{property.encoding === "base64" ? t("repositoryTools.binaryValue", { size: displayBytes(property.byteLength) }) : property.empty ? t("repositoryTools.emptyValue") : property.value}</code><span>{property.encoding === "base64" ? "Base64" : t("repositoryTools.textEncoding")}</span>
                  </button>
                  <IconButton icon="trash" label={t("repositoryTools.deleteProperty", { name: property.name })} disabled={operationBusy || context.readOnly} onClick={() => void previewPropertyChange({ type: "delete", request: { path: propertyPath.trim(), name: property.name } })} />
                </div>
              )) : properties ? <div class="repository-tools__empty"><Icon name="properties" /><span>{t("repositoryTools.noProperties")}</span></div> : <div class="repository-tools__empty"><Icon name="refresh" /><span>{t("repositoryTools.refreshToLoad")}</span></div>}
            </section>
            <form class="repository-tools__property-editor" onSubmit={(event) => { event.preventDefault(); if (propertyPath.trim() && propertyName.trim()) void previewPropertyChange({ type: "set", request: { path: propertyPath.trim(), name: propertyName.trim(), value: propertyValue } }); }}>
              <header><strong>{selectedProperty ? t("repositoryTools.editProperty") : t("repositoryTools.setProperty")}</strong>{selectedProperty ? <button type="button" onClick={() => { setSelectedProperty(undefined); setPropertyName(""); setPropertyValue(""); invalidateReview("property"); }}>{t("repositoryTools.clearSelection")}</button> : null}</header>
              <label class="repository-tools__field"><span>{t("repositoryTools.name")}</span><input value={propertyName} spellcheck={false} placeholder="svn:property-name" disabled={operationBusy || context.readOnly} onInput={(event) => { setPropertyName(event.currentTarget.value); setSelectedProperty(undefined); invalidateReview("property"); }} /></label>
              <label class="repository-tools__field repository-tools__field--grow"><span>{t("repositoryTools.value")}</span><textarea value={propertyValue} spellcheck={false} placeholder={t("repositoryTools.propertyValuePlaceholder")} disabled={operationBusy || context.readOnly} onInput={(event) => { setPropertyValue(event.currentTarget.value); invalidateReview("property"); }} /></label>
              {selectedPropertyEntry?.encoding === "base64" ? <small class="repository-tools__warning"><Icon name="warning" />{t("repositoryTools.base64NotEditable")}</small> : null}
              <Button tone="primary" icon="save" disabled={operationBusy || context.readOnly || selectedPropertyEntry?.encoding === "base64" || !propertyPath.trim() || !propertyName.trim()}>{selectedProperty ? t("repositoryTools.reviewUpdate") : t("repositoryTools.reviewSet")}</Button>
            </form>
          </div>
          {propertyReview ? <ToolConfirmation danger={propertyReview.change.type === "delete"} title={propertyReview.preview.title} busy={operationBusy} confirmDisabled={context.readOnly} returnFocus={confirmationReturnFocus.current} onCancel={() => invalidateReview("property")} onConfirm={() => void confirmPropertyChange()} detail={<OperationPreviewDetails preview={propertyReview.preview} />} /> : null}
        </section>

        <section id="repository-tool-panel-patch" role="tabpanel" aria-labelledby="repository-tool-tab-patch" hidden={activeTab !== "patch"} class="repository-tools__panel repository-tools__panel--flush">
          <div class="repository-tools__panel-heading"><div><h2>{t("repositoryTools.patchHeading")}</h2></div></div>
          <PanelError message={errors.patch} onDismiss={() => setPanelError("patch")} />
          {context.readOnly ? <ToolCallout tone="warning" icon="lock">{t("repositoryTools.patchReadOnly")}</ToolCallout> : null}
          <div class="repository-tools__patch-layout">
            <aside class="repository-tools__patch-controls">
              <section><header><strong>{t("repositoryTools.exportChanges")}</strong></header><label class="repository-tools__field"><span>{t("repositoryTools.scope")}</span><input value={patchExportPath} spellcheck={false} disabled={operationBusy} onInput={(event) => setPatchExportPath(event.currentTarget.value)} /></label><Button compact icon="export" disabled={operationBusy || !patchExportPath.trim()} onClick={() => void exportPatch()}>{pendingAction === "patch-export" ? t("repositoryTools.loading") : t("repositoryTools.loadIntoEditor")}</Button></section>
              <section><header><strong>{t("repositoryTools.openPatchFile")}</strong></header><label class="repository-tools__file-input"><Icon name="folder-opened" /><span>{t("repositoryTools.choosePatch")}</span><input type="file" accept=".patch,.diff,text/x-diff,text/plain" disabled={operationBusy} onChange={(event) => void loadPatchFile(event)} /></label><small>{documentTranslator()("repositoryTools.patchSizeLimit", { size: displayBytes(maxPatchBytes) })}</small></section>
              <section><header><strong>{t("repositoryTools.applyOptions")}</strong></header><label class="repository-tools__field"><span>{t("repositoryTools.applyScope")}</span><input value={context.scopePath} readOnly /></label><label class="repository-tools__field"><span>{t("repositoryTools.workingCopyRoot")}</span><input value={context.workingCopyRoot} readOnly /></label><label class="repository-tools__field"><span>{t("repositoryTools.strip")}</span><input type="number" min="0" max="100" value={patchStrip} disabled={operationBusy} onInput={(event) => { setPatchStrip(event.currentTarget.value); invalidateReview("patch"); }} /></label></section>
            </aside>
            <section class="repository-tools__patch-editor">
              <header><div><strong>{patchName || t("repositoryTools.patchEditor")}</strong><span>{displayBytes(currentPatchBytes)}</span></div><div><Button compact icon="save" disabled={operationBusy || (!patchText && !patchRawBase64)} onClick={downloadPatch}>{t("repositoryTools.savePatch")}</Button><Button compact icon="beaker" disabled={operationBusy || context.readOnly || !patchRequest()} onClick={() => void previewPatch()}>{pendingAction === "patch-preview" ? t("repositoryTools.running") : t("repositoryTools.dryRun")}</Button><Button compact tone="primary" icon="play" disabled={operationBusy || context.readOnly || !patchRequest() || !patchPreview?.applicable} onClick={() => { const request = patchRequest(); if (request && patchPreview) { rememberConfirmationOrigin(); setPatchReview({ request: { ...request, ...(patchPreview.previewId ? { previewId: patchPreview.previewId } : {}) }, name: patchName, preview: patchPreview }); } }}>{t("repositoryTools.reviewApply")}</Button></div></header>
              <textarea aria-label={t("repositoryTools.patchText")} value={patchText} spellcheck={false} wrap="off" placeholder={patchRawOnly ? t("repositoryTools.patchRawPlaceholder") : t("repositoryTools.patchPlaceholder")} disabled={operationBusy || patchRawOnly} aria-invalid={currentPatchBytes > maxPatchBytes} onInput={(event) => { patchContentRevision.current += 1; setPatchText(event.currentTarget.value); setPatchName(""); setPatchRawBase64(undefined); setPatchRawOnly(false); invalidateReview("patch"); }} />
              {patchRawOnly ? <ToolCallout tone="warning" icon="warning">{documentTranslator()("repositoryTools.patchNoText")}</ToolCallout> : null}
              {currentPatchBytes > maxPatchBytes ? <ToolCallout tone="danger" icon="warning">{t("repositoryTools.patchTooLarge", { size: displayBytes(maxPatchBytes) })}</ToolCallout> : null}
              {patchPreview ? <section class={`repository-tools__patch-preview${patchPreview.applicable ? "" : " repository-tools__patch-preview--blocked"}`}><header><span><Icon name={patchPreview.applicable ? "pass-filled" : "error"} /><strong>{patchPreview.applicable ? t("repositoryTools.dryRunPassed") : t("repositoryTools.dryRunBlocked")}</strong></span><small>{patchPreview.summary}</small></header>{patchPreview.warnings.map((warning) => <p key={warning}><Icon name="warning" />{warning}</p>)}{patchPreview.files.length ? <div>{patchPreview.files.map((file) => <span key={`${file.status}-${file.path}`} title={file.detail}><Icon name={file.status === "applicable" ? "check" : file.status === "skipped" ? "dash" : "error"} /><code>{file.path}</code><small>{t(file.status === "applicable" ? "repositoryTools.fileApplicable" : file.status === "skipped" ? "repositoryTools.fileSkipped" : "repositoryTools.fileRejected")}</small></span>)}</div> : null}</section> : null}
            </section>
          </div>
          {patchReview ? <ToolConfirmation title={t("repositoryTools.applyPatchTitle")} busy={operationBusy} confirmDisabled={context.readOnly} returnFocus={confirmationReturnFocus.current} onCancel={() => invalidateReview("patch")} onConfirm={() => void applyPatch()} detail={<><dl><div><dt>{t("repositoryTools.target")}</dt><dd>{patchReview.request.workingCopyRoot}</dd></div><div><dt>{t("repositoryTools.patch")}</dt><dd>{patchReview.name || t("repositoryTools.pastedPatch")}</dd></div><div><dt>{t("repositoryTools.mode")}</dt><dd>{t("repositoryTools.forwardStrip", { strip: patchReview.request.strip })}</dd></div><div><dt>{t("repositoryTools.serverBytes")}</dt><dd>{t("repositoryTools.bytes", { count: patchReview.preview.byteLength })}</dd></div><div><dt>SHA-256</dt><dd><code>{patchReview.preview.sha256}</code></dd></div><div><dt>{t("repositoryTools.dryRun")}</dt><dd>{patchReview.preview.summary}</dd></div></dl><div class="repository-tools__confirmation-paths"><span>{t("repositoryTools.exactPaths")}</span>{patchReview.preview.files.map((file) => <code key={file.path}>{file.path}</code>)}</div></>} /> : null}
        </section>
      </div>
      <span class="repository-tools__announcer" aria-live="polite">{announcement}</span>
    </div>
  );
}
