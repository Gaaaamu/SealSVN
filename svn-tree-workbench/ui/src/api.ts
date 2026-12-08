import type { CommitMessageBuffer, CommitMessageBufferInput } from "../../shared/commit-message-buffer.js";
import { buildStatusTree } from "../../shared/status-tree.js";
import type {
  AddPreview,
  CommitPreview,
  CommitListChange,
  CommitListSnapshot,
  FileDiff,
  LogPage,
  OperationPreview,
  OperationRequest,
  OperationJobEventTranscriptPage,
  OperationJobSnapshot,
  RepositoryStatusSnapshot,
  RefreshOverview,
  RecoveryOverview,
  LocalPathListing,
  RevisionDetail,
  SessionResponse,
  StatusSnapshot,
  StatusSnapshotPayload,
  UiPreferenceKey,
  UiPreferenceValue,
  UiPreferences,
  UpdateStatus,
  CredentialLeaseSummary,
  ConflictDocument,
  ConflictInventory,
  ConflictResolutionMode,
  ConflictWritePreview,
  RepositoryFilePreview,
  RepositoryListing,
  BlameResult,
  SvnPropertyTarget,
  PatchExportResult,
  WorkingCopyActivationResponse,
  WorkingCopyRegistryEntry,
  WorkingCopyListResponse,
  WorkingCopyRelinkResponse,
  WorkingCopySelectionResponse,
  AutomationProfileList,
  AutomationScriptSelection,
  SvnEnvironment,
} from "./types";
import { documentLocale, type Locale, type MessageParams } from "./i18n";
import type { MessageKey } from "./i18n/types";

const SESSION_TOKEN_STORAGE_KEY = "svn-tree-workbench:session-token";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly args: Readonly<Record<string, string | number>> = {},
    readonly fallback: string = message,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function isAuthRequired(error: unknown): error is ApiError {
  return error instanceof ApiError
    && error.status === 401
    && error.code === "SVN_AUTH_REQUIRED";
}

export type ErrorTranslator = (key: MessageKey, params?: MessageParams) => string;

export interface ApiErrorPresentation {
  /** User-facing summary, localized when the error code has a catalog entry. */
  message: string;
  /** The server's original fallback text, kept verbatim as technical detail. */
  detail?: string;
}

// Only the codes this package actually surfaces are mapped; everything else
// keeps the server fallback text instead of inventing copy.
const HTTP_ERROR_KEYS: Partial<Record<string, MessageKey>> = {
  OPERATION_PLAN_BLOCKED: "errors.http.OPERATION_PLAN_BLOCKED",
  PREVIEW_CONFLICT: "errors.http.PREVIEW_CONFLICT",
  CONFLICT_RESOLVED: "errors.http.CONFLICT_RESOLVED",
  SVN_LOCK_ALREADY_HELD: "errors.http.SVN_LOCK_ALREADY_HELD",
  SESSION_BUSY: "errors.http.SESSION_BUSY",
};

const PLAN_BLOCKER_KEYS: Partial<Record<string, MessageKey>> = {
  "deleted-ancestor-not-selected": "errors.plan.deletedAncestorNotSelected",
  "copied-directory-partial-selection": "errors.plan.copiedDirectoryPartialSelection",
  "revert-obstructed": "errors.plan.revertObstructed",
};

export function describeApiError(
  error: unknown,
  t: ErrorTranslator,
  fallback?: string,
): ApiErrorPresentation {
  if (!(error instanceof ApiError) || !error.code) {
    const message = error instanceof Error && error.message
      ? error.message
      : (fallback ?? String(error));
    return { message };
  }
  let key = HTTP_ERROR_KEYS[error.code];
  if (error.code === "OPERATION_PLAN_BLOCKED" && typeof error.args.blocker === "string") {
    key = PLAN_BLOCKER_KEYS[error.args.blocker] ?? key;
  }
  if (!key) return { message: error.fallback };
  const message = t(key, error.args);
  // The fallback carries the full server-side detail (e.g. every blocker, not
  // just the first one in args), so keep it visible alongside the summary.
  return error.fallback && error.fallback !== message ? { message, detail: error.fallback } : { message };
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "name" in error
    && error.name === "AbortError";
}

function invalidResponseError(response: Response): ApiError {
  return new ApiError(
    response.ok ? `Invalid response (${response.status}).` : `Request failed (${response.status}).`,
    response.status,
  );
}

