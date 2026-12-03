import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withLocalStateLock } from "./local-state-lock.js";
import { canonicalizePath, isNativePathInside } from "./path-security.js";
import type { WorkingCopyInfo } from "./types.js";

export interface WorkingCopyRegistryEntry {
  id: string;
  label: string;
  scopePath: string;
  workingCopyRoot: string;
  repositoryRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  pinned: boolean;
  createdAt: string;
  lastOpenedAt: string;
}

export interface WorkingCopyRegistryUpdate {
  label?: string;
  pinned?: boolean;
}

export interface PreparedWorkingCopyRegistryInfo {
  id: string;
  info: WorkingCopyInfo;
}

export class WorkingCopyRegistryBusyError extends Error {
  constructor() {
    super("Working-copy registry is busy in another SVN Tree Workbench process.");
    this.name = "WorkingCopyRegistryBusyError";
  }
}

const MAX_LABEL_LENGTH = 120;
const REGISTRY_FILE_PATTERN = /^wc_[a-f0-9]{24}\.json$/u;
const REGISTRY_BACKUP_PATTERN = /^\.(wc_[a-f0-9]{24})\.\d+\.[^.]+\.bak$/u;
const RELINK_MARKER_PATTERN = /^\.relink-([a-f0-9-]+)\.(prepared|committed)\.json$/u;
const REGISTRY_LOCK_TIMEOUT_MS = 5_000;
const preparedRegistryInfos = new WeakSet<object>();

interface RelinkTransaction {
  version: 1;
  transactionId: string;
  previousId: string;
  nextId: string;
  previousBackup: string;
  nextBackup?: string;
}

export function defaultWorkingCopyRegistryDirectory(): string {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  if (stateOverride) return path.join(path.resolve(stateOverride), "working-copies");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "SVN Tree Workbench", "working-copies");
}

function normalizeIdentityPath(input: string): string {
  const normalized = path.normalize(path.resolve(input));
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

export function workingCopyRegistryId(workingCopyRoot: string): string {
  const digest = createHash("sha256").update(normalizeIdentityPath(workingCopyRoot), "utf8").digest("hex");
  return `wc_${digest.slice(0, 24)}`;
}

async function canonicalRegistryInfo(info: WorkingCopyInfo): Promise<WorkingCopyInfo> {
  const [workingCopyRoot, scopePath] = await Promise.all([
    canonicalizePath(info.workingCopyRoot),
    canonicalizePath(info.scopePath),
  ]);
  if (!isNativePathInside(workingCopyRoot, scopePath)) {
    throw new Error("Working-copy registry scope resolves outside its canonical root.");
  }
  return {
    ...info,
    workingCopyRoot,
    scopePath,
  };
}

export async function prepareWorkingCopyRegistryInfo(
  info: WorkingCopyInfo,
): Promise<PreparedWorkingCopyRegistryInfo> {
  const canonicalInfo = await canonicalRegistryInfo(info);
  const prepared = {
    id: workingCopyRegistryId(canonicalInfo.workingCopyRoot),
    info: canonicalInfo,
  };
  preparedRegistryInfos.add(prepared);
  return prepared;
}

function assertPreparedRegistryInfo(
  prepared: PreparedWorkingCopyRegistryInfo,
): void {
  if (
    !preparedRegistryInfos.has(prepared)
    || prepared.id !== workingCopyRegistryId(prepared.info.workingCopyRoot)
    || !isNativePathInside(prepared.info.workingCopyRoot, prepared.info.scopePath)
  ) {
    throw new Error("Prepared working-copy registry identity is invalid.");
  }
}

function safeRepositoryUrl(input: string): string {
  try {
    const parsed = new URL(input);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return input.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/iu, "$1");
  }
}

function defaultLabel(workingCopyRoot: string): string {
  const parsed = path.parse(workingCopyRoot);
  return path.basename(workingCopyRoot) || parsed.name || workingCopyRoot;
}

function normalizedLabel(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const label = value.trim();
  return label.length > 0
    && label.length <= MAX_LABEL_LENGTH
    && !/[\u0000-\u001f\u007f]/u.test(label)
    ? label
    : fallback;
}

