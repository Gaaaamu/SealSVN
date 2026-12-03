import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { withLocalStateLock } from "./local-state-lock.js";
import type { WorkingCopyInfo } from "./types.js";
import type { CommitMessageBuffer, CommitMessageBufferInput } from "../../shared/commit-message-buffer.js";

export interface CommitListSnapshot {
  revision: number;
  paths: string[];
  message: string;
}

export interface CommitDraftUpdate extends CommitListSnapshot {
  conflict: boolean;
}

export interface CommitListChange extends CommitListSnapshot {
  added: string[];
  removed: string[];
  skipped: string[];
}

const MAX_PATHS = 10_000;
const MAX_PATH_LENGTH = 4_096;

export function normalizeCommitListPaths(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || paths.length > MAX_PATHS) throw new Error("Commit list accepts at most 10,000 paths.");
  const normalized = paths.map((input) => {
    if (typeof input !== "string" || input.length === 0 || input.length > MAX_PATH_LENGTH || /[\u0000-\u001f\u007f]/u.test(input)) {
      throw new Error("Commit list contains an invalid path.");
    }
    const value = input.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (value === "." || value.startsWith("/") || /^[a-z]:/iu.test(value)
      || value.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`Commit list path must be an exact scope-relative path: ${input}`);
    }
    return value;
  });
  return [...new Set(normalized)];
}

function stateDirectory(): string {
  const override = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  const base = override ? path.resolve(override) : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "SVN Tree Workbench");
  return path.join(base, "commit-lists");
}

function identity(info: WorkingCopyInfo): string {
  const native = process.platform === "win32"
    ? [info.workingCopyRoot, info.scopePath].map((part) => path.win32.normalize(part).toLocaleLowerCase("en-US"))
    : [info.workingCopyRoot, info.scopePath].map((part) => path.normalize(part));
  return JSON.stringify([...native, info.repositoryUuid]);
}

function parseSnapshot(value: unknown): CommitListSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Commit list state is invalid.");
  const candidate = value as Record<string, unknown>;
  if ((candidate.version !== 1 && candidate.version !== 2) || !Number.isSafeInteger(candidate.revision) || Number(candidate.revision) < 0
    || !Array.isArray(candidate.paths) || !candidate.paths.every((part) => typeof part === "string")) {
    throw new Error("Commit list state is invalid.");
  }
  const paths = normalizeCommitListPaths(candidate.paths);
  if (paths.length !== candidate.paths.length) throw new Error("Commit list state contains duplicate paths.");
  const message = candidate.version === 1 ? "" : validateCommitMessage(candidate.message);
  return { revision: Number(candidate.revision), paths, message };
}

export function validateCommitMessage(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value, "utf8") > 1024 * 1024) {
    throw new Error("Commit message must be text without NUL and at most 1 MiB in UTF-8.");
  }
  return value;
}

export class CommitListStore {
  constructor(private readonly directory = stateDirectory()) {}

  private filePath(info: WorkingCopyInfo): string {
    const digest = createHash("sha256").update(identity(info)).digest("hex");
    return path.join(this.directory, `${digest}.json`);
  }

  async read(info: WorkingCopyInfo): Promise<CommitListSnapshot> {
    try {
      return parseSnapshot(JSON.parse(await readFile(this.filePath(info), "utf8")) as unknown);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { revision: 0, paths: [], message: "" };
      throw error;
    }
  }