function apiErrorFromBody(body: unknown, response: Response): ApiError {
  const errorBody = Array.isArray(body) || body === null || typeof body !== "object"
    ? undefined
    : body as Record<string, unknown>;
  return new ApiError(
    typeof errorBody?.error === "string" ? errorBody.error : `Request failed (${response.status}).`,
    typeof errorBody?.httpStatus === "number" ? errorBody.httpStatus : response.status,
    typeof errorBody?.code === "string" ? errorBody.code : undefined,
    errorBody?.args && typeof errorBody.args === "object" && !Array.isArray(errorBody.args)
      ? Object.fromEntries(Object.entries(errorBody.args).filter(([, value]) => typeof value === "string" || typeof value === "number"))
      : {},
    typeof errorBody?.fallback === "string"
      ? errorBody.fallback
      : typeof errorBody?.error === "string" ? errorBody.error : `Request failed (${response.status}).`,
  );
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw invalidResponseError(response);
  }
  if (body === null || typeof body !== "object") throw invalidResponseError(response);
  if (!response.ok) throw apiErrorFromBody(body, response);
  return body as T;
}

/**
 * The server sends status items only; the Changes tree is built here from
 * them. The tree nodes point at the same item objects, so a large working copy
 * is neither sent nor held in memory twice.
 */
export function withStatusTree(payload: StatusSnapshotPayload): StatusSnapshot {
  return { ...payload, tree: buildStatusTree(payload.items) };
}

type RefreshOverviewLine =
  | { type: "local"; snapshot: StatusSnapshotPayload }
  | { type: "conflicts"; conflicts: ConflictInventory }
  | ({ type: "overview" } & Omit<RefreshOverview, "local">)
  | ({ type: "error" } & Record<string, unknown>);

async function* ndjsonLines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffered += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line) yield JSON.parse(line);
        newline = buffered.indexOf("\n");
      }
      if (done) break;
    }
    if (buffered.trim()) yield JSON.parse(buffered);
  } finally {
    reader.releaseLock();
  }
}

export class ApiClient {
  constructor(private readonly token: string) {}