function validatedLabel(value: string): string {
  const label = value.trim();
  if (
    label.length === 0
    || label.length > MAX_LABEL_LENGTH
    || /[\u0000-\u001f\u007f]/u.test(label)
  ) {
    throw new Error(
      `Working-copy label is invalid; use 1-${MAX_LABEL_LENGTH} visible characters without control characters.`,
    );
  }
  return label;
}

function validTimestamp(value: unknown, fallback: string): string {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return fallback;
  return new Date(value).toISOString();
}

function entryFromInfo(
  info: WorkingCopyInfo,
  existing: WorkingCopyRegistryEntry | undefined,
  now: string,
): WorkingCopyRegistryEntry {
  const workingCopyRoot = path.normalize(path.resolve(info.workingCopyRoot));
  const scopePath = path.normalize(path.resolve(info.scopePath));
  const fallbackLabel = defaultLabel(workingCopyRoot);
  return {
    id: workingCopyRegistryId(workingCopyRoot),
    label: normalizedLabel(existing?.label, fallbackLabel),
    scopePath,
    workingCopyRoot,
    repositoryRoot: safeRepositoryUrl(info.repositoryRoot),
    repositoryUrl: safeRepositoryUrl(info.repositoryUrl),
    repositoryUuid: info.repositoryUuid,
    pinned: existing?.pinned ?? false,
    createdAt: existing?.createdAt ?? now,
    lastOpenedAt: now,
  };
}

function parseEntry(value: unknown): WorkingCopyRegistryEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Partial<Record<keyof WorkingCopyRegistryEntry, unknown>>;
  if (
    typeof candidate.id !== "string"
    || typeof candidate.scopePath !== "string"
    || typeof candidate.workingCopyRoot !== "string"
    || typeof candidate.repositoryRoot !== "string"
    || typeof candidate.repositoryUrl !== "string"
    || typeof candidate.repositoryUuid !== "string"
    || typeof candidate.pinned !== "boolean"
  ) {
    return undefined;
  }
  const workingCopyRoot = path.normalize(path.resolve(candidate.workingCopyRoot));
  const scopePath = path.normalize(path.resolve(candidate.scopePath));
  if (candidate.id !== workingCopyRegistryId(workingCopyRoot)) return undefined;
  if (!isNativePathInside(workingCopyRoot, scopePath)) return undefined;
  const now = new Date(0).toISOString();
  return {
    id: candidate.id,
    label: normalizedLabel(candidate.label, defaultLabel(workingCopyRoot)),
    scopePath,
    workingCopyRoot,
    repositoryRoot: safeRepositoryUrl(candidate.repositoryRoot),
    repositoryUrl: safeRepositoryUrl(candidate.repositoryUrl),
    repositoryUuid: candidate.repositoryUuid,
    pinned: candidate.pinned,
    createdAt: validTimestamp(candidate.createdAt, now),
    lastOpenedAt: validTimestamp(candidate.lastOpenedAt, now),
  };
}

function compareEntries(left: WorkingCopyRegistryEntry, right: WorkingCopyRegistryEntry): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  const recent = right.lastOpenedAt.localeCompare(left.lastOpenedAt);
  if (recent !== 0) return recent;
  return left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Persists only user-approved working-copy identity and display metadata.
 * Session tokens, credentials, jobs, previews, and UI drafts never enter this
 * store. One deterministic file per canonical local root avoids treating two
 * checkouts of the same repository as one working copy.
 */
export class WorkingCopyRegistryStore {
  private pendingAccess: Promise<void> = Promise.resolve();

  constructor(private readonly directory = defaultWorkingCopyRegistryDirectory()) {}

  async list(): Promise<WorkingCopyRegistryEntry[]> {
    return this.queueAccess(() => this.readAll());
  }

  async get(id: string): Promise<WorkingCopyRegistryEntry | undefined> {
    if (!/^wc_[a-f0-9]{24}$/u.test(id)) return undefined;
    return this.queueAccess(() => this.readEntry(id));
  }

  async register(info: WorkingCopyInfo): Promise<WorkingCopyRegistryEntry> {
    return this.registerPrepared(await prepareWorkingCopyRegistryInfo(info));
  }

