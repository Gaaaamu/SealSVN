import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RecoveryCaptureMode } from "../../shared/recovery.js";
import { workingCopyRegistryId } from "./working-copy-registry.js";

/**
 * independent byte copies with a durable manifest.
 *
 * A recovery record lives entirely outside the working copy and outside `.svn`,
 * under the user's local state directory. It holds one content blob per target
 * plus the original property values, and a manifest with the identity, base
 * revision, and pre/post fingerprints that let a later restore prove what it is
 * putting back. Nothing here is reachable from SVN or from the normal logs.
 *
 * Two rules shape every operation:
 *   - The manifest is published before the destructive write starts and moves
 *     forward through `RECOVERY_RECORD_STATES` one atomic write at a time, so a
 *     crash always leaves a state the next startup can interpret.
 *   - Capture never trusts a single read: the blob is written while hashing, and
 *     the source is re-measured afterwards, so a file edited mid-copy is caught
 *     instead of being recorded as a usable original.
 */

export const RECOVERY_RECORD_STATES = [
  "planned",
  "capturing",
  "ready",
  "executing",
  "verifying",
  "recovered",
  "failed",
] as const;

export type RecoveryRecordState = (typeof RECOVERY_RECORD_STATES)[number];

/** The states in which a destructive write may still be relying on this record. */
export const RECOVERY_ACTIVE_STATES: readonly RecoveryRecordState[] = [
  "planned",
  "capturing",
  "ready",
  "executing",
  "verifying",
];

/** The states a record never leaves; a late report cannot reopen them. */
export const RECOVERY_TERMINAL_STATES: readonly RecoveryRecordState[] = [
  "recovered",
  "failed",
];

/** What state a restart derives when the manifest and the disk disagree. */export type RecoveryReconciliation =
  /** The manifest and every blob agree; the record is trustworthy as written. */
  | "verified"
  /** The copy never finished, so the record holds no usable backup. */
  | "pending"
  /** The copy finished but the lifecycle stopped mid-write; the outcome is unknown. */
  | "interrupted"
  /** The manifest claims bytes the disk does not have, or they no longer match. */
  | "inconsistent"
  /** The manifest cannot be read at all; only manual export remains. */
  | "damaged";

/** Lifecycle states whose copy never finished, so no backup can be offered. */
const RECOVERY_UNFINISHED_STATES: readonly RecoveryRecordState[] = ["planned", "capturing", "failed"];
/** Lifecycle states that finished their copy but stopped before the write settled. */
const RECOVERY_MID_WRITE_STATES: readonly RecoveryRecordState[] = ["executing", "verifying"];

export interface RecoveryFileIdentity {
  /** Device and inode on POSIX; volume serial and file index on Windows. */
  device: string;
  inode: string;
  size: number;
  /** Modification time in nanoseconds, compared exactly as the platform reports it. */
  modifiedNs: string;
}

export interface RecoveryTargetRecord {
  /** Scope-relative POSIX path at capture time. */
  path: string;
  /** Absolute source path; the manifest is private, so this never leaves the server. */
  sourcePath: string;
  baseRevision: number | null;
  captureMode: RecoveryCaptureMode;
  byteLength: number | null;
  sha256: string | null;
  /** Identity of the source file when the copy was taken. */
  capturedIdentity: RecoveryFileIdentity | null;
  /** Content SHA-256 SVN left behind after the destructive write, when known. */
  postWriteSha256: string | null;
  /** All direct property bytes left by SVN; absent on legacy records. */
  postWritePropertiesHash?: string | null;
  state: "captured" | "not-captured" | "failed";
  /** Why this target has no copy; mirrors the plan's `notCaptured` reasons. */
  unsupportedReason?: string;
  /** The measured cause when the copy failed, kept for the post-restart view. */
  failedReason?: string;
  /** Original values of every locally changed property, as sent to `svn propset`. */
  properties: Record<string, string>;
}

