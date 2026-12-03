import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import type { WorkingCopyInfo } from "./types.js";
import type { SvnService } from "./svn-service.js";

export interface WorkbenchSession {
  id: string;
  token: string;
  windowId: string;
  workingCopyId?: string;
  mode: "working-copy" | "checkout";
  basePath: string;
  readOnly: boolean;
  readOnlyRequested: boolean;
  info?: WorkingCopyInfo;
  createdAt: string;
  lastSeenAt: string;
}

const MAX_SESSIONS = 32;
const ENTRY_LOCK_TIMEOUT_MS = 5_000;

interface WorkbenchWindowState {
  id: string;
  authorizedScopesByWorkingCopyId: Map<string, string>;
  sessionsByWorkingCopyId: Map<string, string>;
}

export interface AuthorizedWorkingCopy {
  id: string;
  scopePath: string;
}

export interface WorkingCopyRevocation {
  windowId: string;
  workingCopyId: string;
  scopePath: string;
  sourceToken: string;
  targetToken?: string;
  owner: symbol;
}

export class SessionCapacityError extends Error {
  constructor() {
    super("Too many active working-copy sessions are open.");
    this.name = "SessionCapacityError";
  }
}

export class SessionBusyError extends Error {
  constructor(message = "This working copy has an active SVN job and cannot be removed or relinked yet.") {
    super(message);
    this.name = "SessionBusyError";
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(path.resolve(left));
  const normalizedRight = path.normalize(path.resolve(right));
  return process.platform === "win32"
    ? normalizedLeft.toLocaleLowerCase("en-US") === normalizedRight.toLocaleLowerCase("en-US")
    : normalizedLeft === normalizedRight;
}

export class SessionManager {
  private readonly sessions = new Map<string, WorkbenchSession>();
  private readonly windows = new Map<string, WorkbenchWindowState>();
  private readonly pendingActivations = new Map<
    string,
    { scopePath: string; promise: Promise<WorkbenchSession> }
  >();
  private readonly workingCopyEntryLocks = new Map<string, symbol>();
  private readonly pendingRevocations = new Map<string, symbol>();
  private readonly suspendedTokens = new Set<string>();
  private readonly revocationProtectedTokens = new Map<string, number>();

  constructor(
    private readonly service: SvnService,
    private readonly onSessionDisposed: (sessionId: string) => void = () => undefined,
    private readonly canDisposeSession: (sessionId: string) => boolean = () => true,
  ) {}

  async create(scopePath: string, readOnlyRequested = false): Promise<WorkbenchSession> {
    const info = await this.service.info(scopePath);
    return this.createWithInfo(info, readOnlyRequested);
  }

  async createWithInfo(info: WorkingCopyInfo, readOnlyRequested = false): Promise<WorkbenchSession> {
    const basePath = await this.service.checkoutBaseForWorkingCopy(info);
    const window = this.createWindow();
    try {
      return this.createSession({
        windowId: window.id,
        mode: "working-copy",
        basePath,
        readOnly: readOnlyRequested || this.service.isWorkingCopyWriteProtected(info),
        readOnlyRequested,
        info,
      });
    } catch (error) {
      this.windows.delete(window.id);
      throw error;
    }
  }

  async createLauncher(basePathInput: string, readOnlyRequested = false): Promise<WorkbenchSession> {
    const basePath = await this.service.validateCheckoutBase(basePathInput);
    const window = this.createWindow();
    try {
      return this.createSession({
        windowId: window.id,
        mode: "checkout",
        basePath,
        readOnly: readOnlyRequested,
        readOnlyRequested,
      });
    } catch (error) {
      this.windows.delete(window.id);
      throw error;
    }
  }

  async attachWorkingCopy(session: WorkbenchSession, scopePath: string): Promise<WorkingCopyInfo> {
    const info = await this.service.info(scopePath);
    await this.applyWorkingCopyInfo(session, info);
    return info;
  }

  configureWindow(
    session: WorkbenchSession,
    workingCopyId: string | undefined,
    authorizedWorkingCopies: readonly AuthorizedWorkingCopy[],
  ): void {
    const window = this.requireWindow(session);
    window.authorizedScopesByWorkingCopyId = new Map(
      authorizedWorkingCopies.map((entry) => [entry.id, entry.scopePath]),
    );
    if (workingCopyId) this.bindWorkingCopy(session, workingCopyId);
  }

  allowWorkingCopy(session: WorkbenchSession, workingCopyId: string, scopePath: string): void {
    this.requireWindow(session).authorizedScopesByWorkingCopyId.set(workingCopyId, scopePath);
  }