  async registerPrepared(
    prepared: PreparedWorkingCopyRegistryInfo,
  ): Promise<WorkingCopyRegistryEntry> {
    assertPreparedRegistryInfo(prepared);
    return this.queueAccess(async () => {
      const existing = await this.readEntry(prepared.id);
      const registered = entryFromInfo(prepared.info, existing, new Date().toISOString());
      await this.writeEntry(registered);
      return registered;
    });
  }

  async update(id: string, update: WorkingCopyRegistryUpdate): Promise<WorkingCopyRegistryEntry> {
    return this.queueAccess(async () => {
      const existing = await this.readEntry(id);
      if (!existing) throw new Error("Registered working copy was not found.");
      const updated = {
        ...existing,
        ...(update.label === undefined
          ? {}
          : { label: validatedLabel(update.label) }),
        ...(update.pinned === undefined ? {} : { pinned: update.pinned }),
      };
      await this.writeEntry(updated);
      return updated;
    });
  }

  async relink(previousId: string, info: WorkingCopyInfo): Promise<WorkingCopyRegistryEntry> {
    return this.relinkPrepared(previousId, await prepareWorkingCopyRegistryInfo(info));
  }

  async relinkPrepared(
    previousId: string,
    prepared: PreparedWorkingCopyRegistryInfo,
  ): Promise<WorkingCopyRegistryEntry> {
    assertPreparedRegistryInfo(prepared);
    return this.queueAccess(async () => {
      const previous = await this.readEntry(previousId);
      if (!previous) throw new Error("Registered working copy was not found.");
      const nextId = prepared.id;
      const existingTarget = await this.readEntry(nextId);
      let nextEntry = entryFromInfo(prepared.info, existingTarget, new Date().toISOString());
      if (nextId !== previous.id && !existingTarget) {
        nextEntry = {
          ...nextEntry,
          label: previous.label,
          pinned: previous.pinned,
        };
      }
      if (nextId === previous.id) {
        await this.writeEntry(nextEntry);
        return nextEntry;
      }
      const transactionId = randomUUID();
      const transaction: RelinkTransaction = {
        version: 1,
        transactionId,
        previousId: previous.id,
        nextId,
        previousBackup: `.relink-${transactionId}.${previous.id}.previous.bak`,
        ...(existingTarget
          ? { nextBackup: `.relink-${transactionId}.${nextId}.next.bak` }
          : {}),
      };
      const preparedMarker = this.relinkMarkerPath(transactionId, "prepared");
      const committedMarker = this.relinkMarkerPath(transactionId, "committed");
      await this.writePreparedRelinkMarker(preparedMarker, transaction);
      try {
        await rename(
          this.entryPath(previous.id),
          path.join(this.directory, transaction.previousBackup),
        );
        if (transaction.nextBackup) {
          await rename(
            this.entryPath(nextId),
            path.join(this.directory, transaction.nextBackup),
          );
        }
        await this.writeEntry(nextEntry);
        await rename(preparedMarker, committedMarker);
        await this.finalizeCommittedRelink(transaction, committedMarker).catch(() => undefined);
        return nextEntry;
      } catch (error) {
        try {
          if (await stat(committedMarker).catch(() => undefined)) {
            await this.finalizeCommittedRelink(transaction, committedMarker);
            return nextEntry;
          }
          await this.rollbackPreparedRelink(transaction, preparedMarker);
        } catch (rollbackError) {
          const diagnostic = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          throw new Error(
            `Working-copy relink failed and its registry rollback was incomplete: ${diagnostic}`,
            { cause: error },
          );
        }
        throw error;
      }
    });
  }

  async forget(id: string): Promise<boolean> {
    return this.queueAccess(async () => {
      try {
        await unlink(this.entryPath(id));
        return true;
      } catch (error) {
        if (!isMissingFile(error)) throw error;
        return false;
      }
    });
  }

  private async queueAccess<T>(action: () => Promise<T>): Promise<T> {
    const access = this.pendingAccess.then(() => this.withRegistryLock(action));
    this.pendingAccess = access.then(() => undefined, () => undefined);
    return access;
  }