export interface RecoveryRecord {
  schemaVersion: 1;
  id: string;
  /** Operation that consumed the original content (`revert` in V1). */
  operationKind: string;
  planId: string;
  sessionId: string;
  workingCopyRoot: string;
  scopePath: string;
  createdAt: string;
  updatedAt: string;
  /** Terminal states stop the record from being reclaimed while it is needed. */
  state: RecoveryRecordState;
  /** True once the record has been inspected against the disk at startup. */
  reconciled: boolean;
  targets: RecoveryTargetRecord[];
}

export interface RecoveryCaptureTarget {
  /** Scope-relative POSIX path. */
  path: string;
  /** Absolute source path inside the working copy. */
  sourcePath: string;
  captureMode: RecoveryCaptureMode;
  baseRevision?: number | null;
  /** Original property values to preserve, already read from the working copy. */
  properties?: Record<string, string>;
}

export interface RecoveryStoreOptions {
  /**
   * byte budget for all stored copies. The default is the measured
   * posture of a desktop workbench: bounded, generous for text, and far below
   * what a single large binary could consume, so an oversized capture fails
   * loudly instead of filling the user's system volume.
   */
  maxTotalBytes?: number;
  /** how long a record may stay before pruning may reclaim it. */
  retentionMs?: number;
  /**
   * Test seam for Windows I/O faults (full volume, locked target, rename
   * refusal). It is called for each target right before its blob is opened,
   * which is the first moment a real capture can fail.
   */
  onBeforeCaptureWrite?: (targetPath: string) => Promise<void> | void;
  /**
   * Test seam for a source that is edited while its copy is being taken. A real
   * editor changes the file underneath the copy; nothing in the fixture can
   * reproduce that timing without a hook at this exact point.
   */
  onAfterCaptureRead?: (targetPath: string) => Promise<void> | void;
}

/** Default byte budget: 512 MiB of recovery copies on the user's system volume. */
export const DEFAULT_RECOVERY_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/** Default retention: two weeks, long enough to notice and undo a mistake. */
export const DEFAULT_RECOVERY_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export interface RecoveryStorageUsage {
  /** Where the copies live, so the interface can show and open the location. */
  directory: string;
  /** Bytes held by every stored blob, measured from the files themselves. */
  usedBytes: number;
  /** The configured budget; `undefined` means the store is unbounded. */
  limitBytes: number | undefined;
  /** Records that can be reclaimed without losing anything the user may need. */
  reclaimableBytes: number;
  recordCount: number;
  /** Records that may not be pruned: active work, or an unverified outcome. */
  protectedCount: number;
}

export interface RecoveryPrunePlan {
  /** Records a prune would delete, newest first, so `removable[0]` is the last resort. */
  removable: Array<{ id: string; bytes: number; createdAt: string }>;
  /** Records a prune would keep, with the reason it may not be reclaimed. */
  retained: Array<{ id: string; reason: "active" | "unverified" | "within-budget" }>;
  reclaimableBytes: number;
}

export interface RecoveryTargetCaptureResult {
  path: string;
  status: "captured" | "failed";
  /** Present on failure so the caller can refuse to continue. */
  reason?: string;
}

/** Aborts a capture when the operator cancels or the deadline passes. */
export class RecoveryCaptureError extends Error {}

export function defaultRecoveryDirectory(): string {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  if (stateOverride) return path.join(path.resolve(stateOverride), "recovery");
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "SVN Tree Workbench", "recovery");
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * SHA-256 is computed from the bytes as they stream to disk, so capture never
 * holds a whole file in memory; a 4 GiB blob costs one 64 KiB chunk.
 */
const CAPTURE_CHUNK_BYTES = 64 * 1024;

interface IdentityStats {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

function identityOf(stats: IdentityStats): RecoveryFileIdentity {
  // Nanosecond timestamps are compared exactly: a same-length edit inside one
  // timer tick is the case the identity check has to catch.
  return {
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
    size: Number(stats.size),
    modifiedNs: stats.mtimeNs.toString(),
  };
}

function sameIdentity(left: RecoveryFileIdentity, right: RecoveryFileIdentity): boolean {
  // Size is deliberately excluded: a same-length edit is exactly the case the
  // hash check has to catch, and inode/mtime alone would miss it on coarse
  // filesystems.
  return left.device === right.device && left.inode === right.inode && left.modifiedNs === right.modifiedNs;
}

export class RecoveryStore {
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly maxTotalBytes: number | undefined;
  private readonly retentionMs: number;

