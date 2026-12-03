import {
  normalizeRepositoryRootUrl,
  repositoryUrlIdentityKey,
} from "./repository-url.js";

const DEFAULT_CREDENTIAL_TTL_MS = 15 * 60_000;
const MAX_USERNAME_LENGTH = 256;
const MAX_PASSWORD_BYTES = 4096;

export interface SvnCredentials {
  username: string;
  password: Buffer;
  /**
   * When present, this lease may only be forwarded to this exact repository
   * root. Target-scoped leases are used for Relocate validation and are never
   * treated as the active working copy's general credentials.
   */
  repositoryRoot?: string;
}

export interface CredentialLeaseSummary {
  configured: boolean;
  username?: string;
  expiresAt?: string;
  repositoryRoot?: string;
}

interface StoredCredentialLease extends SvnCredentials {
  expiresAt: number;
  expiryTimer: NodeJS.Timeout;
}

function validateUsername(value: string): string {
  const username = value.trim();
  if (!username) throw new Error("SVN username is required.");
  if (username.length > MAX_USERNAME_LENGTH || /[\u0000-\u001f\u007f]/.test(username)) {
    throw new Error("SVN username is invalid.");
  }
  return username;
}

function passwordBuffer(value: string): Buffer {
  if (!value) throw new Error("SVN password is required.");
  if (/[\r\n\u0000]/.test(value)) throw new Error("SVN password contains unsupported control characters.");
  const password = Buffer.from(value, "utf8");
  if (password.length > MAX_PASSWORD_BYTES) {
    password.fill(0);
    throw new Error("SVN password is too large.");
  }
  return password;
}

export class SessionCredentialStore {
  private readonly leases = new Map<string, Map<string, StoredCredentialLease>>();

  constructor(private readonly ttlMs = DEFAULT_CREDENTIAL_TTL_MS) {}

  set(
    sessionId: string,
    usernameInput: string,
    passwordInput: string,
    repositoryRootInput?: string,
  ): CredentialLeaseSummary {
    if (!sessionId) throw new Error("SVN credential session is invalid.");
    const username = validateUsername(usernameInput);
    const repositoryRoot = repositoryRootInput === undefined
      ? undefined
      : normalizeCredentialRepositoryRoot(repositoryRootInput);
    const password = passwordBuffer(passwordInput);
    const scopeKey = repositoryRoot ? repositoryUrlIdentityKey(repositoryRoot) : "";
    this.clearScope(sessionId, scopeKey);
    let sessionLeases = this.leases.get(sessionId);
    if (!sessionLeases) {
      sessionLeases = new Map();
      this.leases.set(sessionId, sessionLeases);
    }
    const expiresAt = Date.now() + this.ttlMs;
    const expiryTimer = setTimeout(() => this.clearScope(sessionId, scopeKey), this.ttlMs);
    expiryTimer.unref();
    sessionLeases.set(scopeKey, { username, password, expiresAt, expiryTimer, ...(repositoryRoot ? { repositoryRoot } : {}) });
    return {
      configured: true,
      username,
      expiresAt: new Date(expiresAt).toISOString(),
      ...(repositoryRoot ? { repositoryRoot } : {}),
    };
  }

  get(sessionId: string, repositoryRootInput?: string): SvnCredentials | undefined {
    this.prune();
    const scopeKey = repositoryRootInput === undefined
      ? ""
      : repositoryUrlIdentityKey(normalizeCredentialRepositoryRoot(repositoryRootInput));
    const lease = this.leases.get(sessionId)?.get(scopeKey);
    if (!lease) return undefined;
    return {
      username: lease.username,
      password: lease.password,
      ...(lease.repositoryRoot ? { repositoryRoot: lease.repositoryRoot } : {}),
    };
  }

  acquire(sessionId: string, repositoryRootInput?: string): SvnCredentials | undefined {
    const lease = this.get(sessionId, repositoryRootInput);
    if (!lease) return undefined;
    return {
      username: lease.username,
      password: Buffer.from(lease.password),
      ...(lease.repositoryRoot ? { repositoryRoot: lease.repositoryRoot } : {}),
    };
  }

  release(credentials: SvnCredentials | undefined): void {
    credentials?.password.fill(0);
  }

  summary(sessionId: string, repositoryRootInput?: string): CredentialLeaseSummary {
    this.prune();
    const scopeKey = repositoryRootInput === undefined
      ? ""
      : repositoryUrlIdentityKey(normalizeCredentialRepositoryRoot(repositoryRootInput));
    const lease = this.leases.get(sessionId)?.get(scopeKey);
    if (!lease) return { configured: false };
    return {
      configured: true,
      username: lease.username,
      expiresAt: new Date(lease.expiresAt).toISOString(),
      ...(lease.repositoryRoot ? { repositoryRoot: lease.repositoryRoot } : {}),
    };
  }

  clear(sessionId: string): void {
    const sessionLeases = this.leases.get(sessionId);
    if (!sessionLeases) return;
    for (const lease of sessionLeases.values()) {
      clearTimeout(lease.expiryTimer);
      lease.password.fill(0);
    }
    this.leases.delete(sessionId);
  }

  clearPrimary(sessionId: string): void {
    this.clearScope(sessionId, "");
  }

  activateRepositoryRoot(sessionId: string, repositoryRootInput: string): CredentialLeaseSummary {
    this.prune();
    const repositoryRoot = normalizeCredentialRepositoryRoot(repositoryRootInput);
    const repositoryScopeKey = repositoryUrlIdentityKey(repositoryRoot);
    const sessionLeases = this.leases.get(sessionId);
    const targetLease = sessionLeases?.get(repositoryScopeKey);
    if (!sessionLeases || !targetLease) {
      this.clearPrimary(sessionId);
      return { configured: false };
    }

    for (const [scopeKey, lease] of [...sessionLeases]) {
      if (scopeKey === repositoryScopeKey) continue;
      clearTimeout(lease.expiryTimer);
      lease.password.fill(0);
      sessionLeases.delete(scopeKey);
    }
    clearTimeout(targetLease.expiryTimer);
    sessionLeases.delete(repositoryScopeKey);
    const remainingMs = Math.max(1, targetLease.expiresAt - Date.now());
    const expiryTimer = setTimeout(() => this.clearScope(sessionId, ""), remainingMs);
    expiryTimer.unref();
    sessionLeases.set("", {
      username: targetLease.username,
      password: targetLease.password,
      expiresAt: targetLease.expiresAt,
      expiryTimer,
    });
    return this.summary(sessionId);
  }

  clearAll(): void {
    for (const sessionId of [...this.leases.keys()]) this.clear(sessionId);
  }

  private prune(): void {
    const now = Date.now();
    for (const [sessionId, sessionLeases] of this.leases) {
      for (const [scopeKey, lease] of sessionLeases) {
        if (lease.expiresAt <= now) this.clearScope(sessionId, scopeKey);
      }
    }
  }

  private clearScope(sessionId: string, scopeKey: string): void {
    const sessionLeases = this.leases.get(sessionId);
    const lease = sessionLeases?.get(scopeKey);
    if (!sessionLeases || !lease) return;
    clearTimeout(lease.expiryTimer);
    lease.password.fill(0);
    sessionLeases.delete(scopeKey);
    if (!sessionLeases.size) this.leases.delete(sessionId);
  }
}

function normalizeCredentialRepositoryRoot(valueInput: string): string {
  try {
    return normalizeRepositoryRootUrl(valueInput, "SVN credential repository root");
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : "SVN credential repository root is invalid.",
    );
  }
}