  async holdRuntimeLease(signal: AbortSignal): Promise<void> {
    const response = await fetch("/api/runtime/lease", {
      headers: { Authorization: `Bearer ${this.token}` }, signal, cache: "no-store",
    });
    if (!response.ok || !response.body) throw new Error("Runtime connection is unavailable.");
    const reader = response.body.getReader();
    try { while (!(await reader.read()).done) { /* Keep the connection open, including hidden windows. */ } }
    finally { reader.releaseLock(); }
  }

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    return readJsonResponse<T>(response);
  }

  session(): Promise<SessionResponse> {
    return this.request("/api/session");
  }

  svnEnvironment(): Promise<SvnEnvironment> {
    return this.request("/api/svn-environment");
  }

  workingCopies(signal?: AbortSignal): Promise<WorkingCopyListResponse> {
    return this.request("/api/working-copies", { signal });
  }

  activateWorkingCopy(id: string): Promise<WorkingCopyActivationResponse> {
    return this.request("/api/working-copies/activate", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  }

  updateWorkingCopy(
    id: string,
    update: { label?: string; pinned?: boolean },
  ): Promise<WorkingCopyRegistryEntry> {
    return this.request("/api/working-copies/update", {
      method: "POST",
      body: JSON.stringify({ id, ...update }),
    });
  }

  selectWorkingCopy(locale: Locale = documentLocale(), signal?: AbortSignal): Promise<WorkingCopySelectionResponse> {
    return this.request("/api/working-copies/select", {
      method: "POST",
      body: JSON.stringify({ locale }),
      signal,
    });
  }

  relinkWorkingCopy(id: string, signal?: AbortSignal): Promise<WorkingCopyRelinkResponse> {
    return this.request("/api/working-copies/relink", {
      method: "POST",
      body: JSON.stringify({ id }),
      signal,
    });
  }

  forgetWorkingCopy(id: string): Promise<{ removed: boolean }> {
    return this.request("/api/working-copies/forget", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  }

  async status(signal?: AbortSignal): Promise<StatusSnapshot> {
    return withStatusTree(await this.request<StatusSnapshotPayload>("/api/status", { signal }));
  }

  commitList(): Promise<CommitListSnapshot> {
    return this.request("/api/commit-list");
  }

  commitMessageBuffers(): Promise<CommitMessageBuffer[]> {
    return this.request("/api/commit-list/message-buffers");
  }

  saveCommitMessageBuffer(buffer: CommitMessageBufferInput): Promise<{ conflict: boolean }> {
    return this.request("/api/commit-list/message-buffers", { method: "POST", body: JSON.stringify({ mode: "save", ...buffer }) });
  }

  removeCommitMessageBuffer(editorId: string, revision: number): Promise<{ conflict: boolean }> {
    return this.request("/api/commit-list/message-buffers", { method: "POST", body: JSON.stringify({ mode: "remove", editorId, revision }) });
  }

  setCommitMessage(expectedRevision: number, message: string): Promise<CommitListSnapshot & { conflict: boolean }> {
    return this.request("/api/commit-list/message", {
      method: "POST", body: JSON.stringify({ expectedRevision, message }),
    });
  }

  changeCommitList(mode: "add" | "remove", paths: string[]): Promise<CommitListChange> {
    return this.request("/api/commit-list/change", {
      method: "POST",
      body: JSON.stringify({ mode, paths }),
    });
  }

  conflicts(signal?: AbortSignal): Promise<ConflictInventory> {
    return this.request("/api/conflicts", { signal });
  }

  repositoryStatus(includeExternals: boolean, signal?: AbortSignal): Promise<RepositoryStatusSnapshot> {
    return this.request(`/api/repository-status?includeExternals=${includeExternals ? "true" : "false"}`, { signal });
  }

  /**
   * Refresh arrives as NDJSON: the local snapshot, then the conflict
   * inventory, then the remote check. `onLocal` and `onConflicts` receive
   * theirs as soon as they arrive, so neither the Changes view nor the
   * conflict list waits for a slow repository.
   */
  async refreshOverview(
    includeExternals: boolean,
    signal?: AbortSignal,
    onLocal?: (snapshot: StatusSnapshot) => void,
    onConflicts?: (conflicts: ConflictInventory) => void,
  ): Promise<RefreshOverview> {
    const response = await fetch(`/api/refresh-overview?includeExternals=${includeExternals ? "true" : "false"}`, {
      signal,
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!response.ok || !response.body || !(response.headers.get("Content-Type") ?? "").includes("ndjson")) {
      const overview = await readJsonResponse<RefreshOverview>(response);
      const snapshot = withStatusTree(overview.local.snapshot);
      onLocal?.(snapshot);
      onConflicts?.(overview.conflicts);
      return { ...overview, local: { state: "complete", snapshot } };
    }
    let snapshot: StatusSnapshot | undefined;
    try {
      for await (const value of ndjsonLines(response.body)) {
        const line = value as RefreshOverviewLine;
        if (line.type === "local") {
          snapshot = withStatusTree(line.snapshot);
          onLocal?.(snapshot);
        } else if (line.type === "conflicts") {
          onConflicts?.(line.conflicts);
        } else if (line.type === "overview" && snapshot) {
          return { local: { state: "complete", snapshot }, conflicts: line.conflicts, repository: line.repository };
        } else if (line.type === "error") {
          throw apiErrorFromBody(line, response);
        }
      }
    } catch (error) {
      if (error instanceof ApiError || isAbortError(error)) throw error;
      throw invalidResponseError(response);
    }
    throw invalidResponseError(response);
  }

  /** Folders left out of the Changes view (a local view setting, never SVN). */
  changeFocus(): Promise<{ unfollowed: string[] }> {
    return this.request("/api/change-focus");
  }

  setChangeFocus(change: { unfollow: string } | { follow: string }): Promise<{ unfollowed: string[] }> {
    return this.request("/api/change-focus", { method: "POST", body: JSON.stringify(change) });
  }

  preferences(): Promise<UiPreferences> {
    return this.request("/api/preferences");
  }

  setPreference(key: UiPreferenceKey, value: UiPreferenceValue): Promise<UiPreferences> {
    return this.request("/api/preferences", {
      method: "POST",
      body: JSON.stringify({ key, value }),
    });
  }

  updateStatus(): Promise<UpdateStatus> {
    return this.request("/api/update-status");
  }

  /** `manual` always asks GitHub; otherwise a result from the last day is reused. */
  checkForUpdate(manual: boolean): Promise<UpdateStatus> {
    return this.request("/api/update-check", { method: "POST", body: JSON.stringify({ manual }) });
  }

  markUpdateSeen(): Promise<UpdateStatus> {
    return this.request("/api/update-seen", { method: "POST", body: "{}" });
  }

  openReleasePage(): Promise<{ opened: boolean }> {
    return this.request("/api/update-open", { method: "POST", body: "{}" });
  }

  diff(path: string, signal?: AbortSignal): Promise<FileDiff> {
    return this.request(`/api/diff?path=${encodeURIComponent(path)}`, { signal });
  }

  revisionDiff(revision: number, signal?: AbortSignal): Promise<FileDiff> {
    return this.request(`/api/revision-diff?revision=${revision}`, { signal });
  }

  log(limit = 100, startRevision?: number, signal?: AbortSignal): Promise<LogPage> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (startRevision !== undefined) params.set("startRevision", String(startRevision));
    return this.request(`/api/log?${params}`, { signal });
  }

  blame(path: string, startRevision: number, endRevision: number, signal?: AbortSignal): Promise<BlameResult> {
    const parameters = new URLSearchParams({
      path,
      startRevision: String(startRevision),
      endRevision: String(endRevision),
    });
    return this.request(`/api/blame?${parameters}`, { signal });
  }

  properties(path: string, signal?: AbortSignal): Promise<SvnPropertyTarget[]> {
    return this.request(`/api/properties?path=${encodeURIComponent(path)}`, { signal });
  }

  exportPatch(paths: string[], signal?: AbortSignal): Promise<PatchExportResult> {
    return this.request("/api/patch/export", {
      method: "POST",
      body: JSON.stringify({ paths }),
      signal,
    });
  }

  revision(revision: number, signal?: AbortSignal): Promise<RevisionDetail> {
    return this.request(`/api/revision/${revision}`, { signal });
  }

  fileIcons(keys: string[]): Promise<{ icons: Record<string, string> }> {
    return this.request("/api/file-icons", {
      method: "POST",
      body: JSON.stringify({ keys }),
    });
  }

  revealPath(path: string): Promise<{ path: string; select: boolean; usedParent: boolean }> {
    return this.request("/api/reveal-path", { method: "POST", body: JSON.stringify({ path }) });
  }

  async previewCommit(paths: string[], message: string): Promise<CommitPreview> {
    const draft = await this.commitList();
    if (draft.message.trim() !== message.trim() || draft.paths.length !== paths.length || paths.some((target) => !draft.paths.includes(target))) {
      throw new ApiError("Commit draft changed; read the current draft and review it again.", 409, "PREVIEW_CONFLICT");
    }
    return this.request("/api/commit/preview", {
      method: "POST",
      body: JSON.stringify({ paths, message, draftRevision: draft.revision }),
    });
  }

  executeCommit(previewId: string): Promise<OperationJobSnapshot> {
    return this.request("/api/commit/execute", {
      method: "POST",
      body: JSON.stringify({ previewId }),
    });
  }

  previewAdd(paths: string[]): Promise<AddPreview> {
    return this.request("/api/add/preview", {
      method: "POST",
      body: JSON.stringify({ paths }),
    });
  }

  executeAdd(previewId: string): Promise<OperationJobSnapshot> {
    return this.request("/api/add/execute", {
      method: "POST",
      body: JSON.stringify({ previewId }),
    });
  }

  previewOperation(request: OperationRequest, signal?: AbortSignal): Promise<OperationPreview> {
    return this.request("/api/operation/preview", {
      method: "POST",
      body: JSON.stringify(request),
      ...(signal ? { signal } : {}),
    });
  }

  executeOperation(previewId: string): Promise<OperationJobSnapshot> {
    return this.request("/api/operation/execute", {
      method: "POST",
      body: JSON.stringify({ previewId }),
    });
  }

  jobs(): Promise<OperationJobSnapshot[]> {
    return this.request("/api/jobs/active");
  }

  /** the stored recovery copies, their footprint, and their location. */
  recoveryOverview(signal?: AbortSignal): Promise<RecoveryOverview> {
    return this.request("/api/recovery", { signal });
  }

  /**
   * one directory level of the active scope. Selecting an entry here
   * authorizes nothing; the write operation still previews and re-validates the
   * exact path it is given.
   */
  localPaths(relativePath = ".", signal?: AbortSignal): Promise<LocalPathListing> {
    const parameters = new URLSearchParams({ path: relativePath });
    return this.request(`/api/local-paths?${parameters}`, { signal });
  }

  job(jobId: string, signal?: AbortSignal): Promise<OperationJobSnapshot> {
    return this.request(`/api/jobs/${encodeURIComponent(jobId)}`, { signal });
  }

  jobEvents(
    jobId: string,
    afterSequence = 0,
    limit = 1_000,
    signal?: AbortSignal,
  ): Promise<OperationJobEventTranscriptPage> {
    const parameters = new URLSearchParams({
      afterSequence: String(afterSequence),
      limit: String(limit),
    });
    return this.request(`/api/jobs/${encodeURIComponent(jobId)}/events?${parameters}`, { signal });
  }

  cancelJob(jobId: string): Promise<OperationJobSnapshot> {
    return this.request(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  credentialSummary(): Promise<CredentialLeaseSummary> {
    return this.request("/api/credentials");
  }

  setCredentials(username: string, password: string, repositoryRoot?: string): Promise<CredentialLeaseSummary> {
    return this.request("/api/credentials", {
      method: "POST",
      body: JSON.stringify({ username, password, ...(repositoryRoot ? { repositoryRoot } : {}) }),
    });
  }

  clearCredentials(): Promise<CredentialLeaseSummary> {
    return this.request("/api/credentials/clear", {
      method: "POST",
      body: JSON.stringify({}),
    });
  }

  automationProfiles(): Promise<AutomationProfileList> {
    return this.request("/api/automation");
  }

  selectAutomationScript(locale: Locale = documentLocale(), signal?: AbortSignal): Promise<AutomationScriptSelection> {
    return this.request("/api/automation/select", {
      method: "POST",
      body: JSON.stringify({ locale }),
      signal,
    });
  }

  setAutomationDefault(profileId: string): Promise<AutomationProfileList> {
    return this.request("/api/automation/default", {
      method: "POST",
      body: JSON.stringify({ profileId }),
    });
  }

  removeAutomationProfile(profileId: string): Promise<AutomationProfileList> {
    return this.request("/api/automation/remove", {
      method: "POST",
      body: JSON.stringify({ profileId }),
    });
  }

  editAutomationScript(profileId: string): Promise<{ opened: boolean }> {
    return this.request("/api/automation/edit", {
      method: "POST",
      body: JSON.stringify({ profileId }),
    });
  }

  runAutomationScript(profileId?: string): Promise<OperationJobSnapshot> {
    return this.request("/api/automation/run", {
      method: "POST",
      body: JSON.stringify(profileId ? { profileId } : {}),
    });
  }

  conflict(path: string, signal?: AbortSignal): Promise<ConflictDocument> {
    return this.request(`/api/conflict?path=${encodeURIComponent(path)}`, { signal });
  }

  previewConflict(request: {
    path: string;
    token: string;
    result: string;
    mode: ConflictResolutionMode;
    acknowledgeAdditionalAspects: boolean;
    acknowledgeMarkers: boolean;
  }): Promise<ConflictWritePreview> {
    return this.request("/api/conflict/preview", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  executeConflict(previewId: string): Promise<OperationJobSnapshot> {
    return this.request("/api/conflict/execute", {
      method: "POST",
      body: JSON.stringify({ previewId }),
    });
  }

  repositoryList(request: {
    path: string;
    revision: string;
    pegRevision?: string;
  }, signal?: AbortSignal): Promise<RepositoryListing> {
    const parameters = new URLSearchParams({ path: request.path, revision: request.revision });
    if (request.pegRevision) parameters.set("pegRevision", request.pegRevision);
    return this.request(`/api/repository/list?${parameters}`, { signal });
  }

  repositoryFile(request: {
    path: string;
    revision: string;
    pegRevision?: string;
  }, signal?: AbortSignal): Promise<RepositoryFilePreview> {
    const parameters = new URLSearchParams({ path: request.path, revision: request.revision });
    if (request.pegRevision) parameters.set("pegRevision", request.pegRevision);
    return this.request(`/api/repository/file?${parameters}`, { signal });
  }
}

export function readSessionToken(): string {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const fragmentToken = parameters.get("token") ?? "";
  if (fragmentToken) {
    writeSessionToken(fragmentToken);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    return fragmentToken;
  }
  return window.sessionStorage.getItem(SESSION_TOKEN_STORAGE_KEY) ?? "";
}

export function writeSessionToken(token: string): void {
  // Host-contract violation, never a user condition: the token comes from the
  // bootstrap the host injected. Marked for the bare-string audit.
  if (!token) throw new Error("A working-copy session token is required."); // internal-invariant
  window.sessionStorage.setItem(SESSION_TOKEN_STORAGE_KEY, token);
}