  constructor(
    readonly baseDirectory: string = defaultRecoveryDirectory(),
    private readonly options: RecoveryStoreOptions = {},
  ) {
    this.maxTotalBytes = options.maxTotalBytes ?? DEFAULT_RECOVERY_MAX_TOTAL_BYTES;
    this.retentionMs = options.retentionMs ?? DEFAULT_RECOVERY_RETENTION_MS;
  }

  /** Where this record's blobs and manifest live; exposed for the records UI. */
  recordDirectory(id: string): string {
    return path.join(this.baseDirectory, "records", id);
  }

  manifestPath(id: string): string {
    return path.join(this.baseDirectory, "manifests", `${id}.json`);
  }

  private contentPath(id: string, targetIndex: number): string {
    return path.join(this.recordDirectory(id), `${targetIndex}.blob`);
  }

  private propertiesPath(id: string, targetIndex: number): string {
    return path.join(this.recordDirectory(id), `${targetIndex}.properties.json`);
  }

  async create(args: {
    operationKind: string;
    planId: string;
    sessionId: string;
    workingCopyRoot: string;
    scopePath: string;
    targets: readonly RecoveryCaptureTarget[];
    id?: string;
    now?: () => number;
  }): Promise<RecoveryRecord> {
    const id = args.id ?? `rec_${randomUUID().replaceAll("-", "")}`;
    const now = args.now ?? Date.now;
    const timestamp = new Date(now()).toISOString();
    // `planned` is the published starting state: from here on a restart can
    // always tell that a write was being prepared, even if it never started.
    const record: RecoveryRecord = {
      schemaVersion: 1,
      id,
      operationKind: args.operationKind,
      planId: args.planId,
      sessionId: args.sessionId,
      workingCopyRoot: args.workingCopyRoot,
      scopePath: args.scopePath,
      createdAt: timestamp,
      updatedAt: timestamp,
      state: "planned",
      reconciled: false,
      targets: args.targets.map((target) => {
        assertRelativeTargetPath(target.path);
        assertInside(args.scopePath, target.sourcePath);
        return {
          path: target.path,
          sourcePath: target.sourcePath,
          baseRevision: target.baseRevision ?? null,
          captureMode: target.captureMode,
          byteLength: null,
          sha256: null,
          capturedIdentity: null,
          postWriteSha256: null,
          postWritePropertiesHash: null,
          state: "not-captured",
          properties: target.properties ?? {},
        };
      }),
    };
    await mkdir(this.recordDirectory(id), { recursive: true, mode: 0o700 });
    await mkdir(path.dirname(this.manifestPath(id)), { recursive: true, mode: 0o700 });
    await this.writeManifest(record);
    return record;
  }

  /**
   * Streams each pending target into its own blob. Returns per-target results
   * instead of throwing so a caller can decide what a partial capture means —
   * the revert path refuses to continue when any target failed.
   *
   * The record moves to `ready` only when every target was copied and the
   * blobs were re-read to confirm their fingerprints; any failure leaves it
   * terminal at `failed`, which is what stops a destructive write.
   */
  async capture(record: RecoveryRecord, options: {
    targets?: readonly string[];
    signal?: AbortSignal;
  } = {}): Promise<RecoveryTargetCaptureResult[]> {
    const selected = options.targets === undefined ? undefined : new Set(options.targets);
    const results: RecoveryTargetCaptureResult[] = [];
    if (!(await this.transition(record, "capturing"))) {
      throw new RecoveryCaptureError(`Recovery record ${record.id} is not in a capturable state.`);
    }

    let failure: unknown;
    try {
      for (let index = 0; index < record.targets.length; index += 1) {
        const target = record.targets[index]!;
        if (selected !== undefined && !selected.has(target.path)) continue;
        if (target.state === "captured") {
          results.push({ path: target.path, status: "captured" });
          continue;
        }
        try {
          await this.captureTarget(record, index, options.signal);
          results.push({ path: target.path, status: "captured" });
        } catch (error) {
          // The reason is recorded on the manifest so an interrupted run can
          // explain itself after a restart, not only in the live transcript.
          target.state = "failed";
          target.failedReason = error instanceof Error ? error.message : String(error);
          results.push({ path: target.path, status: "failed", reason: target.failedReason });
        }
        await this.writeManifest(record);
      }
    } catch (error) {
      failure = error;
    }

    const everyTargetCopied = results.length > 0 && results.every((result) => result.status === "captured");
    if (failure === undefined && everyTargetCopied) {
      const finalized = await this.finalize(record);
      if (finalized.ok) return results;
      // A blob that fails its own fingerprint check must never be published as
      // a usable copy, so the whole record fails closed.
      for (const target of record.targets) {
        if (target.state === "captured" && finalized.reason !== undefined) target.failedReason = finalized.reason;
      }
    }
    record.state = "failed";
    await this.writeManifest(record);
    if (failure !== undefined) throw failure;
    return results;
  }

