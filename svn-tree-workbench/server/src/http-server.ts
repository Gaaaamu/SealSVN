import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { WorkbenchHttpError, presentHttpError, type HttpErrorCode } from "./http-errors.js";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";
import { requireWriteOperationAudit } from "./write-operation-audit.js";
import { readFile, stat } from "node:fs/promises";
import { CommitPreparationService } from "./commit-preparation.js";
import { validateCommitMessage } from "./commit-list.js";
import path from "node:path";
import { FileIconService } from "./file-icons.js";
import { openInFileExplorer, resolveExplorerTarget } from "./file-explorer.js";
import {
  AutomationProfileNotFoundError,
  AutomationProfileStore,
  AutomationProfileStoreBusyError,
} from "./automation-profiles.js";
import { WindowsAutomationScriptRunner, type AutomationScriptRunner } from "./automation-runner.js";
import { SessionCredentialStore, type SvnCredentials } from "./credentials.js";
import {
  OperationJobConflictError,
  OperationJobManager,
  OperationJobNotFoundError,
  OperationJobUnavailableError,
  type OperationJobDefinition,
} from "./operation-jobs.js";
import {
  isConflictResolutionChoice,
  OperationPostflightError,
  type RefreshOverviewProgress,
  type SvnService,
} from "./svn-service.js";
import type {
  ConflictEditRequest,
  ConflictResolutionChoice,
  OperationRequest,
  RefreshOverview,
  StatusSnapshot,
  WorkingCopyInfo,
  WriteApprovalRequest,
} from "./types.js";
import {
  SessionBusyError,
  SessionCapacityError,
  SessionManager,
  type WorkbenchSession,
} from "./session-manager.js";
import { isUiPreferenceKey, isUiPreferenceValue, UiPreferenceStore } from "./ui-preferences.js";
import { openReleasePage, UpdateChecker } from "./update-check.js";
import { ChangeFocusStore } from "./change-focus.js";
import { resolvePathWithin } from "./path-security.js";
import { DEFAULT_LOCALE, isLocale, type Locale } from "./locale.js";
import {
  prepareWorkingCopyRegistryInfo,
  WorkingCopyRegistryBusyError,
  WorkingCopyRegistryStore,
  type PreparedWorkingCopyRegistryInfo,
  type WorkingCopyRegistryEntry,
} from "./working-copy-registry.js";
import {
  NativeWorkingCopyPicker,
  WorkingCopyPickerBusyError,
  WorkingCopyPickerUnavailableError,
  type WorkingCopyPicker,
} from "./working-copy-picker.js";
import {
  NativeScriptPicker,
  ScriptPickerBusyError,
  ScriptPickerUnavailableError,
  type ScriptPicker,
} from "./script-picker.js";
import {
  ReviewedWriteApprovalGate,
  WriteApprovalDeniedError,
  WriteApprovalUnavailableError,
  type WriteApprovalGate,
} from "./write-approval.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const MAX_CREDENTIAL_BODY_BYTES = 16 * 1024;
const MAX_CONFLICT_JSON_BODY_BYTES = 8 * 1024 * 1024;
// A 16 MiB raw patch expands to 22,369,624 canonical base64 bytes. Keep
// enough JSON framing headroom without relaxing the default cap for any
// other API route.
const MAX_OPERATION_JSON_BODY_BYTES = 24 * 1024 * 1024;

interface WritePreviewReservation {
  key: string;
  owner: symbol;
}

interface ApprovedWrite {
  approval: WriteApprovalRequest;
  reservation: WritePreviewReservation;
}

interface ReservedWriteJob {
  sessionId: string;
  previewId: string;
  reservation: WritePreviewReservation;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function httpErrorBody(error: unknown, message: string) {
  const presentation = presentHttpError(error, applicationErrorCode(error));
  return {
    error: message,
    code: presentation.code,
    httpStatus: presentation.httpStatus,
    args: presentation.args,
    fallback: presentation.fallback,
  };
}

function applicationErrorCode(error: unknown): HttpErrorCode | undefined {
  if (error instanceof OperationJobNotFoundError) return "JOB_NOT_FOUND";
  if (error instanceof OperationJobConflictError) return "JOB_CONFLICT";
  if (error instanceof OperationJobUnavailableError) return "JOB_UNAVAILABLE";
  if (error instanceof SessionCapacityError) return "SESSION_CAPACITY";
  if (error instanceof SessionBusyError) return "SESSION_BUSY";
  if (error instanceof WorkingCopyRegistryBusyError) return "WORKING_COPY_REGISTRY_BUSY";
  if (error instanceof WorkingCopyPickerBusyError) return "WORKING_COPY_PICKER_BUSY";
  if (error instanceof ScriptPickerBusyError) return "SCRIPT_PICKER_BUSY";
  if (error instanceof AutomationProfileStoreBusyError) return "AUTOMATION_PROFILE_STORE_BUSY";
  if (error instanceof AutomationProfileNotFoundError) return "AUTOMATION_PROFILE_NOT_FOUND";
  if (error instanceof WriteApprovalDeniedError) return "WRITE_APPROVAL_DENIED";
  if (error instanceof WriteApprovalUnavailableError) return "WRITE_APPROVAL_UNAVAILABLE";
  if (error instanceof WorkingCopyPickerUnavailableError) return "WORKING_COPY_PICKER_UNAVAILABLE";
  if (error instanceof ScriptPickerUnavailableError) return "SCRIPT_PICKER_UNAVAILABLE";
  return undefined;
}

function booleanQuery(value: string | null, fallback: boolean, label: string): boolean {
  if (value === null) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${label} must be true or false.`);
}

function booleanBody(value: unknown, fallback: boolean, label: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean.`);
  return value;
}

function optionalRevisionQuery(value: string | null, label: string): number | undefined {
  if (value === null || value === "") return undefined;
  if (!/^\d+$/u.test(value)) throw new Error(`${label} must be a non-negative revision number.`);
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error(`${label} must be a non-negative revision number.`);
  return revision;
}