  private async withRegistryLock<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const canonicalDirectory = await canonicalizePath(this.directory);
    return withLocalStateLock(canonicalDirectory, {
      endpointName: "svn-tree-workbench-registry",
      timeoutMs: REGISTRY_LOCK_TIMEOUT_MS,
      busyError: () => new WorkingCopyRegistryBusyError(),
    }, async () => {
      await this.recoverInterruptedWrites();
      return await action();
    });
  }

  private relinkMarkerPath(transactionId: string, phase: "prepared" | "committed"): string {
    if (!/^[a-f0-9-]+$/u.test(transactionId)) {
      throw new Error("Working-copy relink transaction ID is invalid.");
    }
    return path.join(this.directory, `.relink-${transactionId}.${phase}.json`);
  }

  private async writePreparedRelinkMarker(
    markerPath: string,
    transaction: RelinkTransaction,
  ): Promise<void> {
    const temporaryPath = path.join(
      this.directory,
      `.relink-${transaction.transactionId}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporaryPath, `${JSON.stringify(transaction)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await rename(temporaryPath, markerPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  private parseRelinkTransaction(value: unknown, transactionId: string): RelinkTransaction {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Working-copy relink recovery marker is invalid.");
    }
    const candidate = value as Partial<RelinkTransaction>;
    const validId = (id: unknown): id is string =>
      typeof id === "string" && /^wc_[a-f0-9]{24}$/u.test(id);
    if (
      candidate.version !== 1
      || candidate.transactionId !== transactionId
      || !validId(candidate.previousId)
      || !validId(candidate.nextId)
      || candidate.previousId === candidate.nextId
    ) {
      throw new Error("Working-copy relink recovery marker is invalid.");
    }
    const expectedPreviousBackup =
      `.relink-${transactionId}.${candidate.previousId}.previous.bak`;
    const expectedNextBackup =
      `.relink-${transactionId}.${candidate.nextId}.next.bak`;
    if (
      candidate.previousBackup !== expectedPreviousBackup
      || (
        candidate.nextBackup !== undefined
        && candidate.nextBackup !== expectedNextBackup
      )
    ) {
      throw new Error("Working-copy relink recovery marker contains an invalid backup path.");
    }
    return {
      version: 1,
      transactionId,
      previousId: candidate.previousId,
      nextId: candidate.nextId,
      previousBackup: candidate.previousBackup,
      ...(candidate.nextBackup ? { nextBackup: candidate.nextBackup } : {}),
    };
  }

  private async rollbackPreparedRelink(
    transaction: RelinkTransaction,
    markerPath: string,
  ): Promise<void> {
    const previousPath = this.entryPath(transaction.previousId);
    const nextPath = this.entryPath(transaction.nextId);
    const previousBackupPath = path.join(this.directory, transaction.previousBackup);
    const previousBackupExists = Boolean(await stat(previousBackupPath).catch(() => undefined));
    const nextBackupPath = transaction.nextBackup
      ? path.join(this.directory, transaction.nextBackup)
      : undefined;
    const nextBackupExists = Boolean(
      nextBackupPath && await stat(nextBackupPath).catch(() => undefined),
    );

    if (nextBackupExists && nextBackupPath) {
      await unlink(nextPath).catch((error) => {
        if (!isMissingFile(error)) throw error;
      });
      await rename(nextBackupPath, nextPath);
    } else if (previousBackupExists && !transaction.nextBackup) {
      await unlink(nextPath).catch((error) => {
        if (!isMissingFile(error)) throw error;
      });
    }

    if (previousBackupExists) {
      if (await stat(previousPath).catch(() => undefined)) {
        await unlink(previousBackupPath);
      } else {
        await rename(previousBackupPath, previousPath);
      }
    }
    await unlink(markerPath).catch((error) => {
      if (!isMissingFile(error)) throw error;
    });
  }

  private async finalizeCommittedRelink(
    transaction: RelinkTransaction,
    markerPath: string,
  ): Promise<void> {
    if (!await stat(this.entryPath(transaction.nextId)).catch(() => undefined)) {
      await this.rollbackPreparedRelink(transaction, markerPath);
      return;
    }
    await unlink(this.entryPath(transaction.previousId)).catch((error) => {
      if (!isMissingFile(error)) throw error;
    });
    await unlink(path.join(this.directory, transaction.previousBackup)).catch((error) => {
      if (!isMissingFile(error)) throw error;
    });
    if (transaction.nextBackup) {
      await unlink(path.join(this.directory, transaction.nextBackup)).catch((error) => {
        if (!isMissingFile(error)) throw error;
      });
    }
    await unlink(markerPath).catch((error) => {
      if (!isMissingFile(error)) throw error;
    });
  }

  private async recoverInterruptedWrites(): Promise<void> {
    const initialNames = await readdir(this.directory);
    for (const name of initialNames) {
      const match = RELINK_MARKER_PATTERN.exec(name);
      if (!match) continue;
      const transactionId = match[1];
      const phase = match[2];
      if (!transactionId || (phase !== "prepared" && phase !== "committed")) continue;
      const markerPath = path.join(this.directory, name);
      let value: unknown;
      try {
        value = JSON.parse(await readFile(markerPath, "utf8")) as unknown;
      } catch (error) {
        throw new Error(
          `Working-copy relink recovery marker could not be read: ${name}`,
          { cause: error },
        );
      }
      const transaction = this.parseRelinkTransaction(value, transactionId);
      if (phase === "committed") {
        await this.finalizeCommittedRelink(transaction, markerPath);
      } else {
        await this.rollbackPreparedRelink(transaction, markerPath);
      }
    }

    const names = await readdir(this.directory);
    const backupGroups = new Map<string, Array<{ name: string; modifiedAt: number }>>();
    for (const name of names) {
      const match = REGISTRY_BACKUP_PATTERN.exec(name);
      if (!match) continue;
      const id = match[1];
      if (!id) continue;
      const details = await stat(path.join(this.directory, name)).catch(() => undefined);
      if (!details) continue;
      const backups = backupGroups.get(id) ?? [];
      backups.push({ name, modifiedAt: details.mtimeMs });
      backupGroups.set(id, backups);
    }
    for (const [id, backups] of backupGroups) {
      const targetPath = this.entryPath(id);
      const targetExists = Boolean(await stat(targetPath).catch(() => undefined));
      backups.sort((left, right) => right.modifiedAt - left.modifiedAt);
      if (!targetExists) {
        const [newest, ...obsolete] = backups;
        if (!newest) continue;
        await rename(path.join(this.directory, newest.name), targetPath);
        await Promise.all(obsolete.map(({ name }) =>
          unlink(path.join(this.directory, name)).catch(() => undefined)));
      } else {
        await Promise.all(backups.map(({ name }) =>
          unlink(path.join(this.directory, name)).catch(() => undefined)));
      }
    }
  }

  private entryPath(id: string): string {
    if (!/^wc_[a-f0-9]{24}$/u.test(id)) throw new Error("Working-copy registry ID is invalid.");
    return path.join(this.directory, `${id}.json`);
  }

  private async readAll(): Promise<WorkingCopyRegistryEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    const entries = await Promise.all(
      names
        .filter((name) => REGISTRY_FILE_PATTERN.test(name))
        .map((name) => this.readEntry(name.slice(0, -".json".length))),
    );
    return entries.filter((entry): entry is WorkingCopyRegistryEntry => Boolean(entry)).sort(compareEntries);
  }

  private async readEntry(id: string): Promise<WorkingCopyRegistryEntry | undefined> {
    try {
      return parseEntry(JSON.parse(await readFile(this.entryPath(id), "utf8")) as unknown);
    } catch (error) {
      if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  private async writeEntry(entry: WorkingCopyRegistryEntry): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const targetPath = this.entryPath(entry.id);
    const temporaryPath = path.join(this.directory, `.${entry.id}.${process.pid}.${randomUUID()}.tmp`);
    const backupPath = path.join(this.directory, `.${entry.id}.${process.pid}.${randomUUID()}.bak`);
    let previousMoved = false;
    try {
      await writeFile(temporaryPath, `${JSON.stringify(entry, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      try {
        await rename(targetPath, backupPath);
        previousMoved = true;
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
      await rename(temporaryPath, targetPath);
      if (previousMoved) await unlink(backupPath).catch(() => undefined);
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      if (previousMoved) {
        await rename(backupPath, targetPath).catch(() => undefined);
      } else {
        await unlink(backupPath).catch(() => undefined);
      }
      throw error;
    }
  }
}