  private async captureTarget(record: RecoveryRecord, index: number, signal: AbortSignal | undefined): Promise<void> {
    const target = record.targets[index]!;
    if (signal?.aborted) throw new RecoveryCaptureError(`Capture of ${target.path} was cancelled.`);

    // Space is checked before the copy rather than discovered halfway through
    // it, so a full volume fails without leaving a half-written blob behind.
    await this.assertWritable(record.id);
    await this.options.onBeforeCaptureWrite?.(target.path);
    const before = await stat(target.sourcePath, { bigint: true });
    if (!before.isFile()) {
      throw new RecoveryCaptureError(`${target.path} is no longer a regular file.`);
    }

    const blobPath = this.contentPath(record.id, index);
    const stagingPath = `${blobPath}.partial`;
    await this.assertWithinBudget(record, target);
    await rm(stagingPath, { force: true });
    // the staging file is the one thing a failed capture can leave
    // behind, and a copy is exactly the operation that can be aborted halfway.
    // Every exit from here that is not a successful publish removes it, so an
    // interrupted copy of a large file cannot accumulate silently on the user's
    // volume. Nothing else in this method is allowed to swallow that.
    let published = false;
    try {
      const hash = createHash("sha256");
      let byteLength = 0;
      const handle = await open(stagingPath, "wx", 0o600);
      try {
        const source = await open(target.sourcePath, "r");
        try {
          const buffer = Buffer.allocUnsafe(CAPTURE_CHUNK_BYTES);
          for (;;) {
            if (signal?.aborted) throw new RecoveryCaptureError(`Capture of ${target.path} was cancelled.`);
            const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
            if (bytesRead === 0) break;
            hash.update(buffer.subarray(0, bytesRead));
            byteLength += bytesRead;
            await handle.write(buffer, 0, bytesRead);
          }
        } finally {
          await source.close();
        }
        await handle.sync();
      } finally {
        await handle.close();
      }

      // The copy is already on disk in its staging file; an editor writing the
      // source now is exactly the race the guards below exist to catch.
      await this.options.onAfterCaptureRead?.(target.path);

      // Two independent guards, because Windows can report an unchanged
      // modification time for a same-length rewrite inside one timer tick:
      //   1. the re-measured identity must match the one from before the copy;
      //   2. the bytes actually written must still hash to the source's current
      //      content, which catches a same-size edit the metadata hides.
      const after = await stat(target.sourcePath, { bigint: true });
      const beforeIdentity = identityOf(before);
      const afterIdentity = identityOf(after);
      if (!sameIdentity(beforeIdentity, afterIdentity) || afterIdentity.size !== byteLength) {
        throw new RecoveryCaptureError(`${target.path} changed while its recovery copy was being written.`);
      }
      const copiedSha256 = hash.digest("hex");
      const currentSource = await this.hashFile(target.sourcePath);
      if (currentSource.sha256 !== copiedSha256 || currentSource.byteLength !== byteLength) {
        throw new RecoveryCaptureError(`${target.path} content no longer matches the recovery copy that was just written.`);
      }

      await rename(stagingPath, blobPath);
      published = true;
      target.byteLength = byteLength;
      target.sha256 = copiedSha256;
      target.capturedIdentity = beforeIdentity;
      target.state = "captured";
    } finally {
      if (!published) await rm(stagingPath, { force: true });
    }

    const properties = Object.entries(target.properties);
    if (properties.length > 0) {
      await writeFile(
        this.propertiesPath(record.id, index),
        JSON.stringify(target.properties, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );
    }
  }

  /** Publishes `ready` after re-reading every blob, so the claim is proven. */
  async finalize(record: RecoveryRecord): Promise<{ ok: boolean; reason?: string }> {
    for (let index = 0; index < record.targets.length; index += 1) {
      const target = record.targets[index]!;
      if (target.state !== "captured") {
        return { ok: false, reason: `${target.path} has no recovery copy.` };
      }
      if (target.sha256 === null || target.byteLength === null) {
        return { ok: false, reason: `${target.path} is missing its content fingerprint.` };
      }
      const measured = await this.hashFile(this.contentPath(record.id, index));
      if (measured.sha256 !== target.sha256 || measured.byteLength !== target.byteLength) {
        return { ok: false, reason: `${target.path} recovery copy does not match its recorded fingerprint.` };
      }
    }
    await this.transition(record, "ready");
    return { ok: true };
  }

  async transition(record: RecoveryRecord, state: RecoveryRecordState): Promise<boolean> {
    if (!RECOVERY_RECORD_STATES.includes(state)) throw new Error(`Unknown recovery state: ${state}`);
    if (record.state === state) return true;
    // `ready` may only follow a fully verified capture, and a record that
    // already reached a terminal outcome must not be reopened by a late
    // progress report from the run that produced it.
    if (state === "ready" && record.targets.some((target) => target.state !== "captured")) return false;
    if (RECOVERY_TERMINAL_STATES.includes(record.state)) return false;
    record.state = state;
    await this.writeManifest(record);
    return true;
  }

  async markPostWrite(
    record: RecoveryRecord,
    fingerprints: ReadonlyMap<string, string | null>,
    propertyFingerprints: ReadonlyMap<string, string | null> = new Map(),
  ): Promise<void> {
    for (const target of record.targets) {
      if (!fingerprints.has(target.path)) continue;
      target.postWriteSha256 = fingerprints.get(target.path) ?? null;
      target.postWritePropertiesHash = propertyFingerprints.get(target.path) ?? null;
    }
    await this.writeManifest(record);
  }

  async read(id: string): Promise<RecoveryRecord | undefined> {
    await this.pendingWrites.get(id);
    try {
      const parsed: unknown = JSON.parse(await readFile(this.manifestPath(id), "utf8"));
      return parseRecoveryRecord(parsed);
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      // A damaged manifest is a finding, not an exception: the caller decides
      // whether to offer export instead of a restore.
      return undefined;
    }
  }

  async list(): Promise<RecoveryRecord[]> {
    // A caller that lists immediately after a capture must not read a stale
    // manifest, so the queued writes settle first.
    await Promise.all([...this.pendingWrites.values()]);
    const directory = path.join(this.baseDirectory, "manifests");
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    const records = await Promise.all(
      names.filter((name) => name.endsWith(".json")).map((name) => this.read(name.slice(0, -".json".length))),
    );
    return records
      .filter((record): record is RecoveryRecord => record !== undefined)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  /**
   * Startup check. The manifest is never trusted on its own: the disk decides
   * whether a `ready` record still has usable bytes, and anything the manifest
   * claims but the disk contradicts is reported instead of being called intact.
   */
  async reconcile(id: string): Promise<RecoveryReconciliation | undefined> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(this.manifestPath(id), "utf8"));
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      return "damaged";
    }
    const record = parseRecoveryRecord(parsed);
    if (!record) return "damaged";