  beginWorkingCopyRevocation(
    session: WorkbenchSession,
    workingCopyId: string,
  ): WorkingCopyRevocation {
    const window = this.requireWindow(session);
    const scopePath = window.authorizedScopesByWorkingCopyId.get(workingCopyId);
    if (!scopePath) {
      throw new Error("This working copy is not authorized for the current workbench window.");
    }
    if (session.workingCopyId === workingCopyId) {
      throw new SessionBusyError("The active working copy cannot be removed or relinked.");
    }
    const revocationKey = `${window.id}:${workingCopyId}`;
    if (this.pendingRevocations.has(revocationKey)) {
      throw new SessionBusyError("This working copy is already being removed or relinked.");
    }
    const token = window.sessionsByWorkingCopyId.get(workingCopyId);
    const target = token ? this.sessions.get(token) : undefined;
    if (target && (!this.canDisposeSession(target.id) || this.suspendedTokens.has(target.token))) {
      throw new SessionBusyError();
    }
    const owner = Symbol("working-copy-revocation");
    this.pendingRevocations.set(revocationKey, owner);
    this.retainRevocationProtection(session.token);
    if (target) this.suspendedTokens.add(target.token);
    return {
      windowId: window.id,
      workingCopyId,
      scopePath,
      sourceToken: session.token,
      ...(target ? { targetToken: target.token } : {}),
      owner,
    };
  }

  commitWorkingCopyRevocation(
    session: WorkbenchSession,
    revocation: WorkingCopyRevocation,
  ): void {
    const window = this.requireRevocation(session, revocation);
    const revocationKey = `${window.id}:${revocation.workingCopyId}`;
    try {
      window.authorizedScopesByWorkingCopyId.delete(revocation.workingCopyId);
      const target = revocation.targetToken
        ? this.sessions.get(revocation.targetToken)
        : undefined;
      if (
        revocation.targetToken
        && window.sessionsByWorkingCopyId.get(revocation.workingCopyId) === revocation.targetToken
      ) {
        window.sessionsByWorkingCopyId.delete(revocation.workingCopyId);
      }
      if (target) {
        this.sessions.delete(target.token);
        this.suspendedTokens.delete(target.token);
        this.disposeSession(target);
      }
    } finally {
      if (revocation.targetToken) this.suspendedTokens.delete(revocation.targetToken);
      this.releaseRevocationProtection(revocation.sourceToken);
      this.pendingRevocations.delete(revocationKey);
    }
  }

  cancelWorkingCopyRevocation(
    session: WorkbenchSession,
    revocation: WorkingCopyRevocation,
  ): void {
    const window = this.requireRevocation(session, revocation);
    if (revocation.targetToken) {
      const target = this.sessions.get(revocation.targetToken);
      if (target) target.lastSeenAt = new Date().toISOString();
      this.suspendedTokens.delete(revocation.targetToken);
    }
    this.releaseRevocationProtection(revocation.sourceToken);
    this.pendingRevocations.delete(`${window.id}:${revocation.workingCopyId}`);
  }

  allowedWorkingCopyIds(session: WorkbenchSession): string[] {
    return [...this.requireWindow(session).authorizedScopesByWorkingCopyId.keys()];
  }

  authorizedWorkingCopyScope(session: WorkbenchSession, workingCopyId: string): string | undefined {
    return this.requireWindow(session).authorizedScopesByWorkingCopyId.get(workingCopyId);
  }

  assertRegistrationMutable(session: WorkbenchSession, workingCopyId: string): void {
    if ([...this.sessions.values()].some(
      (candidate) =>
        candidate.workingCopyId === workingCopyId
        && candidate.windowId !== session.windowId,
    )) {
      throw new SessionBusyError(
        "This working copy is open in another workbench window and cannot be removed or relinked yet.",
      );
    }
  }