function positiveIntegerQuery(value: string | null, fallback: number, label: string): number {
  if (value === null || value === "") return fallback;
  if (!/^\d+$/u.test(value)) throw new Error(`${label} must be a positive safe integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return parsed;
}

function requiredPositiveInteger(value: string | null | undefined, label: string): number {
  if (value === null || value === undefined || value === "") {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return positiveIntegerQuery(value, 1, label);
}

function operationEventTranscriptQuery(url: URL): { afterSequence?: number; limit?: number } {
  const allowedKeys = new Set(["afterSequence", "limit"]);
  for (const key of url.searchParams.keys()) {
    if (!allowedKeys.has(key)) throw new Error("Job event transcript query parameter is invalid.");
  }
  const readInteger = (key: "afterSequence" | "limit", minimum: number): number | undefined => {
    const values = url.searchParams.getAll(key);
    if (values.length > 1) throw new Error(`${key} must be provided at most once.`);
    const value = values[0];
    if (value === undefined) return undefined;
    if (!/^\d+$/u.test(value)) throw new Error(`${key} must be an integer.`);
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < minimum) {
      throw new Error(`${key} must be a safe integer greater than or equal to ${minimum}.`);
    }
    return parsed;
  };
  const afterSequence = readInteger("afterSequence", 0);
  const limit = readInteger("limit", 1);
  return {
    ...(afterSequence === undefined ? {} : { afterSequence }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function operationRequest(body: Record<string, unknown>): OperationRequest {
  const kind = String(body.kind ?? "");
  if (kind === "checkout") {
    return {
      kind,
      repositoryUrl: String(body.repositoryUrl ?? ""),
      destination: String(body.destination ?? ""),
      revision: String(body.revision ?? "HEAD"),
      depth: String(body.depth ?? "infinity"),
      includeExternals: booleanBody(body.includeExternals, true, "includeExternals"),
    };
  }
  if (kind === "update") {
    return {
      kind,
      ...(body.paths === undefined ? {} : { paths: stringArray(body.paths) }),
      revision: String(body.revision ?? "HEAD"),
      depth: String(body.depth ?? "working"),
      includeExternals: booleanBody(body.includeExternals, true, "includeExternals"),
    };
  }
  if (kind === "delete") return { kind, paths: stringArray(body.paths) };
  if (kind === "move") {
    return {
      kind,
      source: String(body.source ?? ""),
      destination: String(body.destination ?? ""),
    };
  }
  if (kind === "rename") {
    return {
      kind,
      source: String(body.source ?? ""),
      name: String(body.name ?? ""),
    };
  }
  if (kind === "switch") {
    return {
      kind,
      ...(body.path === undefined ? {} : { path: String(body.path) }),
      repositoryUrl: String(body.repositoryUrl ?? ""),
      ...(body.revision === undefined ? {} : { revision: String(body.revision) }),
      ...(body.depth === undefined ? {} : { depth: String(body.depth) }),
      ...(body.includeExternals === undefined
        ? {}
        : { includeExternals: booleanBody(body.includeExternals, true, "includeExternals") }),
    };
  }
  if (kind === "relocate") {
    return {
      kind,
      fromRepositoryRoot: String(body.fromRepositoryRoot ?? ""),
      toRepositoryRoot: String(body.toRepositoryRoot ?? ""),
    };
  }
  if (kind === "cleanup") return { kind };
  if (kind === "lock") return { kind, paths: stringArray(body.paths), message: String(body.message ?? "") };
  if (kind === "unlock" || kind === "revert") return { kind, paths: stringArray(body.paths) };
  if (kind === "recovery-restore") {
    // the reviewed record and the exact paths inside it. The server
    // re-plans and re-verifies both before anything is written.
    const recoveryId = String(body.recoveryId ?? "");
    if (!recoveryId) throw new Error("A recovery record id is required.");
    return body.paths === undefined
      ? { kind, recoveryId }
      : { kind, recoveryId, paths: stringArray(body.paths) };
  }
  if (kind === "resolve") {
    const accept = String(body.accept ?? "");
    if (!isConflictResolutionChoice(accept)) {
      throw new Error("Conflict resolution choice is invalid.");
    }
    return { kind, paths: stringArray(body.paths), accept };
  }
  if (kind === "ignore") {
    const mode = String(body.mode ?? "");
    if (mode !== "exact" && mode !== "extension") throw new Error("Ignore mode is invalid.");
    return { kind, paths: stringArray(body.paths), mode };
  }
  if (kind === "branch" || kind === "tag") {
    return {
      kind,
      sourceUrl: String(body.sourceUrl ?? ""),
      targetUrl: String(body.targetUrl ?? ""),
      ...(body.sourceRevision === undefined ? {} : { sourceRevision: String(body.sourceRevision) }),
      message: String(body.message ?? ""),
    };
  }
  if (kind === "merge") {
    return {
      kind,
      sourceUrl: String(body.sourceUrl ?? ""),
      ...(body.targetPath === undefined ? {} : { targetPath: String(body.targetPath) }),
      revisionRange: String(body.revisionRange ?? ""),
    };
  }
  if (kind === "property-set") {
    const valueEncoding = String(body.valueEncoding ?? "utf8");
    if (valueEncoding !== "utf8" && valueEncoding !== "base64") throw new Error("Property value encoding is invalid.");
    return {
      kind,
      paths: stringArray(body.paths),
      name: String(body.name ?? ""),
      value: String(body.value ?? ""),
      valueEncoding,
    };
  }
  if (kind === "property-delete") {
    return { kind, paths: stringArray(body.paths), name: String(body.name ?? "") };
  }
  if (kind === "patch-apply") {
    if (typeof body.patch !== "string") throw new Error("Patch input must be text.");
    if (body.strip !== undefined && typeof body.strip !== "number") throw new Error("Patch strip count must be a number.");
    const patchEncoding = String(body.patchEncoding ?? "utf8");
    if (patchEncoding !== "utf8" && patchEncoding !== "base64") throw new Error("Patch input encoding is invalid.");
    return {
      kind,
      patch: body.patch,
      ...(body.patchEncoding === undefined ? {} : { patchEncoding }),
      ...(body.strip === undefined ? {} : { strip: body.strip }),
    };
  }
  throw new Error("SVN operation kind is invalid.");
}

function conflictEditRequest(body: Record<string, unknown>): ConflictEditRequest {
  if (typeof body.path !== "string" || typeof body.token !== "string" || typeof body.result !== "string") {
    throw new Error("Conflict path, token, and result are required strings.");
  }
  const mode = String(body.mode ?? "");
  if (mode !== "save" && mode !== "save-and-resolve") throw new Error("Conflict edit mode is invalid.");
  return {
    path: body.path,
    token: body.token,
    result: body.result,
    mode,
    acknowledgeAdditionalAspects: booleanBody(
      body.acknowledgeAdditionalAspects,
      false,
      "acknowledgeAdditionalAspects",
    ),
    acknowledgeMarkers: booleanBody(body.acknowledgeMarkers, false, "acknowledgeMarkers"),
  };
}

function repositoryBrowseRequest(url: URL) {
  const repositoryPath = url.searchParams.get("path") ?? "/";
  const revision = url.searchParams.get("revision") ?? "HEAD";
  const pegRevision = url.searchParams.get("pegRevision");
  return {
    path: repositoryPath,
    revision,
    ...(pegRevision === null || pegRevision === "" ? {} : { pegRevision }),
  };
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new Error("Content-Type must be application/json.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("Request body is too large.");
    chunks.push(buffer);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object.");
  return value as Record<string, unknown>;
}

async function readCredentialBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new Error("Content-Type must be application/json.");
  }
  const chunks: Buffer[] = [];
  let combined: Buffer | undefined;
  let size = 0;
  try {
    for await (const chunk of request) {
      const buffer = Buffer.from(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      chunks.push(buffer);
      size += buffer.length;
      if (size > MAX_CREDENTIAL_BODY_BYTES) throw new Error("Request body is too large.");
    }
    combined = Buffer.concat(chunks);
    let value: unknown;
    try {
      value = JSON.parse(combined.toString("utf8")) as unknown;
    } catch {
      throw new Error("Credential JSON body is invalid.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object.");
    return value as Record<string, unknown>;
  } finally {
    combined?.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

function stringArray(value: unknown, label = "paths"): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${label} must be an array of strings.`);
  }
  return value;
}

function requireOnlyBodyKeys(body: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedKeys = new Set(allowed);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
    throw new Error(`${label} JSON body contains an invalid field.`);
  }
}

function nativePickerLocale(body: Record<string, unknown>): Locale {
  if (body.locale === undefined) return DEFAULT_LOCALE;
  if (!isLocale(body.locale)) throw new Error("Native picker locale must be zh-CN or en-US.");
  return body.locale;
}

function decodeUrlComponent(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`${label} contains invalid percent encoding.`);
  }
}

function contentType(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".woff": "font/woff",
      ".woff2": "font/woff2",
      ".png": "image/png",
      ".svg": "image/svg+xml",
    }[extension] ?? "application/octet-stream"
  );
}

class WorkbenchLifecycleChangedError extends Error {
  constructor() {
    super("The workbench lifecycle changed while the local server was opening.");
    this.name = "WorkbenchLifecycleChangedError";
  }
}

export function assertHttpServerPlatform(platform: NodeJS.Platform = process.platform): void {
  assertWindowsWorkbenchPlatform(platform);
}

function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections?.();
  });
}

export class WorkbenchHttpServer {
  private readonly commitDraftPreviews = new Map<string, { revision: number; info: WorkingCopyInfo }>();
  private server: Server | undefined;
  private port: number | undefined;
  private startPromise: Promise<number> | undefined;
  private closePromise: Promise<void> | undefined;
  private lifecycleGeneration = 0;
  private readonly pendingOpenOperations = new Set<Promise<unknown>>();
  private readonly runtimeLeases = new Set<ServerResponse>();
  private activeHttpRequests = 0;
  private readonly writePreviewReservations = new Map<string, symbol>();
  private readonly reservedWriteJobs = new Map<string, ReservedWriteJob>();
  readonly sessions: SessionManager;

  constructor(
    private readonly service: SvnService,
    private readonly uiRoot: string,
    private readonly fileIcons = new FileIconService(),
    private readonly preferences = new UiPreferenceStore(),
    private readonly writeApprovalGate: WriteApprovalGate = new ReviewedWriteApprovalGate(),
    private readonly credentials = new SessionCredentialStore(),
    private readonly jobs = new OperationJobManager(),
    private readonly workingCopies = new WorkingCopyRegistryStore(),
    private readonly workingCopyPicker: WorkingCopyPicker = new NativeWorkingCopyPicker(),
    private readonly automationProfiles = new AutomationProfileStore(),
    private readonly scriptPicker: ScriptPicker = new NativeScriptPicker(),
    private readonly automationRunner: AutomationScriptRunner = new WindowsAutomationScriptRunner(),
    readonly commitPreparation = new CommitPreparationService(service),
    private readonly revealInExplorer = openInFileExplorer,
    private readonly changeFocus = new ChangeFocusStore(),
    private readonly updates = new UpdateChecker(),
  ) {
    this.sessions = new SessionManager(service, (sessionId) => {
      this.credentials.clear(sessionId);
      this.jobs.clearSession(sessionId);
      this.clearWritePreviewReservations(sessionId);
    }, (sessionId) => !this.jobs.hasActive(sessionId));
  }

  start(): Promise<number> {
    assertHttpServerPlatform();
    if (this.closePromise) return this.closePromise.then(() => this.start());
    if (this.port !== undefined) return Promise.resolve(this.port);
    if (this.startPromise) return this.startPromise;

    const generation = this.lifecycleGeneration;
    const starting = this.startServer(generation);
    const tracked = starting.finally(() => {
      if (this.startPromise === tracked) this.startPromise = undefined;
    });
    this.startPromise = tracked;
    return tracked;
  }