    let outcome: RecoveryReconciliation = "verified";
    for (let index = 0; index < record.targets.length; index += 1) {
      const target = record.targets[index]!;
      if (target.state !== "captured") continue;
      let measured: { sha256: string; byteLength: number };
      try {
        measured = await this.hashFile(this.contentPath(record.id, index));
      } catch (error) {
        if (isMissingFile(error)) {
          outcome = "inconsistent";
          continue;
        }
        return "damaged";
      }
      if (target.sha256 === null || measured.sha256 !== target.sha256 || measured.byteLength !== target.byteLength) {
        outcome = "inconsistent";
      }
    }
    // A record that stopped mid-lifecycle keeps its state but is reported as
    // unfinished, so a capture that never completed is never presented as a
    // finished backup and an interrupted write is never presented as unknown
    // bytes being safe.
    if (outcome === "verified") {
      if (RECOVERY_UNFINISHED_STATES.includes(record.state)) outcome = "pending";
      else if (RECOVERY_MID_WRITE_STATES.includes(record.state)) outcome = "interrupted";
    }
    record.reconciled = true;
    await this.writeManifest(record);
    return outcome;
  }

  /** Reconciles every record this user has; used once per server start. */
  async reconcileAll(): Promise<Map<string, RecoveryReconciliation>> {
    const outcomes = new Map<string, RecoveryReconciliation>();
    for (const record of await this.list()) {
      const outcome = await this.reconcile(record.id);
      if (outcome !== undefined) outcomes.set(record.id, outcome);
    }
    return outcomes;
  }