  async withWorkingCopyEntryLocks<T>(
    workingCopyIds: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const ids = [...new Set(workingCopyIds)].sort();
    if (ids.length === 0) return action();
    const deadline = Date.now() + ENTRY_LOCK_TIMEOUT_MS;
    while (ids.some((id) => this.workingCopyEntryLocks.has(id))) {
      if (Date.now() >= deadline) {
        throw new SessionBusyError("This working-copy entry is currently busy.");
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const owner = Symbol("working-copy-entry-lock");
    for (const id of ids) this.workingCopyEntryLocks.set(id, owner);
    try {
      return await action();
    } finally {
      for (const id of ids) {
        if (this.workingCopyEntryLocks.get(id) === owner) {
          this.workingCopyEntryLocks.delete(id);
        }
      }
    }
  }

  sessionForWorkingCopy(session: WorkbenchSession, workingCopyId: string): WorkbenchSession | undefined {
    const token = this.requireWindow(session).sessionsByWorkingCopyId.get(workingCopyId);
    return token ? this.sessions.get(token) : undefined;
  }

  async activateWorkingCopy(
    source: WorkbenchSession,
    workingCopyId: string,
    info: WorkingCopyInfo,
  ): Promise<WorkbenchSession> {
    const window = this.requireWindow(source);
    const authorizedScope = window.authorizedScopesByWorkingCopyId.get(workingCopyId);
    if (!authorizedScope) {
      throw new Error("This working copy is not authorized for the current workbench window.");
    }
    if (!samePath(authorizedScope, info.scopePath)) {
      throw new Error("Working-copy activation attempted to expand beyond the window-authorized scope.");
    }
    const activationKey = `${source.windowId}:${workingCopyId}`;
    const pending = this.pendingActivations.get(activationKey);
    if (pending) {
      if (!samePath(pending.scopePath, info.scopePath)) {
        throw new SessionBusyError("This working copy is already being opened at another authorized scope.");
      }
      return pending.promise;
    }
    const activation = this.activateAuthorizedWorkingCopy(source, workingCopyId, info);
    const pendingRecord = { scopePath: info.scopePath, promise: activation };
    this.pendingActivations.set(activationKey, pendingRecord);
    try {
      return await activation;
    } finally {
      if (this.pendingActivations.get(activationKey) === pendingRecord) {
        this.pendingActivations.delete(activationKey);
      }
    }
  }

  private async activateAuthorizedWorkingCopy(
    source: WorkbenchSession,
    workingCopyId: string,
    info: WorkingCopyInfo,
  ): Promise<WorkbenchSession> {
    let existing = this.sessionForWorkingCopy(source, workingCopyId);
    if (
      existing?.info
      && samePath(existing.info.scopePath, info.scopePath)
      && samePath(existing.info.workingCopyRoot, info.workingCopyRoot)
    ) {
      await this.applyWorkingCopyInfo(existing, info);
      existing.lastSeenAt = new Date().toISOString();
      return existing;
    }
    const basePath = await this.service.checkoutBaseForWorkingCopy(info);
    if (this.sessions.get(source.token) !== source) {
      throw new Error("The source workbench session expired while the working copy was opening.");
    }
    const window = this.requireWindow(source);
    const authorizedScope = window.authorizedScopesByWorkingCopyId.get(workingCopyId);
    if (!authorizedScope || !samePath(authorizedScope, info.scopePath)) {
      throw new Error("Working-copy authorization changed while the working copy was opening.");
    }
    existing = this.sessionForWorkingCopy(source, workingCopyId);
    if (
      existing?.info
      && samePath(existing.info.scopePath, info.scopePath)
      && samePath(existing.info.workingCopyRoot, info.workingCopyRoot)
    ) {
      await this.applyWorkingCopyInfo(existing, info);
      return existing;
    }
    if (existing) {
      if (existing.token === source.token) {
        throw new SessionBusyError(
          "The active working copy is already open at another scope and cannot be rebound in place.",
        );
      }
      if (!this.canDisposeSession(existing.id)) throw new SessionBusyError();
      this.sessions.delete(existing.token);
      this.disposeSession(existing);
    }
    const activated = this.createSession({
      windowId: source.windowId,
      workingCopyId,
      mode: "working-copy",
      basePath,
      readOnly: source.readOnlyRequested || this.service.isWorkingCopyWriteProtected(info),
      readOnlyRequested: source.readOnlyRequested,
      info,
    }, new Set([source.token]));
    this.bindWorkingCopy(activated, workingCopyId);
    return activated;
  }

  async bindWorkingCopyInfo(
    session: WorkbenchSession,
    workingCopyId: string,
    info: WorkingCopyInfo,
  ): Promise<void> {
    await this.applyWorkingCopyInfo(session, info);
    this.allowWorkingCopy(session, workingCopyId, info.scopePath);
    this.bindWorkingCopy(session, workingCopyId);
  }

  invalidateWorkingCopy(session: WorkbenchSession): void {
    if (this.sessions.get(session.token) !== session) return;
    const window = this.requireWindow(session);
    if (
      session.workingCopyId
      && window.sessionsByWorkingCopyId.get(session.workingCopyId) === session.token
    ) {
      window.sessionsByWorkingCopyId.delete(session.workingCopyId);
    }
    delete session.workingCopyId;
    session.mode = "checkout";
    delete session.info;
    session.readOnly = true;
    session.lastSeenAt = new Date().toISOString();
  }

  private async applyWorkingCopyInfo(session: WorkbenchSession, info: WorkingCopyInfo): Promise<void> {
    const basePath = await this.service.checkoutBaseForWorkingCopy(info);
    const readOnly = session.readOnlyRequested || this.service.isWorkingCopyWriteProtected(info);
    session.mode = "working-copy";
    session.info = info;
    session.basePath = basePath;
    session.readOnly = readOnly;
    session.lastSeenAt = new Date().toISOString();
  }

  private createWindow(): WorkbenchWindowState {
    const window: WorkbenchWindowState = {
      id: randomUUID(),
      authorizedScopesByWorkingCopyId: new Map(),
      sessionsByWorkingCopyId: new Map(),
    };
    this.windows.set(window.id, window);
    return window;
  }

  private requireWindow(session: WorkbenchSession): WorkbenchWindowState {
    const window = this.windows.get(session.windowId);
    if (!window) throw new Error("Workbench window authorization is invalid or expired.");
    return window;
  }

  private requireRevocation(
    session: WorkbenchSession,
    revocation: WorkingCopyRevocation,
  ): WorkbenchWindowState {
    const window = this.requireWindow(session);
    const revocationKey = `${window.id}:${revocation.workingCopyId}`;
    if (
      revocation.windowId !== window.id
      || this.pendingRevocations.get(revocationKey) !== revocation.owner
    ) {
      throw new SessionBusyError("Working-copy revocation is no longer current.");
    }
    return window;
  }

  private bindWorkingCopy(session: WorkbenchSession, workingCopyId: string): void {
    const window = this.requireWindow(session);
    if (session.workingCopyId && window.sessionsByWorkingCopyId.get(session.workingCopyId) === session.token) {
      window.sessionsByWorkingCopyId.delete(session.workingCopyId);
    }
    session.workingCopyId = workingCopyId;
    window.sessionsByWorkingCopyId.set(workingCopyId, session.token);
  }

  private createSession(
    input: Pick<
      WorkbenchSession,
      "windowId" | "workingCopyId" | "mode" | "basePath" | "readOnly" | "readOnlyRequested" | "info"
    >,
    protectedTokens: ReadonlySet<string> = new Set(),
  ): WorkbenchSession {
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.values()]
        .filter((candidate) =>
          !protectedTokens.has(candidate.token)
          && !this.suspendedTokens.has(candidate.token)
          && !this.revocationProtectedTokens.has(candidate.token)
          && this.canDisposeSession(candidate.id))
        .sort((left, right) => left.lastSeenAt.localeCompare(right.lastSeenAt))[0];
      if (!oldest) throw new SessionCapacityError();
      this.sessions.delete(oldest.token);
      this.disposeSession(oldest);
    }
    const now = new Date().toISOString();
    const session: WorkbenchSession = {
      id: randomUUID(),
      token: randomBytes(32).toString("base64url"),
      ...input,
      createdAt: now,
      lastSeenAt: now,
    };
    this.sessions.set(session.token, session);
    return session;
  }