  async messageBuffers(info: WorkingCopyInfo): Promise<CommitMessageBuffer[]> {
    try {
      const value: unknown = JSON.parse(await readFile(`${this.filePath(info)}.messages`, "utf8"));
      if (!Array.isArray(value) || value.length > 30) throw new Error("Commit message recovery data is invalid.");
      return value.map((item: unknown) => {
        if (!item || typeof item !== "object") throw new Error("Commit message recovery data is invalid.");
        const buffer = item as CommitMessageBuffer;
        validateMessageBuffer(buffer);
        if (typeof buffer.updatedAt !== "string" || !Number.isFinite(Date.parse(buffer.updatedAt))) throw new Error("Commit message recovery timestamp is invalid.");
        return buffer;
      });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  }

  async saveMessageBuffer(info: WorkingCopyInfo, input: CommitMessageBufferInput): Promise<{ conflict: boolean }> {
    validateMessageBuffer(input);
    return this.changeMessageBuffers(info, (buffers) => {
      const current = buffers.find((buffer) => buffer.editorId === input.editorId);
      if (current && (current.revision > input.revision
        || (current.revision === input.revision && (current.message !== input.message || current.baseRevision !== input.baseRevision)))) return undefined;
      if (!current && buffers.length >= 30) throw new Error("Commit message recovery is full; review saved messages before adding another editor.");
      return [...buffers.filter((buffer) => buffer.editorId !== input.editorId), { ...input, updatedAt: new Date().toISOString() }];
    });
  }

  async removeMessageBuffer(info: WorkingCopyInfo, editorId: string, expectedRevision: number): Promise<{ conflict: boolean }> {
    validateMessageBuffer({ editorId, revision: expectedRevision, baseRevision: null, message: "" });
    return this.changeMessageBuffers(info, (buffers) => {
      const current = buffers.find((buffer) => buffer.editorId === editorId);
      if (current && current.revision !== expectedRevision) return undefined;
      return buffers.filter((buffer) => buffer.editorId !== editorId);
    });
  }

  private async changeMessageBuffers(info: WorkingCopyInfo, change: (buffers: CommitMessageBuffer[]) => CommitMessageBuffer[] | undefined) {
    const filePath = `${this.filePath(info)}.messages`;
    return withLocalStateLock(filePath, {
      endpointName: "sealsvn-message-recovery", timeoutMs: 5_000,
      busyError: () => new Error("Commit message recovery is busy in another SealSVN process."),
    }, async () => {
      const next = change(await this.messageBuffers(info));
      if (!next) return { conflict: true };
      await this.writeJson(filePath, next);
      return { conflict: false };
    });
  }

  async change(info: WorkingCopyInfo, mode: "add" | "remove", requested: readonly string[]): Promise<CommitListChange> {
    const paths = normalizeCommitListPaths(requested);
    if (paths.length === 0) throw new Error("Select at least one commit list path.");
    const filePath = this.filePath(info);
    return withLocalStateLock(filePath, {
      endpointName: "sealsvn-commit-list",
      timeoutMs: 5_000,
      busyError: () => new Error("Commit list is busy in another SealSVN process."),
    }, async () => {
      const current = await this.read(info);
      const present = new Set(current.paths);
      const added = mode === "add" ? paths.filter((item) => !present.has(item)) : [];
      const removed = mode === "remove" ? paths.filter((item) => present.has(item)) : [];
      const skipped = paths.filter((item) => mode === "add" ? present.has(item) : !present.has(item));
      const next = mode === "add"
        ? [...current.paths, ...added]
        : current.paths.filter((item) => !removed.includes(item));
      if (next.length > MAX_PATHS) throw new Error("Commit list exceeds the 10,000-path limit.");
      const revision = added.length || removed.length ? current.revision + 1 : current.revision;
      if (revision !== current.revision) await this.write(filePath, { ...current, revision, paths: next });
      return { ...current, revision, paths: next, added, removed, skipped };
    });
  }

  async updateMessage(info: WorkingCopyInfo, expectedRevision: number, message: string): Promise<CommitDraftUpdate> {
    return this.compareAndUpdate(info, expectedRevision, (current) => ({ ...current, message: validateCommitMessage(message) }));
  }

  /** Clear only the reviewed draft; a newer browser/Agent edit always survives. */
  async clear(info: WorkingCopyInfo, expectedRevision: number): Promise<CommitDraftUpdate> {
    return this.compareAndUpdate(info, expectedRevision, (current) => ({ ...current, paths: [], message: "" }));
  }

  private async compareAndUpdate(
    info: WorkingCopyInfo,
    expectedRevision: number,
    update: (current: CommitListSnapshot) => CommitListSnapshot,
  ): Promise<CommitDraftUpdate> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("A valid expected draft revision is required.");
    const filePath = this.filePath(info);
    return withLocalStateLock(filePath, {
      endpointName: "sealsvn-commit-list",
      timeoutMs: 5_000,
      busyError: () => new Error("Commit draft is busy in another SealSVN process."),
    }, async () => {
      const current = await this.read(info);
      if (current.revision !== expectedRevision) return { ...current, conflict: true };
      const next = update(current);
      if (next.message !== current.message || next.paths.length !== current.paths.length) {
        next.revision = current.revision + 1;
        await this.write(filePath, next);
      }
      return { ...next, conflict: false };
    });
  }

  private async write(filePath: string, snapshot: CommitListSnapshot): Promise<void> {
    return this.writeJson(filePath, { version: 2, ...snapshot });
  }

  private async writeJson(filePath: string, value: unknown): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, filePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }
}

function validateMessageBuffer(buffer: CommitMessageBufferInput): void {
  if (typeof buffer.editorId !== "string" || !/^[a-zA-Z0-9-]{16,80}$/u.test(buffer.editorId)
    || !Number.isSafeInteger(buffer.revision) || buffer.revision < 1
    || (buffer.baseRevision !== null && (!Number.isSafeInteger(buffer.baseRevision) || buffer.baseRevision < 0))) {
    throw new Error("Commit message recovery identity or revision is invalid.");
  }
  validateCommitMessage(buffer.message);
}