  /**
   * where a record's stored bytes are, without reading its index.
   *
   * A record written by a newer release has a manifest this build cannot parse,
   * and `readContent` therefore refuses to speak for it. The bytes are still
   * the user's, so an export path that needs only the directory layout keeps
   * them reachable instead of orphaning them behind an unreadable index.
   */
  storedContentPath(id: string, targetIndex: number): string {
    return this.contentPath(id, targetIndex);
  }

  /** The blob files this record holds, in index order, without parsing it. */
  async storedContentPaths(id: string): Promise<string[]> {
    const directory = this.recordDirectory(id);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissingFile(error)) return [];
      throw error;
    }
    return names
      .filter((name) => name.endsWith(".blob"))
      .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10))
      .map((name) => path.join(directory, name));
  }

  /** The bytes of one captured target, for a compare or an explicit export. */
  async readContent(id: string, targetPath: string): Promise<Buffer | undefined> {
    const record = await this.read(id);
    if (!record) return undefined;
    const index = record.targets.findIndex((target) => target.path === targetPath);
    if (index < 0 || record.targets[index]!.state !== "captured") return undefined;
    try {
      return await readFile(this.contentPath(id, index));
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  }

  /**
   * what the copies occupy and where they live.
   *
   * The number is measured from the stored blobs rather than summed from the
   * manifests, because a manifest is an index and the disk is the truth.
   */
  async usage(): Promise<RecoveryStorageUsage> {
    const records = await this.list();
    let usedBytes = 0;
    let reclaimableBytes = 0;
    let protectedCount = 0;
    for (const record of records) {
      const bytes = await this.recordBytes(record.id);
      usedBytes += bytes;
      if (this.protectionFor(record) === undefined) reclaimableBytes += bytes;
      else protectedCount += 1;
    }
    return {
      directory: this.baseDirectory,
      usedBytes,
      limitBytes: this.maxTotalBytes,
      reclaimableBytes,
      recordCount: records.length,
      protectedCount,
    };
  }

  /**
   * which records a prune would delete, newest first.
   *
   * Two rules keep it safe. A record that is still part of an unfinished write
   * (`planned` … `verifying`) is never reclaimed, and neither is one whose
   * outcome was never verified — deleting it could destroy the only copy of
   * work the user still needs. Among the rest, the newest copies are the ones a
   * user is most likely to want, so they are kept until the budget is spent and
   * the older ones are the ones that go.
   *
   * The list is ordered newest first so its head is the single newest record a
   * caller would have to give up if it wanted to reclaim as little as possible.
   */
  async planPrune(options: { now?: number; maxTotalBytes?: number; retentionMs?: number } = {}): Promise<RecoveryPrunePlan> {
    const now = options.now ?? Date.now();
    const limit = options.maxTotalBytes ?? this.maxTotalBytes;
    const retentionMs = options.retentionMs ?? this.retentionMs;
    const sized = await Promise.all((await this.list())
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .map(async (record) => ({ record, bytes: await this.recordBytes(record.id) })));

    const removable: RecoveryPrunePlan["removable"] = [];
    const retained: RecoveryPrunePlan["retained"] = [];
    // age is the first limit and the byte budget is the second.
    //
    // Records older than the retention window have already served their
    // purpose, so they are all reclaimable. Among the records still inside the
    // window, the newest copies are the ones a user is most likely to want, so
    // the budget is spent from the newest end and an older copy that no longer
    // fits is the one that goes. A copy larger than the entire budget is kept
    // when it is the only one, because deleting it would not free the budget
    // for anything else.
    const withinWindow: Array<{ id: string; bytes: number; createdAt: string }> = [];
    for (const { record, bytes } of sized) {
      const protection = this.protectionFor(record);
      if (protection !== undefined) {
        retained.push({ id: record.id, reason: protection });
        continue;
      }
      if (now - Date.parse(record.createdAt) >= retentionMs) {
        removable.push({ id: record.id, bytes, createdAt: record.createdAt });
        continue;
      }
      withinWindow.push({ id: record.id, bytes, createdAt: record.createdAt });
    }

    let cumulative = 0;
    for (const entry of withinWindow) {
      const next = cumulative + entry.bytes;
      if (limit !== undefined && cumulative > 0 && next > limit) {
        removable.push(entry);
        continue;
      }
      cumulative = next;
      retained.push({ id: entry.id, reason: "within-budget" });
    }
    return {
      removable,
      retained,
      reclaimableBytes: removable.reduce((total, entry) => total + entry.bytes, 0),
    };
  }

  /**
   * Deletes exactly the records the plan named. It re-reads each manifest and
   * re-checks the protection rule, so a capture that started between planning
   * and pruning is never deleted.
   */
  async prune(plan: RecoveryPrunePlan): Promise<{ removedIds: string[] }> {
    const removedIds: string[] = [];
    for (const entry of plan.removable) {
      const record = await this.read(entry.id);
      if (!record) continue;
      if (this.protectionFor(record) !== undefined) continue;
      await rm(this.recordDirectory(entry.id), { recursive: true, force: true });
      await rm(this.manifestPath(entry.id), { force: true });
      removedIds.push(entry.id);
    }
    return { removedIds };
  }

  /** `undefined` means this record may be reclaimed; otherwise, why not. */
  private protectionFor(record: RecoveryRecord): "active" | "unverified" | undefined {
    if (RECOVERY_MID_WRITE_STATES.includes(record.state) || record.state === "planned" || record.state === "capturing") {
      return "active";
    }
    // `failed` is the honest "the copy exists but its outcome was never
    // verified" state, and an unreconciled record may still be in use by a
    // process that has not reported yet.
    if (record.state === "failed" || !record.reconciled) return "unverified";
    return undefined;
  }

  private async recordBytes(id: string): Promise<number> {
    const directory = this.recordDirectory(id);
    let names: string[];
    try {
      names = await readdir(directory);
    } catch (error) {
      if (isMissingFile(error)) return 0;
      throw error;
    }
    let total = 0;
    for (const name of names) {
      if (!name.endsWith(".blob")) continue;
      try {
        total += (await stat(path.join(directory, name))).size;
      } catch (error) {
        if (!isMissingFile(error)) throw error;
      }
    }
    return total;
  }

  /** The bytes already stored, used to refuse a capture that would exceed the budget. */
  private async storedBytes(): Promise<number> {
    return (await this.usage()).usedBytes;
  }

  private async hashFile(filePath: string): Promise<{ sha256: string; byteLength: number }> {
    const hash = createHash("sha256");
    let byteLength = 0;
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.allocUnsafe(CAPTURE_CHUNK_BYTES);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        hash.update(buffer.subarray(0, bytesRead));
        byteLength += bytesRead;
      }
    } finally {
      await handle.close();
    }
    return { sha256: hash.digest("hex"), byteLength };
  }

  private async assertWritable(id: string): Promise<void> {
    try {
      await access(this.recordDirectory(id), fsConstants.W_OK);
    } catch {
      throw new RecoveryCaptureError(`The recovery directory for ${id} is not writable.`);
    }
  }

  /**
   * an oversized target fails loudly instead of being skipped.
   *
   * A capture that silently left one file out would make the plan's promise
   * false, so the whole record fails and the caller refuses to discard. The
   * check runs before the copy starts, so a user whose budget is full does not
   * have to wait for a large file to be read first.
   */
  private async assertWithinBudget(record: RecoveryRecord, target: RecoveryTargetRecord): Promise<void> {
    if (this.maxTotalBytes === undefined) return;
    const source = await stat(target.sourcePath, { bigint: true });
    // Published blobs from this record are already included in storedBytes.
    const required = source.size;
    const used = BigInt(await this.storedBytes());
    if (used + required <= BigInt(this.maxTotalBytes)) return;
    throw new RecoveryCaptureError(
      `The recovery storage limit of ${this.maxTotalBytes} bytes would be exceeded by ${target.path}; `
      + "prune old recovery records or raise the limit before discarding local changes.",
    );
  }

  private async writeManifest(record: RecoveryRecord): Promise<void> {
    record.updatedAt = new Date().toISOString();
    const manifestPath = this.manifestPath(record.id);
    const payload = `${JSON.stringify(record, null, 2)}\n`;
    const write = async () => {
      await mkdir(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
      // Write-then-rename: a crash mid-write leaves the previous manifest
      // intact, so a reader never sees a truncated state machine.
      await replaceFileAtomically(manifestPath, payload);
    };
    const chained = (this.pendingWrites.get(record.id) ?? Promise.resolve()).then(write);
    this.pendingWrites.set(record.id, chained.catch(() => undefined));
    await chained;
  }
}