  get(token: string): WorkbenchSession | undefined {
    if (this.suspendedTokens.has(token)) return undefined;
    const session = this.sessions.get(token);
    if (session) session.lastSeenAt = new Date().toISOString();
    return session;
  }

  isActive(session: WorkbenchSession): boolean {
    return this.sessions.get(session.token) === session
      && !this.suspendedTokens.has(session.token);
  }

  clear(): void {
    for (const session of this.sessions.values()) this.disposeSession(session);
    this.sessions.clear();
    this.windows.clear();
    this.pendingActivations.clear();
    this.workingCopyEntryLocks.clear();
    this.pendingRevocations.clear();
    this.suspendedTokens.clear();
    this.revocationProtectedTokens.clear();
  }

  private disposeSession(session: WorkbenchSession): void {
    this.suspendedTokens.delete(session.token);
    this.revocationProtectedTokens.delete(session.token);
    const window = this.windows.get(session.windowId);
    if (window) {
      if (
        session.workingCopyId
        && window.sessionsByWorkingCopyId.get(session.workingCopyId) === session.token
      ) {
        window.sessionsByWorkingCopyId.delete(session.workingCopyId);
      }
      const hasWindowSessions = [...this.sessions.values()].some((candidate) => candidate.windowId === window.id);
      if (!hasWindowSessions) this.windows.delete(window.id);
    }
    this.service.clearSession(session.id);
    this.onSessionDisposed(session.id);
  }

  private retainRevocationProtection(token: string): void {
    this.revocationProtectedTokens.set(
      token,
      (this.revocationProtectedTokens.get(token) ?? 0) + 1,
    );
  }

  private releaseRevocationProtection(token: string): void {
    const count = this.revocationProtectedTokens.get(token);
    if (count === undefined || count <= 1) {
      this.revocationProtectedTokens.delete(token);
      return;
    }
    this.revocationProtectedTokens.set(token, count - 1);
  }

}