  private async startServer(generation: number): Promise<number> {
    const server = createServer((request, response) => {
      this.activeHttpRequests++;
      void this.handle(request, response).catch((error: unknown) => {
        if (response.destroyed || response.writableEnded) return;
        const message = error instanceof Error ? error.message : "Unexpected server error.";
        if (!response.headersSent) {
          const body = httpErrorBody(error, message);
          sendJson(response, body.httpStatus, body);
        }
        else response.end();
      }).finally(() => { this.activeHttpRequests--; });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.removeListener("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
      });
      if (generation !== this.lifecycleGeneration || this.closePromise) {
        throw new WorkbenchLifecycleChangedError();
      }
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Local HTTP server did not return a TCP port.");
      }
      this.jobs.resume();
      this.server = server;
      this.port = address.port;
      return address.port;
    } catch (error) {
      await closeHttpServer(server).catch(() => undefined);
      throw error;
    }
  }

  open(scopePath: string, readOnly = false): Promise<{ url: string; session: WorkbenchSession }> {
    if (this.closePromise) return this.closePromise.then(() => this.open(scopePath, readOnly));
    const serverAlreadyRunning = this.port !== undefined || this.startPromise !== undefined;
    const opening = this.trackOpenOperation(async () => {
      const port = await this.start();
      const generation = this.captureOpenLifecycle(port);
      return this.openWorkingCopyInLifecycle(scopePath, readOnly, port, generation);
    });
    return this.finishOpenOperation(opening, serverAlreadyRunning);
  }

  openLauncher(basePath: string, readOnly = false): Promise<{ url: string; session: WorkbenchSession }> {
    if (this.closePromise) return this.closePromise.then(() => this.openLauncher(basePath, readOnly));
    const serverAlreadyRunning = this.port !== undefined || this.startPromise !== undefined;
    const opening = this.trackOpenOperation(async () => {
      const port = await this.start();
      const generation = this.captureOpenLifecycle(port);
      return this.openLauncherInLifecycle(basePath, readOnly, port, generation);
    });
    return this.finishOpenOperation(opening, serverAlreadyRunning);
  }

  /**
   * Starts a standalone window with the last successfully opened working copy
   * when that registration is still a valid local SVN working copy. Registry
   * entries are discovery metadata, so a stale entry is skipped rather than
   * removed; the user can relink or forget it from the manager later.
   */
  openLastWorkingCopyOrLauncher(basePath: string, readOnly = false): Promise<{ url: string; session: WorkbenchSession }> {
    if (this.closePromise) {
      return this.closePromise.then(() => this.openLastWorkingCopyOrLauncher(basePath, readOnly));
    }
    const serverAlreadyRunning = this.port !== undefined || this.startPromise !== undefined;
    const opening = this.trackOpenOperation(async () => {
      const port = await this.start();
      const generation = this.captureOpenLifecycle(port);
      const entries = [...await this.workingCopies.list()].sort((left, right) => {
        const recent = right.lastOpenedAt.localeCompare(left.lastOpenedAt);
        return recent !== 0 ? recent : left.id.localeCompare(right.id);
      });
      this.assertOpenLifecycle(port, generation);
      for (const entry of entries) {
        try {
          // Validate before opening so a deleted or no-longer-versioned path
          // does not turn a normal desktop launch into an error screen.
          await this.service.info(entry.scopePath);
        } catch {
          this.assertOpenLifecycle(port, generation);
          continue;
        }
        this.assertOpenLifecycle(port, generation);
        return this.openWorkingCopyInLifecycle(entry.scopePath, readOnly, port, generation);
      }
      return this.openLauncherInLifecycle(basePath, readOnly, port, generation);
    });
    return this.finishOpenOperation(opening, serverAlreadyRunning);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.lifecycleGeneration += 1;
    const closing = this.closeInternal();
    const tracked = closing.finally(() => {
      if (this.closePromise === tracked) this.closePromise = undefined;
    });
    this.closePromise = tracked;
    return tracked;
  }

  hasActiveOperations(): boolean {
    return this.jobs.hasAnyActive() || this.pendingOpenOperations.size > 0 || this.activeHttpRequests > 0;
  }

  hasRuntimeLeases(): boolean {
    return this.runtimeLeases.size > 0;
  }

  private async closeInternal(): Promise<void> {
    for (const response of this.runtimeLeases) response.end();
    this.runtimeLeases.clear();
    const starting = this.startPromise?.catch(() => undefined) ?? Promise.resolve();
    const closingServer = this.server;
    this.workingCopyPicker.cancel?.();
    this.scriptPicker.cancel?.();

    const serverClosed = closingServer
      ? closeHttpServer(closingServer)
      : Promise.resolve();

    // Revoke stored leases before waiting on sockets or child processes. Each
    // already-acquired credential copy is released by its request/job finally
    // block, and the waits below ensure those copies are gone before return.
    this.credentials.clearAll();
    const settled = await Promise.allSettled([
      starting,
      serverClosed,
      this.jobs.shutdown(),
      this.waitForOpenOperations(),
    ]);

    try {
      this.sessions.clear();
      this.credentials.clearAll();
      this.writePreviewReservations.clear();
      this.reservedWriteJobs.clear();
    } finally {
      if (this.server === closingServer) {
        this.server = undefined;
        this.port = undefined;
      }
    }

    const failure = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure) throw failure.reason;
  }

  private trackOpenOperation<T>(action: () => Promise<T>): Promise<T> {
    const opening = action();
    this.pendingOpenOperations.add(opening);
    void opening.then(
      () => this.pendingOpenOperations.delete(opening),
      () => this.pendingOpenOperations.delete(opening),
    );
    return opening;
  }

  private async finishOpenOperation<T>(
    opening: Promise<T>,
    serverAlreadyRunning: boolean,
  ): Promise<T> {
    try {
      return await opening;
    } catch (error) {
      this.pendingOpenOperations.delete(opening);
      if (
        !(error instanceof WorkbenchLifecycleChangedError)
        && !serverAlreadyRunning
        && !this.closePromise
      ) {
        await this.close();
      }
      throw error;
    }
  }

  private async waitForOpenOperations(): Promise<void> {
    await Promise.allSettled([...this.pendingOpenOperations]);
  }

  private captureOpenLifecycle(port: number): number {
    const generation = this.lifecycleGeneration;
    this.assertOpenLifecycle(port, generation);
    return generation;
  }

  private assertOpenLifecycle(port: number, generation: number): void {
    if (
      this.closePromise
      || this.lifecycleGeneration !== generation
      || this.server === undefined
      || this.port !== port
    ) {
      throw new WorkbenchLifecycleChangedError();
    }
  }

  private async openWorkingCopyInLifecycle(
    scopePath: string,
    readOnly: boolean,
    port: number,
    generation: number,
  ): Promise<{ url: string; session: WorkbenchSession }> {
    const info = await this.service.info(scopePath);
    this.assertOpenLifecycle(port, generation);
    const prepared = await prepareWorkingCopyRegistryInfo(info);
    this.assertOpenLifecycle(port, generation);
    const session = await this.sessions.withWorkingCopyEntryLocks([prepared.id], async () => {
      this.assertOpenLifecycle(port, generation);
      const registered = await this.workingCopies.registerPrepared(prepared);
      this.assertOpenLifecycle(port, generation);
      const entries = await this.workingCopies.list();
      this.assertOpenLifecycle(port, generation);
      const created = await this.sessions.createWithInfo(prepared.info, readOnly);
      this.assertOpenLifecycle(port, generation);
      this.sessions.configureWindow(
        created,
        registered.id,
        entries.map((entry) => ({
          id: entry.id,
          scopePath: entry.id === registered.id ? prepared.info.scopePath : entry.scopePath,
        })),
      );
      return created;
    });
    this.assertOpenLifecycle(port, generation);
    return {
      url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(session.token)}`,
      session,
    };
  }

  private async openLauncherInLifecycle(
    basePath: string,
    readOnly: boolean,
    port: number,
    generation: number,
  ): Promise<{ url: string; session: WorkbenchSession }> {
    const entries = await this.workingCopies.list();
    this.assertOpenLifecycle(port, generation);
    const session = await this.sessions.createLauncher(basePath, readOnly);
    this.assertOpenLifecycle(port, generation);
    this.sessions.configureWindow(
      session,
      undefined,
      entries.map((entry) => ({ id: entry.id, scopePath: entry.scopePath })),
    );
    this.assertOpenLifecycle(port, generation);
    return {
      url: `http://127.0.0.1:${port}/#token=${encodeURIComponent(session.token)}`,
      session,
    };
  }

  private expectedOrigin(): string {
    if (this.port === undefined) throw new Error("HTTP server has not started.");
    return `http://127.0.0.1:${this.port}`;
  }

  private validateRequestEnvelope(request: IncomingMessage, writeRequest: boolean): void {
    if (request.headers.host !== `127.0.0.1:${this.port}`) throw new WorkbenchHttpError("HOST_FORBIDDEN", "Invalid Host header.");
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== this.expectedOrigin()) throw new WorkbenchHttpError("ORIGIN_FORBIDDEN", "Invalid Origin header.");
    if (writeRequest && origin !== this.expectedOrigin()) throw new WorkbenchHttpError("ORIGIN_FORBIDDEN", "Write requests require the exact local Origin.");
  }

  private authenticate(request: IncomingMessage): WorkbenchSession {
    const authorization = request.headers.authorization ?? "";
    if (!authorization.startsWith("Bearer ")) throw new WorkbenchHttpError("SESSION_AUTH_INVALID", "Missing session authorization.");
    const session = this.sessions.get(authorization.slice("Bearer ".length));
    if (!session) throw new WorkbenchHttpError("SESSION_AUTH_INVALID", "Session authorization is invalid or expired.");
    return session;
  }

  private async approveWrite(
    session: WorkbenchSession,
    category: "commit" | "add" | "operation" | "conflict",
    previewId: string,
  ): Promise<ApprovedWrite> {
    const key = `${session.id}\0${previewId}`;
    if (this.writePreviewReservations.has(key)) {
      throw new Error("Execution is already running for this SVN write preview.");
    }
    let approvalRequest: WriteApprovalRequest;
    try {
      approvalRequest = this.service.writeApprovalRequest(session.id, previewId, category);
      requireWriteOperationAudit(approvalRequest.kind);
    } catch (error) {
      this.service.discardWritePreview(session.id, previewId);
      throw error;
    }
    const reservation = { key, owner: Symbol(previewId) };
    this.writePreviewReservations.set(key, reservation.owner);
    try {
      await this.writeApprovalGate.approve(approvalRequest);
    } catch (error) {
      if (this.releaseWritePreviewReservation(reservation)) {
        this.service.discardWritePreview(session.id, previewId);
      }
      throw error;
    }
    return { approval: approvalRequest, reservation };
  }

  private createApprovedJob<TResult>(
    session: WorkbenchSession,
    previewId: string,
    reservation: WritePreviewReservation,
    definition: Omit<OperationJobDefinition<TResult>, "sessionId"> & { resourceKey: string },
  ) {
    if (this.writePreviewReservations.get(reservation.key) !== reservation.owner) {
      throw new Error("The approved SVN write preview reservation is no longer active.");
    }
    const run = definition.run;
    let jobId: string | undefined;
    try {
      if (!this.sessions.isActive(session)) {
        throw new Error("The workbench session expired before the approved SVN job could start.");
      }
      const job = this.jobs.create({
        ...definition,
        sessionId: session.id,
        // the guard serializes writes by the exact local resource
        // they touch, matching the service's own `withResourceWrite` mutex.
        // A write inside the active working copy is keyed by that copy's root,
        // so independently checked-out copies never wait on each other; a
        // checkout writes outside the active copy and is keyed by the
        // destination its preview already resolved.
        resourceKey: definition.resourceKey,
        // The plan id of an approved write job is the preview that authorized
        // it, so a retried preview produces a distinct job plan lineage.
        planId: previewId,
        run: async (context) => {
          try {
            return await run(context);
          } finally {
            if (jobId) this.reservedWriteJobs.delete(jobId);
            this.releaseWritePreviewReservation(reservation);
          }
        },
      });
      jobId = job.id;
      this.reservedWriteJobs.set(job.id, {
        sessionId: session.id,
        previewId,
        reservation,
      });
      return job;
    } catch (error) {
      if (this.releaseWritePreviewReservation(reservation)) {
        this.service.discardWritePreview(session.id, previewId);
      }
      throw error;
    }
  }

  private releaseWritePreviewReservation(reservation: WritePreviewReservation): boolean {
    if (this.writePreviewReservations.get(reservation.key) !== reservation.owner) return false;
    this.writePreviewReservations.delete(reservation.key);
    return true;
  }

  private clearWritePreviewReservations(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.writePreviewReservations.keys()) {
      if (key.startsWith(prefix)) this.writePreviewReservations.delete(key);
    }
    for (const [jobId, reserved] of this.reservedWriteJobs) {
      if (reserved.sessionId === sessionId) this.reservedWriteJobs.delete(jobId);
    }
  }

  private discardQueuedWriteJobReservation(sessionId: string, jobId: string): void {
    const reserved = this.reservedWriteJobs.get(jobId);
    if (!reserved || reserved.sessionId !== sessionId) return;
    this.reservedWriteJobs.delete(jobId);
    if (this.releaseWritePreviewReservation(reserved.reservation)) {
      this.service.discardWritePreview(sessionId, reserved.previewId);
    }
  }

  private async sendCancelableJson<T>(
    request: IncomingMessage,
    response: ServerResponse,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<void> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    request.once("aborted", cancel);
    response.once("close", cancel);
    if (request.aborted) controller.abort();
    try {
      const value = await task(controller.signal);
      if (!controller.signal.aborted && !response.destroyed && !response.writableEnded) {
        sendJson(response, 200, value);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      request.removeListener("aborted", cancel);
      response.removeListener("close", cancel);
    }
  }

  private async sendCancelableRefreshOverview(
    request: IncomingMessage,
    response: ServerResponse,
    task: (signal: AbortSignal, progress: Required<RefreshOverviewProgress>) => Promise<RefreshOverview>,
  ): Promise<void> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    request.once("aborted", cancel);
    response.once("close", cancel);
    if (request.aborted) controller.abort();
    const writable = () => !controller.signal.aborted && !response.destroyed && !response.writableEnded;
    const writeLine = (value: unknown) => {
      if (!response.headersSent) {
        response.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" });
      }
      response.write(`${JSON.stringify(value)}\n`);
    };
    try {
      const overview = await task(controller.signal, {
        onLocal: (snapshot) => { if (writable()) writeLine({ type: "local", snapshot }); },
        onConflicts: (conflicts) => { if (writable()) writeLine({ type: "conflicts", conflicts }); },
      });
      if (writable()) {
        const { local: _local, ...rest } = overview;
        writeLine({ type: "overview", ...rest });
        response.end();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!response.headersSent) throw error;
      if (writable()) {
        writeLine({ type: "error", ...httpErrorBody(error, error instanceof Error ? error.message : "Unexpected server error.") });
        response.end();
      }
    } finally {
      request.removeListener("aborted", cancel);
      response.removeListener("close", cancel);
    }
  }

  private async withSessionCredentials<T>(
    sessionId: string,
    action: (credentials: SvnCredentials | undefined) => Promise<T>,
    repositoryRoot?: string,
  ): Promise<T> {
    const credentials = this.credentials.acquire(sessionId, repositoryRoot);
    try {
      return await action(credentials);
    } finally {
      this.credentials.release(credentials);
    }
  }

  private async withCurrentRepositoryCredentials<T>(
    session: WorkbenchSession,
    action: (credentials: SvnCredentials | undefined) => Promise<T>,
  ): Promise<T> {
    const repositoryRoot = session.info?.repositoryRoot;
    const useScopedLease = Boolean(
      repositoryRoot && this.credentials.summary(session.id, repositoryRoot).configured,
    );
    return this.withSessionCredentials(session.id, action, useScopedLease ? repositoryRoot : undefined);
  }

  private sessionResponse(session: WorkbenchSession) {
    return {
      sessionId: session.id,
      workingCopyId: session.workingCopyId,
      mode: session.mode,
      basePath: session.basePath,
      readOnly: session.readOnly,
      ...(session.info ? { info: session.info } : {}),
      createdAt: session.createdAt,
    };
  }

  private async workingCopyList(session: WorkbenchSession) {
    const allowedIds = new Set(this.sessions.allowedWorkingCopyIds(session));
    const decorateEntry = (
      entry: WorkingCopyRegistryEntry,
      registrationMissing = false,
    ) => {
        const authorizedScope = this.sessions.authorizedWorkingCopyScope(session, entry.id);
        const liveSession = this.sessions.sessionForWorkingCopy(session, entry.id);
        const latestJob = liveSession
          ? this.jobs.list(liveSession.id).at(-1)
          : undefined;
        return {
          ...entry,
          ...(authorizedScope ? { scopePath: authorizedScope } : {}),
          sessionOpen: Boolean(liveSession),
          ...(liveSession ? { readOnly: liveSession.readOnly } : {}),
          ...(latestJob
            ? {
                activity: {
                  jobId: latestJob.id,
                  kind: latestJob.kind,
                  state: latestJob.state,
                  createdAt: latestJob.createdAt,
                  ...(latestJob.finishedAt ? { finishedAt: latestJob.finishedAt } : {}),
                },
              }
            : {}),
          ...(registrationMissing ? { registrationMissing: true } : {}),
        };
      };
    const entries = (await this.workingCopies.list())
      .filter((entry) => allowedIds.has(entry.id))
      .map((entry) => decorateEntry(entry));
    if (
      session.workingCopyId
      && session.info
      && allowedIds.has(session.workingCopyId)
      && !entries.some((entry) => entry.id === session.workingCopyId)
    ) {
      entries.unshift(decorateEntry({
        id: session.workingCopyId,
        label: path.basename(session.info.workingCopyRoot) || session.info.workingCopyRoot,
        scopePath: this.sessions.authorizedWorkingCopyScope(session, session.workingCopyId)
          ?? session.info.scopePath,
        workingCopyRoot: session.info.workingCopyRoot,
        repositoryRoot: session.info.repositoryRoot,
        repositoryUrl: session.info.repositoryUrl,
        repositoryUuid: session.info.repositoryUuid,
        pinned: false,
        createdAt: session.createdAt,
        lastOpenedAt: session.lastSeenAt,
      }, true));
    }
    return {
      activeWorkingCopyId: session.workingCopyId,
      entries,
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", this.expectedOrigin());
    const isWrite = method === "POST" && url.pathname.startsWith("/api/");
    this.validateRequestEnvelope(request, isWrite);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'",
    );

    if (url.pathname === "/healthz" && method === "GET") {
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      await this.serveStatic(url.pathname, response);
      return;
    }
    const session = this.authenticate(request);
    if (url.pathname === "/api/runtime/lease" && method === "GET") {
      this.runtimeLeases.add(response);
      response.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
      response.write('{"connected":true}\n');
      const heartbeat = setInterval(() => {
        if (this.sessions.get(session.token) !== session) response.end();
        else response.write('{}\n');
      }, 10_000);
      response.once("close", () => { clearInterval(heartbeat); this.runtimeLeases.delete(response); });
      return;
    }
    const scopePath = session.info?.scopePath;
    const requireScope = () => {
      if (!scopePath) throw new Error("This session does not have an active SVN working copy.");
      return scopePath;
    };
    // the working-copy root is the concurrency key of a local write,
    // and it is the same value the service's own write mutex resolves.
    const requireWorkingCopyRoot = () => {
      const workingCopyRoot = session.info?.workingCopyRoot;
      if (!workingCopyRoot) throw new Error("This session does not have an active SVN working copy.");
      return workingCopyRoot;
    };
    // Folders left out of the Changes view; operations never receive them.
    const unfollowedForChanges = async () => {
      const workingCopyRoot = session.info?.workingCopyRoot;
      return workingCopyRoot ? this.changeFocus.unfollowedAbsolutePaths(workingCopyRoot) : [];
    };
    const requireWritableSession = () => {
      if (session.readOnly) throw new Error("This session is protected as read-only by its host policy.");
    };
    const requireAutomationContext = () => {
      if (!session.workingCopyId || !session.info?.workingCopyRoot) {
        throw new Error("Automation scripts require an active registered working copy.");
      }
      return {
        workingCopyId: session.workingCopyId,
        workingCopyRoot: session.info.workingCopyRoot,
      };
    };
    const jobExecution = (
      context: Parameters<OperationJobDefinition<unknown>["run"]>[0],
      credentials: SvnCredentials | undefined,
    ) => ({
        signal: context.signal,
        ...(credentials ? { credentials } : {}),
        onStdoutLine: (line: string) => context.stdout(line),
        onStderrLine: (line: string) => context.stderr(line),
        onProgress: (update: { phase: string; message: string; currentPath?: string }) => context.report(update),
      });

    if (url.pathname === "/api/session" && method === "GET") {
      sendJson(response, 200, this.sessionResponse(session));
    } else if (url.pathname === "/api/svn-environment" && method === "GET") {
      sendJson(response, 200, await this.service.environment());
    } else if (url.pathname === "/api/working-copies" && method === "GET") {
      sendJson(response, 200, await this.workingCopyList(session));
    } else if (url.pathname === "/api/working-copies/activate" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["id"], "Working-copy activation");
      if (typeof body.id !== "string") throw new Error("Working-copy registry ID is required.");
      const workingCopyId = body.id;
      if (!this.sessions.allowedWorkingCopyIds(session).includes(workingCopyId)) {
        throw new Error("This working copy is not authorized for the current workbench window.");
      }
      const activation = await this.sessions.withWorkingCopyEntryLocks([workingCopyId], async () => {
        const entry = await this.workingCopies.get(workingCopyId);
        if (!entry) throw new Error("Registered working copy was not found.");
        const authorizedScope = this.sessions.authorizedWorkingCopyScope(session, workingCopyId);
        if (!authorizedScope) {
          throw new Error("This working copy is not authorized for the current workbench window.");
        }
        const prepared = await prepareWorkingCopyRegistryInfo(
          await this.service.info(authorizedScope),
        );
        if (prepared.id !== entry.id) {
          throw new Error("Registered working-copy identity no longer matches its local path.");
        }
        const activated = await this.sessions.activateWorkingCopy(session, entry.id, prepared.info);
        let refreshed = entry;
        let workbenchWarning: string | undefined;
        try {
          refreshed = await this.workingCopies.registerPrepared(prepared);
        } catch (error) {
          const diagnostic = error instanceof Error ? error.message : "Unknown registry error.";
          workbenchWarning =
            `Working copy opened, but its manager metadata could not be refreshed: ${diagnostic}`;
        }
        return { activated, refreshed, workbenchWarning };
      });
      sendJson(response, 200, {
        token: activation.activated.token,
        session: this.sessionResponse(activation.activated),
        entry: activation.refreshed,
        ...(activation.workbenchWarning ? { workbenchWarning: activation.workbenchWarning } : {}),
      });
    } else if (url.pathname === "/api/working-copies/update" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["id", "label", "pinned"], "Working-copy metadata");
      if (typeof body.id !== "string") throw new Error("Working-copy registry ID is required.");
      const workingCopyId = body.id;
      if (!this.sessions.allowedWorkingCopyIds(session).includes(workingCopyId)) {
        throw new Error("This working copy is not authorized for the current workbench window.");
      }
      if (body.label !== undefined && typeof body.label !== "string") {
        throw new Error("Working-copy label must be a string.");
      }
      if (body.pinned !== undefined && typeof body.pinned !== "boolean") {
        throw new Error("Working-copy pinned state must be a boolean.");
      }
      if (body.label === undefined && body.pinned === undefined) {
        throw new Error("Working-copy metadata update is required.");
      }
      const registryUpdate: { label?: string; pinned?: boolean } = {};
      if (typeof body.label === "string") registryUpdate.label = body.label;
      if (typeof body.pinned === "boolean") registryUpdate.pinned = body.pinned;
      sendJson(response, 200, await this.sessions.withWorkingCopyEntryLocks([workingCopyId], () =>
        this.workingCopies.update(workingCopyId, registryUpdate)));
    } else if (url.pathname === "/api/working-copies/select" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["locale"], "Working-copy selection");
      const locale = nativePickerLocale(body);
      await this.sendCancelableJson(request, response, async (signal) => {
        const selectedPath = await this.workingCopyPicker.pick(signal, locale);
        if (!selectedPath) return { cancelled: true };
        const prepared = await prepareWorkingCopyRegistryInfo(
          await this.service.info(selectedPath, signal),
        );
        signal.throwIfAborted();
        const selected = await this.sessions.withWorkingCopyEntryLocks([prepared.id], async () => {
          signal.throwIfAborted();
          const registered = await this.workingCopies.registerPrepared(prepared);
          this.sessions.allowWorkingCopy(session, registered.id, prepared.info.scopePath);
          try {
            const activated = await this.sessions.activateWorkingCopy(
              session,
              registered.id,
              prepared.info,
            );
            return { registered, activated };
          } catch (error) {
            const diagnostic = error instanceof Error ? error.message : "Unknown activation error.";
            return {
              registered,
              workbenchWarning:
                `Working copy was added to the manager, but it could not be opened yet: ${diagnostic}`,
            };
          }
        });
        return {
          cancelled: false,
          entry: selected.registered,
          ...(selected.activated
            ? {
                token: selected.activated.token,
                session: this.sessionResponse(selected.activated),
              }
            : {}),
          ...(selected.workbenchWarning
            ? { workbenchWarning: selected.workbenchWarning }
            : {}),
        };
      });
    } else if (url.pathname === "/api/working-copies/relink" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["id"], "Working-copy relink");
      if (typeof body.id !== "string") throw new Error("Working-copy registry ID is required.");
      const workingCopyId = body.id;
      if (!this.sessions.allowedWorkingCopyIds(session).includes(workingCopyId)) {
        throw new Error("This working copy is not authorized for the current workbench window.");
      }
      if (session.workingCopyId === workingCopyId) {
        throw new Error("Switch to another working copy before relinking the active entry.");
      }
      this.sessions.assertRegistrationMutable(session, workingCopyId);
      if (!await this.workingCopies.get(workingCopyId)) throw new Error("Registered working copy was not found.");
      await this.sendCancelableJson(request, response, async (signal) => {
        const selectedPath = await this.workingCopyPicker.pick(signal);
        if (!selectedPath) return { cancelled: true };
        const prepared = await prepareWorkingCopyRegistryInfo(
          await this.service.info(selectedPath, signal),
        );
        signal.throwIfAborted();
        const relinked = await this.sessions.withWorkingCopyEntryLocks([workingCopyId, prepared.id], async () => {
          signal.throwIfAborted();
          this.sessions.assertRegistrationMutable(session, workingCopyId);
          const previousScope = this.sessions.authorizedWorkingCopyScope(session, workingCopyId);
          if (!previousScope) {
            throw new Error("This working copy is not authorized for the current workbench window.");
          }
          const revocation = this.sessions.beginWorkingCopyRevocation(session, workingCopyId);
          const registered = await this.workingCopies.relinkPrepared(workingCopyId, prepared).catch((error) => {
            this.sessions.cancelWorkingCopyRevocation(session, revocation);
            throw error;
          });
          this.sessions.commitWorkingCopyRevocation(session, revocation);
          this.sessions.allowWorkingCopy(session, registered.id, prepared.info.scopePath);
          try {
            const activated = await this.sessions.activateWorkingCopy(
              session,
              registered.id,
              prepared.info,
            );
            return { registered, activated };
          } catch (error) {
            const diagnostic = error instanceof Error ? error.message : "Unknown activation error.";
            return {
              registered,
              workbenchWarning:
                `Working-copy registration was relinked, but it could not be opened yet: ${diagnostic}`,
            };
          }
        });
        return {
          cancelled: false,
          replacedId: workingCopyId,
          entry: relinked.registered,
          ...(relinked.activated
            ? {
                token: relinked.activated.token,
                session: this.sessionResponse(relinked.activated),
              }
            : {}),
          ...(relinked.workbenchWarning
            ? { workbenchWarning: relinked.workbenchWarning }
            : {}),
        };
      });
    } else if (url.pathname === "/api/working-copies/forget" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["id"], "Working-copy removal");
      if (typeof body.id !== "string") throw new Error("Working-copy registry ID is required.");
      const workingCopyId = body.id;
      if (!this.sessions.allowedWorkingCopyIds(session).includes(workingCopyId)) {
        throw new Error("This working copy is not authorized for the current workbench window.");
      }
      if (session.workingCopyId === workingCopyId) {
        throw new Error("Switch to another working copy before removing the active entry from the manager.");
      }
      const removed = await this.sessions.withWorkingCopyEntryLocks([workingCopyId], async () => {
        this.sessions.assertRegistrationMutable(session, workingCopyId);
        const previousScope = this.sessions.authorizedWorkingCopyScope(session, workingCopyId);
        if (!previousScope) {
          throw new Error("This working copy is not authorized for the current workbench window.");
        }
        const revocation = this.sessions.beginWorkingCopyRevocation(session, workingCopyId);
        const forgotten = await this.workingCopies.forget(workingCopyId).catch((error) => {
          this.sessions.cancelWorkingCopyRevocation(session, revocation);
          throw error;
        });
        this.sessions.commitWorkingCopyRevocation(session, revocation);
        return forgotten;
      });
      sendJson(response, 200, { removed });
    } else if (url.pathname === "/api/credentials" && method === "GET") {
      sendJson(response, 200, this.credentials.summary(session.id));
    } else if (url.pathname === "/api/credentials" && method === "POST") {
      const body = await readCredentialBody(request);
      if (typeof body.username !== "string" || typeof body.password !== "string") {
        throw new Error("SVN username and password are required strings.");
      }
      if (body.repositoryRoot !== undefined && typeof body.repositoryRoot !== "string") {
        throw new Error("SVN credential repository root must be a string.");
      }
      sendJson(
        response,
        200,
        this.credentials.set(session.id, body.username, body.password, body.repositoryRoot),
      );
    } else if (url.pathname === "/api/credentials/clear" && method === "POST") {
      await readJsonBody(request);
      this.credentials.clear(session.id);
      sendJson(response, 200, this.credentials.summary(session.id));
    } else if (url.pathname === "/api/automation" && method === "GET") {
      const { workingCopyId } = requireAutomationContext();
      sendJson(response, 200, await this.automationProfiles.list(workingCopyId));
    } else if (url.pathname === "/api/automation/select" && method === "POST") {
      requireWriteOperationAudit("automation-profile-mutation");
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["locale"], "Automation script selection");
      const locale = nativePickerLocale(body);
      const { workingCopyId } = requireAutomationContext();
      await this.sendCancelableJson(request, response, async (signal) => {
        const selectedPath = await this.scriptPicker.pick(signal, locale);
        if (!selectedPath) return { cancelled: true as const, profiles: await this.automationProfiles.list(workingCopyId) };
        if (!this.sessions.isActive(session)) {
          throw new Error("The workbench session expired while choosing an automation script.");
        }
        return {
          cancelled: false as const,
          profiles: await this.automationProfiles.add(workingCopyId, selectedPath),
        };
      });
    } else if (url.pathname === "/api/automation/default" && method === "POST") {
      requireWriteOperationAudit("automation-profile-mutation");
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["profileId"], "Automation default selection");
      if (typeof body.profileId !== "string") throw new Error("Automation script profile ID is required.");
      const { workingCopyId } = requireAutomationContext();
      sendJson(response, 200, await this.automationProfiles.setDefault(workingCopyId, body.profileId));
    } else if (url.pathname === "/api/automation/profile" && method === "POST") {
      requireWriteOperationAudit("automation-profile-mutation");
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["profileId", "label"], "Automation profile update");
      if (typeof body.profileId !== "string" || typeof body.label !== "string") {
        throw new Error("Automation script profile ID and name are required.");
      }
      const { workingCopyId } = requireAutomationContext();
      sendJson(response, 200, await this.automationProfiles.rename(workingCopyId, body.profileId, body.label));
    } else if (url.pathname === "/api/automation/remove" && method === "POST") {
      requireWriteOperationAudit("automation-profile-mutation");
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["profileId"], "Automation profile removal");
      if (typeof body.profileId !== "string") throw new Error("Automation script profile ID is required.");
      const { workingCopyId } = requireAutomationContext();
      sendJson(response, 200, await this.automationProfiles.remove(workingCopyId, body.profileId));
    } else if (url.pathname === "/api/automation/edit" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["profileId"], "Automation script editor");
      if (typeof body.profileId !== "string") throw new Error("Automation script profile ID is required.");
      const { workingCopyId } = requireAutomationContext();
      const profile = await this.automationProfiles.revalidate(await this.automationProfiles.get(workingCopyId, body.profileId));
      await this.automationRunner.openForEditing(profile.scriptPath);
      sendJson(response, 200, { opened: true });
    } else if (url.pathname === "/api/automation/run" && method === "POST") {
      requireWriteOperationAudit("automation-run");
      requireWritableSession();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["profileId"], "Automation script run");
      if (body.profileId !== undefined && typeof body.profileId !== "string") {
        throw new Error("Automation script profile ID is invalid.");
      }
      const { workingCopyId, workingCopyRoot } = requireAutomationContext();
      if (!this.sessions.isActive(session)) throw new Error("The workbench session expired before the automation script could start.");
      const profile = await this.automationProfiles.revalidate(
        await this.automationProfiles.get(workingCopyId, typeof body.profileId === "string" ? body.profileId : undefined),
      );
      const job = this.jobs.create({
        sessionId: session.id,
        kind: "automation-script",
        subject: "automation script",
        run: async (context) => {
          context.report({ phase: "running", message: `Running ${profile.label}.` });
          await this.automationRunner.run({
            scriptPath: profile.scriptPath,
            extension: profile.extension,
            workingDirectory: workingCopyRoot,
            signal: context.signal,
            onStdoutLine: context.stdout,
            onStderrLine: context.stderr,
          });
          context.markOperationCompleted();
          try {
            const recorded = await this.automationProfiles.markRun(workingCopyId, profile.id);
            if (!recorded) {
              context.stderr(
                "Automation script completed, but its profile was removed before run history could be updated.",
              );
            }
          } catch {
            context.stderr(
              "Automation script completed, but its run history could not be saved.",
            );
          }
          return { kind: "automation-script", profileId: profile.id, profileLabel: profile.label };
        },
      });
      sendJson(response, 202, job);
    } else if (url.pathname === "/api/preferences" && method === "GET") {
      sendJson(response, 200, await this.preferences.read());
    } else if (url.pathname === "/api/preferences" && method === "POST") {
      const body = await readJsonBody(request);
      if (!isUiPreferenceKey(body.key)) throw new Error("UI preference key is invalid.");
      if (!isUiPreferenceValue(body.key, body.value)) throw new Error("UI preference value is invalid.");
      sendJson(response, 200, await this.preferences.set(body.key, body.value));
    } else if (url.pathname === "/api/update-status" && method === "GET") {
      sendJson(response, 200, await this.updates.status());
    } else if (url.pathname === "/api/update-check" && method === "POST") {
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["manual"], "Update check");
      const manual = body.manual === true;
      // Automatic checks honor the user's switch; a manual check always runs.
      if (!manual && !(await this.preferences.read()).updateCheckEnabled) sendJson(response, 200, await this.updates.status());
      else sendJson(response, 200, await this.updates.check(manual));
    } else if (url.pathname === "/api/update-seen" && method === "POST") {
      sendJson(response, 200, await this.updates.markSeen());
    } else if (url.pathname === "/api/update-open" && method === "POST") {
      await openReleasePage();
      sendJson(response, 200, { opened: true });
    } else if (url.pathname === "/api/commit-list" && method === "GET") {
      requireScope();
      sendJson(response, 200, await this.commitPreparation.list(session.info!));
    } else if (url.pathname === "/api/commit-list/message-buffers" && method === "GET") {
      requireScope();
      sendJson(response, 200, await this.commitPreparation.messageBuffers(session.info!));
    } else if (url.pathname === "/api/commit-list/message-buffers" && method === "POST") {
      requireWritableSession();
      requireScope();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["mode", "editorId", "revision", "baseRevision", "message"], "Commit message recovery");
      if (typeof body.editorId !== "string" || typeof body.revision !== "number") throw new Error("An editor identity and revision are required.");
      if (body.mode === "save") {
        if (body.baseRevision !== null && typeof body.baseRevision !== "number") throw new Error("A base draft revision is required.");
        sendJson(response, 200, await this.commitPreparation.saveMessageBuffer(session.info!, {
          editorId: body.editorId, revision: body.revision, baseRevision: body.baseRevision, message: validateCommitMessage(body.message),
        }));
      } else if (body.mode === "remove") {
        sendJson(response, 200, await this.commitPreparation.removeMessageBuffer(session.info!, body.editorId, body.revision));
      } else throw new Error("Commit message recovery mode is invalid.");
    } else if (url.pathname === "/api/commit-list/message" && method === "POST") {
      requireWritableSession();
      requireScope();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["message", "expectedRevision"], "Commit draft message");
      if (typeof body.expectedRevision !== "number") throw new Error("A draft revision is required.");
      sendJson(response, 200, await this.commitPreparation.updateMessage(session.info!, body.expectedRevision, validateCommitMessage(body.message)));
    } else if (url.pathname === "/api/commit-list/change" && method === "POST") {
      requireWritableSession();
      requireScope();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["mode", "paths"], "Commit list change");
      if (body.mode !== "add" && body.mode !== "remove") throw new Error("Commit list mode must be add or remove.");
      sendJson(response, 200, await this.commitPreparation.change(session.info!, body.mode, stringArray(body.paths)));
    } else if (url.pathname === "/api/commit-list/add-exact" && method === "POST") {
      requireWritableSession();
      requireScope();
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["paths", "includeInCommitList"], "Exact SVN add");
      sendJson(response, 200, await this.commitPreparation.addExact(session.info!, stringArray(body.paths), booleanBody(body.includeInCommitList, false, "includeInCommitList")));
    } else if (url.pathname === "/api/status" && method === "GET") {
      const unfollowedPaths = await unfollowedForChanges();
      await this.sendCancelableJson(request, response, (signal) =>
        this.service.status(requireScope(), { signal }, session.info, { unfollowedPaths }));
    } else if (url.pathname === "/api/change-focus" && method === "GET") {
      sendJson(response, 200, { unfollowed: await this.changeFocus.unfollowed(requireWorkingCopyRoot()) });
    } else if (url.pathname === "/api/change-focus" && method === "POST") {
      // A local view setting, never an SVN change, so read-only sessions may
      // use it too. The folder is resolved against the active scope.
      const body = await readJsonBody(request);
      requireOnlyBodyKeys(body, ["unfollow", "follow"], "Change focus");
      const workingCopyRoot = requireWorkingCopyRoot();
      let unfollowed: string[];
      if (typeof body.unfollow === "string" && body.follow === undefined) {
        const absolutePath = await resolvePathWithin(body.unfollow, requireScope(), workingCopyRoot);
        unfollowed = await this.changeFocus.unfollow(workingCopyRoot, absolutePath);
      } else if (typeof body.follow === "string" && body.unfollow === undefined) {
        unfollowed = await this.changeFocus.follow(workingCopyRoot, body.follow);
      } else throw new Error("Change focus needs exactly one folder to follow or unfollow.");
      sendJson(response, 200, { unfollowed });
    } else if (url.pathname === "/api/conflicts" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.service.conflicts(requireScope(), { signal }, session.info));
    } else if (url.pathname === "/api/recovery" && method === "GET") {
      // a read-only view of the stored copies and their footprint.
      // Only scope-relative target paths cross this boundary; absolute source
      // paths, the working-copy root, and session ids stay in the manifest.
      sendJson(response, 200, await this.service.recoveryOverview());
    } else if (url.pathname === "/api/local-paths" && method === "GET") {
      // one directory level of the active scope, so Lock, Move, and
      // Rename can reach a clean file that `svn status` never reports. It is
      // read-only and grants nothing: the chosen path is re-resolved and
      // re-validated by the write that is previewed and confirmed afterwards.
      const relativePath = url.searchParams.get("path") ?? ".";
      await this.sendCancelableJson(request, response, (signal) =>
        this.service.listLocalPaths(requireScope(), relativePath, { signal }, session.info));
    } else if (url.pathname === "/api/repository-status" && method === "GET") {
      const includeExternals = booleanQuery(url.searchParams.get("includeExternals"), false, "includeExternals");
      await this.sendCancelableJson(request, response, (signal) =>
        this.withSessionCredentials(session.id, (credentials) =>
          this.service.repositoryStatus(requireScope(), { includeExternals }, {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/refresh-overview" && method === "GET") {
      const includeExternals = booleanQuery(url.searchParams.get("includeExternals"), false, "includeExternals");
      // NDJSON: the local snapshot and then the conflict inventory are written
      // as soon as each is ready, then the rest of the overview. An error before the first line is an ordinary
      // JSON error response; an error after it is a final `error` line.
      await this.sendCancelableRefreshOverview(request, response, (signal, progress) =>
        this.withSessionCredentials(session.id, async (credentials) =>
          this.service.refreshOverview(requireScope(), { includeExternals, unfollowedPaths: await unfollowedForChanges() }, {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info, progress)));
    } else if (url.pathname === "/api/diff" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.service.diff(requireScope(), url.searchParams.get("path") ?? "", signal, session.info));
    } else if (url.pathname === "/api/revision-diff" && method === "GET") {
      const revision = requiredPositiveInteger(url.searchParams.get("revision"), "Revision");
      await this.sendCancelableJson(request, response, (signal) =>
        this.withSessionCredentials(session.id, (credentials) =>
          this.service.revisionDiff(requireScope(), revision, {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/log" && method === "GET") {
      const limit = positiveIntegerQuery(url.searchParams.get("limit"), 100, "Log limit");
      const startRevisionInput = url.searchParams.get("startRevision");
      const startRevision = startRevisionInput === null || startRevisionInput === ""
        ? undefined
        : positiveIntegerQuery(startRevisionInput, 1, "Log start revision");
      await this.sendCancelableJson(request, response, (signal) =>
        this.withSessionCredentials(session.id, (credentials) =>
          this.service.log(
            requireScope(),
            limit,
            startRevision,
            { signal, ...(credentials ? { credentials } : {}) },
            session.info,
          )));
    } else if (url.pathname === "/api/blame" && method === "GET") {
      const startRevision = optionalRevisionQuery(url.searchParams.get("startRevision"), "Blame start revision");
      const endRevision = optionalRevisionQuery(url.searchParams.get("endRevision"), "Blame end revision");
      await this.sendCancelableJson(request, response, (signal) =>
        this.withCurrentRepositoryCredentials(session, (credentials) =>
          this.service.blame(
            requireScope(),
            url.searchParams.get("path") ?? "",
            {
              ...(startRevision === undefined ? {} : { startRevision }),
              ...(endRevision === undefined ? {} : { endRevision }),
            },
            { signal, ...(credentials ? { credentials } : {}) },
            session.info,
          )));
    } else if (url.pathname === "/api/properties" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.withCurrentRepositoryCredentials(session, (credentials) =>
          this.service.properties(
            requireScope(),
            url.searchParams.get("path") ?? ".",
            { signal, ...(credentials ? { credentials } : {}) },
            session.info,
          )));
    } else if (url.pathname === "/api/patch/export" && method === "POST") {
      const body = await readJsonBody(request);
      await this.sendCancelableJson(request, response, (signal) =>
        this.withCurrentRepositoryCredentials(session, (credentials) =>
          this.service.exportPatch(
            requireScope(),
            stringArray(body.paths),
            { signal, ...(credentials ? { credentials } : {}) },
            session.info,
          )));
    } else if (url.pathname === "/api/reveal-path" && method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.path !== "string") throw new Error("A local path is required.");
      const info = await this.service.info(requireScope());
      if (info.workingCopyRoot !== session.info?.workingCopyRoot || info.repositoryUuid !== session.info.repositoryUuid
        || info.repositoryRoot !== session.info.repositoryRoot || info.repositoryUrl !== session.info.repositoryUrl) {
        throw new Error("The active working copy has changed. Reopen it before locating files.");
      }
      const target = await resolveExplorerTarget(info, body.path);
      await this.revealInExplorer(target);
      sendJson(response, 200, target);
    } else if (url.pathname === "/api/file-icons" && method === "POST") {
      const body = await readJsonBody(request);
      sendJson(response, 200, { icons: await this.fileIcons.resolve(stringArray(body.keys, "keys")) });
    } else if (/^\/api\/revision\/\d+$/.test(url.pathname) && method === "GET") {
      const revision = requiredPositiveInteger(url.pathname.split("/").at(-1), "Revision");
      await this.sendCancelableJson(request, response, (signal) =>
        this.withSessionCredentials(session.id, (credentials) =>
          this.service.revision(requireScope(), revision, {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/repository/list" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.withCurrentRepositoryCredentials(session, (credentials) =>
          this.service.repositoryList(requireScope(), repositoryBrowseRequest(url), {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/repository/file" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.withCurrentRepositoryCredentials(session, (credentials) =>
          this.service.repositoryFile(requireScope(), repositoryBrowseRequest(url), {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/conflict" && method === "GET") {
      await this.sendCancelableJson(request, response, (signal) =>
        this.withSessionCredentials(session.id, (credentials) =>
          this.service.conflict(requireScope(), url.searchParams.get("path") ?? "", {
            signal,
            ...(credentials ? { credentials } : {}),
          }, session.info)));
    } else if (url.pathname === "/api/conflict/preview" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request, MAX_CONFLICT_JSON_BODY_BYTES);
      sendJson(response, 200, await this.withSessionCredentials(session.id, (credentials) =>
        this.service.previewConflictEdit(
          session.id,
          requireScope(),
          conflictEditRequest(body),
          credentials ? { credentials } : {},
          session.info,
        )));
    } else if (url.pathname === "/api/conflict/execute" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const previewId = String(body.previewId ?? "");
      const approved = await this.approveWrite(session, "conflict", previewId);
      const job = this.createApprovedJob(session, previewId, approved.reservation, {
        kind: "conflict-edit",
        resourceKey: requireWorkingCopyRoot(),
        resultMayBePartialOnInterruption: true,
        run: (context) => this.withSessionCredentials(session.id, (credentials) =>
          this.service.executeConflictEdit(session.id, previewId, jobExecution(context, credentials))),
      });
      sendJson(response, 202, job);
    } else if (url.pathname === "/api/commit/preview" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const scope = requireScope();
      const draft = await this.commitPreparation.list(session.info!);
      if (body.draftRevision !== undefined && body.draftRevision !== draft.revision) throw new Error("Commit draft changed; read the current draft and review it again.");
      const requestedPaths = stringArray(body.paths);
      await this.sendCancelableJson(request, response, async (signal) => {
        const preview = await this.service.previewCommit(
          session.id,
          scope,
          requestedPaths,
          String(body.message ?? ""),
          session.info,
          signal,
        );
        if (draft.message.trim() === preview.message && draft.paths.length === requestedPaths.length
          && draft.paths.every((target) => requestedPaths.includes(target))) {
          await this.commitPreparation.assertRevision(session.info!, draft.revision);
          if (this.commitDraftPreviews.size >= 256) this.commitDraftPreviews.delete(this.commitDraftPreviews.keys().next().value!);
          this.commitDraftPreviews.set(preview.previewId, { revision: draft.revision, info: session.info! });
        }
        return preview;
      });
    } else if (url.pathname === "/api/commit/execute" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const previewId = String(body.previewId ?? "");
      const draft = this.commitDraftPreviews.get(previewId);
      if (draft) await this.commitPreparation.assertRevision(draft.info, draft.revision);
      const approved = await this.approveWrite(session, "commit", previewId);
      const job = this.createApprovedJob(session, previewId, approved.reservation, {
        kind: "commit",
        resourceKey: requireWorkingCopyRoot(),
        resultMayBePartialOnInterruption: true,
        remoteOutcomeNeedsVerificationOnInterruption: true,
        run: async (context) => {
          if (draft) await this.commitPreparation.assertRevision(draft.info, draft.revision);
          const result = await this.withSessionCredentials(session.id, (credentials) =>
            this.service.executeCommit(session.id, previewId, jobExecution(context, credentials)));
          this.commitDraftPreviews.delete(previewId);
          if (draft) {
            try { await this.commitPreparation.settle(draft.info, draft.revision); }
            catch { context.stderr("Commit succeeded, but the shared draft could not be cleared."); }
          }
          return result;
        },
      });
      sendJson(response, 202, job);
    } else if (url.pathname === "/api/add/preview" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const scope = requireScope();
      await this.sendCancelableJson(request, response, (signal) =>
        this.service.previewAdd(session.id, scope, stringArray(body.paths), session.info, signal));
    } else if (url.pathname === "/api/add/execute" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const previewId = String(body.previewId ?? "");
      const approved = await this.approveWrite(session, "add", previewId);
      const job = this.createApprovedJob(session, previewId, approved.reservation, {
        kind: "add",
        resourceKey: requireWorkingCopyRoot(),
        resultMayBePartialOnInterruption: true,
        run: (context) => this.withSessionCredentials(session.id, (credentials) =>
          this.service.executeAdd(session.id, previewId, jobExecution(context, credentials))),
      });
      sendJson(response, 202, job);
    } else if (url.pathname === "/api/operation/preview" && method === "POST") {
      const body = await readJsonBody(request, MAX_OPERATION_JSON_BODY_BYTES);
      const parsedOperation = operationRequest(body);
      requireWritableSession();
      const credentialRepositoryRoot = parsedOperation.kind === "relocate"
        ? parsedOperation.toRepositoryRoot
        : undefined;
      // A large selection can take a while to fingerprint locally, so the
      // client's request signal reaches every command the preview runs and a
      // withdrawn request stops the work instead of finishing it unread.
      const previewOperation = (signal: AbortSignal, credentials?: SvnCredentials) => this.service.previewOperation(
        session.id,
        session.basePath,
        scopePath,
        parsedOperation,
        { signal, ...(credentials ? { credentials } : {}) },
        session.info,
      );
      await this.sendCancelableJson(request, response, async (signal) => {
        const preview = parsedOperation.kind === "checkout"
          ? await previewOperation(signal)
          : await this.withSessionCredentials(
            session.id,
            (credentials) => previewOperation(signal, credentials),
            credentialRepositoryRoot,
          );
        return preview;
      });
    } else if (url.pathname === "/api/operation/execute" && method === "POST") {
      requireWritableSession();
      const body = await readJsonBody(request);
      const previewId = String(body.previewId ?? "");
      const approved = await this.approveWrite(session, "operation", previewId);
      const approval = approved.approval;
      const startedInCheckoutMode = session.mode === "checkout";
      const credentialRepositoryRoot = approval.kind === "relocate"
        ? this.service.operationCredentialRepositoryRoot(session.id, previewId)
        : undefined;
      const job = this.createApprovedJob(session, previewId, approved.reservation, {
        kind: approval.kind,
        // A checkout is the one write allowed outside the active working copy,
        // so it is keyed by the checkout base: every approved destination lives
        // inside it, and two independent checkouts still serialize on the base
        // rather than on an unrelated global lock.
        resourceKey: approval.kind === "checkout" ? session.basePath : requireWorkingCopyRoot(),
        resultMayBePartialOnInterruption: true,
        remoteOutcomeNeedsVerificationOnInterruption:
          approval.kind === "lock" || approval.kind === "unlock" || approval.kind === "branch" || approval.kind === "tag",
        run: async (context) => this.withSessionCredentials(session.id, async (credentials) => {
          let relocateStarted = false;
          const execution = jobExecution(context, credentials);
          const report = execution.onProgress;
          execution.onProgress = (update) => {
            if (approval.kind === "relocate" && update.phase === "relocate") relocateStarted = true;
            report(update);
          };
          try {
            const result = await this.service.executeOperation(session.id, previewId, execution);
            context.markOperationCompleted();
            if ("info" in result && result.info?.scopePath) {
              const checkoutLeavesCurrentSession = result.kind === "checkout" && !startedInCheckoutMode;
              let prepared: PreparedWorkingCopyRegistryInfo;
              try {
                prepared = await prepareWorkingCopyRegistryInfo(result.info);
              } catch (error) {
                if (checkoutLeavesCurrentSession) {
                  const diagnostic = error instanceof Error ? error.message : "Unknown working-copy identity error.";
                  return {
                    ...result,
                    workbenchWarning:
                      `SVN completed, but the Working Copy manager could not identify the new local entry: ${diagnostic}`,
                  };
                }
                this.credentials.clear(session.id);
                this.sessions.invalidateWorkingCopy(session);
                const diagnostic = error instanceof Error ? error.message : "Unknown working-copy identity error.";
                throw new Error(
                  `SVN ${result.kind} completed, but the active workbench session could not be reconciled and must be reopened: ${diagnostic}`,
                );
              }
              try {
                return await this.sessions.withWorkingCopyEntryLocks([prepared.id], async () => {
                  if (checkoutLeavesCurrentSession) {
                    this.sessions.allowWorkingCopy(session, prepared.id, prepared.info.scopePath);
                  } else {
                    await this.sessions.bindWorkingCopyInfo(session, prepared.id, prepared.info);
                  }
                  if (result.kind === "relocate") {
                    this.credentials.activateRepositoryRoot(session.id, prepared.info.repositoryRoot);
                  }
                  try {
                    await this.workingCopies.registerPrepared(prepared);
                  } catch (error) {
                    const diagnostic = error instanceof Error ? error.message : "Unknown registry error.";
                    return {
                      ...result,
                      workbenchWarning:
                        `SVN completed, but the Working Copy manager could not refresh its local entry: ${diagnostic}`,
                    };
                  }
                  return result;
                });
              } catch (error) {
                if (!checkoutLeavesCurrentSession) {
                  this.credentials.clear(session.id);
                  this.sessions.invalidateWorkingCopy(session);
                  const diagnostic = error instanceof Error ? error.message : "Unknown session reconciliation error.";
                  throw new Error(
                    `SVN ${result.kind} completed, but the active workbench session could not be reconciled and must be reopened: ${diagnostic}`,
                  );
                }
                const diagnostic = error instanceof Error ? error.message : "Unknown session reconciliation error.";
                return {
                  ...result,
                  workbenchWarning:
                    `SVN completed, but the Working Copy manager could not attach the new local entry: ${diagnostic}`,
                };
              }
            }
            return result;
          } catch (error) {
            if (error instanceof OperationPostflightError) {
              context.markOperationCompleted();
              const checkoutUnattached = error.completion.kind === "checkout";
              const workbenchWarning = checkoutUnattached
                ? "SVN checkout completed, but the new Working Copy could not be verified or attached. Open that local folder explicitly before using it."
                : `SVN ${error.completion.kind} completed, but the Working Copy identity could not be verified. The active session was disabled; reopen the Working Copy before continuing.`;
              context.stderr(workbenchWarning);
              if (!checkoutUnattached) {
                this.credentials.clear(session.id);
                this.sessions.invalidateWorkingCopy(session);
              }
              return {
                ...error.completion,
                workbenchWarning,
                ...(checkoutUnattached
                  ? { attachmentUncertain: true }
                  : { sessionInvalidated: true }),
              };
            }
            if (relocateStarted) {
              let originalIdentityConfirmed = false;
              try {
                const originalRoot = session.info?.repositoryRoot.replace(/\/+$/u, "");
                const currentInfo = session.info
                  ? await this.service.info(session.info.scopePath)
                  : undefined;
                originalIdentityConfirmed = Boolean(
                  originalRoot
                  && currentInfo?.repositoryRoot.replace(/\/+$/u, "") === originalRoot,
                );
              } catch {
                originalIdentityConfirmed = false;
              }
              if (!originalIdentityConfirmed) {
                // If the working-copy root can no longer be proven to use the
                // original authority, fail closed before any later request can
                // forward any lease or stale session identity to a relocated WC.
                this.credentials.clear(session.id);
                this.sessions.invalidateWorkingCopy(session);
              }
            }
            throw error;
          }
        }, credentialRepositoryRoot),
      });
      sendJson(response, 202, job);
    } else if (url.pathname === "/api/jobs/active" && method === "GET") {
      sendJson(response, 200, this.jobs.list(session.id));
    } else if (/^\/api\/jobs\/[^/]+\/events$/.test(url.pathname) && method === "GET") {
      const jobId = decodeUrlComponent(
        url.pathname.slice("/api/jobs/".length, -"/events".length),
        "Operation job ID",
      );
      sendJson(
        response,
        200,
        this.jobs.getEventTranscript(session.id, jobId, operationEventTranscriptQuery(url)),
      );
    } else if (/^\/api\/jobs\/[^/]+$/.test(url.pathname) && method === "GET") {
      const jobId = decodeUrlComponent(url.pathname.slice("/api/jobs/".length), "Operation job ID");
      sendJson(response, 200, this.jobs.get(session.id, jobId));
    } else if (/^\/api\/jobs\/[^/]+\/cancel$/.test(url.pathname) && method === "POST") {
      await readJsonBody(request);
      const jobId = decodeUrlComponent(
        url.pathname.slice("/api/jobs/".length, -"/cancel".length),
        "Operation job ID",
      );
      const beforeCancellation = this.jobs.get(session.id, jobId);
      const cancelled = this.jobs.cancel(session.id, jobId);
      if (beforeCancellation.state === "queued") {
        this.discardQueuedWriteJobReservation(session.id, jobId);
      }
      sendJson(response, 200, cancelled);
    } else {
      sendJson(response, 404, { error: "API route not found." });
    }
  }

  private async serveStatic(requestPath: string, response: ServerResponse): Promise<void> {
    const decoded = decodeUrlComponent(requestPath, "Static asset path");
    const requested = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const candidate = path.resolve(this.uiRoot, requested);
    if (!candidate.startsWith(`${path.resolve(this.uiRoot)}${path.sep}`) && candidate !== path.resolve(this.uiRoot)) {
      sendJson(response, 404, { error: "File not found." });
      return;
    }
    let filePath = candidate;
    try {
      if ((await stat(filePath)).isDirectory()) filePath = path.join(filePath, "index.html");
    } catch {
      filePath = path.join(this.uiRoot, "index.html");
    }
    const body = await readFile(filePath);
    response.writeHead(200, {
      "Content-Type": contentType(filePath),
      "Content-Length": body.length,
      "Cache-Control": filePath.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable",
    });
    response.end(body);
  }
}