/**
 * Replaces a file by writing a temporary sibling and renaming over the target.
 *
 * Windows refuses the rename with EPERM/EBUSY while another handle (a scanner,
 * an indexer, or a reader that has just opened the target) still holds it, so a
 * few short retries ride that out. A genuine permission or volume problem still
 * fails, which is what a capture has to do rather than reporting success.
 */
async function replaceFileAtomically(targetPath: string, payload: string): Promise<void> {
  const temporary = `${targetPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
  const transient = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, targetPath);
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "";
      if (attempt >= 4 || !transient.has(code)) {
        await rm(temporary, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

/** Scope-relative path with no traversal, no drive letter and no control bytes. */
export function assertRelativeTargetPath(targetPath: string): void {
  if (!targetPath || targetPath.includes("\0") || targetPath.includes("\r") || targetPath.includes("\n")) {
    throw new Error("Recovery target path is empty or contains control characters.");
  }
  if (path.isAbsolute(targetPath) || /^[A-Za-z]:/.test(targetPath) || targetPath.startsWith("//")) {
    throw new Error(`Recovery target path must be scope-relative: ${targetPath}`);
  }
  const segments = targetPath.replaceAll("\\", "/").split("/");
  if (segments.some((segment) => segment === ".." || segment === "")) {
    throw new Error(`Recovery target path must not traverse out of the scope: ${targetPath}`);
  }
}

function assertInside(root: string, candidate: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Recovery source must live inside the working copy: ${candidate}`);
  }
}

function parseRecoveryRecord(value: unknown): RecoveryRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Partial<RecoveryRecord>;
  if (record.schemaVersion !== 1) return undefined;
  if (typeof record.id !== "string" || typeof record.planId !== "string") return undefined;
  if (typeof record.state !== "string" || !RECOVERY_RECORD_STATES.includes(record.state as RecoveryRecordState)) {
    return undefined;
  }
  if (!Array.isArray(record.targets)) return undefined;
  for (const target of record.targets) {
    if (!target || typeof target.path !== "string") return undefined;
    if (target.state !== "captured" && target.state !== "not-captured" && target.state !== "failed") return undefined;
  }
  return record as RecoveryRecord;
}

/**
 * Scope-relative display path for a captured target. SVN and the manifest both
 * use POSIX separators, so this only normalizes what a Windows status returns.
 */
export function recoveryDisplayPath(targetPath: string): string {
  return targetPath.replaceAll("\\", "/");
}

/** The registry id of the working copy a record belongs to. */
export function recoveryWorkingCopyId(record: RecoveryRecord): string {
  return workingCopyRegistryId(record.workingCopyRoot);
}
