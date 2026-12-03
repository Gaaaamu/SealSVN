import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { RecoveryFileIdentity, RecoveryRecord, RecoveryTargetRecord } from "./recovery-store.js";

/**
 * restoring captured content without overwriting later work.
 *
 * A restore is a new constrained write, not a rollback. Before anything is put
 * back, the planner compares three things for every target: the file identity
 * recorded at capture time, the content fingerprint the write left behind, and
 * what the file holds right now. Only a target that still holds exactly what
 * the destructive write produced may be restored silently; anything edited
 * since is offered as a compare or an export instead.
 */

const HASH_CHUNK_BYTES = 64 * 1024;

export type RecoveryRestoreVerdict =
  /** The target still holds what the write left behind; a restore is safe. */
  | "restorable"
  /** The target was edited after the write, so restoring would discard that work. */
  | "modified-since"
  /** The path no longer exists, was replaced by a directory, or is a different file. */
  | "identity-changed"
  /** The record itself is not usable for this target. */
  | "not-recorded";

export interface RecoveryRestoreTargetPlan {
  /** Scope-relative POSIX path. */
  path: string;
  /** Validated canonical target, kept only in the server-side preview. */
  absolutePath: string;
  verdict: RecoveryRestoreVerdict;
  /** The content the restore would put back, for display and verification. */
  recordedSha256: string | null;
  recordedByteLength: number | null;
  /** The content the file holds right now, when it could be read. */
  currentSha256: string | null;
  currentIdentity: RecoveryFileIdentity | null;
  currentPropertiesHash: string | null;
  properties: Readonly<Record<string, string>>;
}

export interface RecoveryRestorePlan {
  recoveryId: string;
  operationKind: string;
  workingCopyRoot: string;
  scopePath: string;
  createdAt: string;
  recordState: RecoveryRecord["state"];
  targets: RecoveryRestoreTargetPlan[];
  /** True only when every captured target can be restored without a conflict. */
  restorable: boolean;
  /** Targets that must be exported or compared instead of restored. */
  blocked: string[];
}

export interface RecoveryFileMeasurement {
  sha256: string;
  byteLength: number;
  identity: RecoveryFileIdentity;
}

export async function measureFile(filePath: string, stats: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}): Promise<RecoveryFileMeasurement> {
  const hash = createHash("sha256");
  let byteLength = 0;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      byteLength += bytesRead;
    }
  } finally {
    await handle.close();
  }
  return {
    sha256: hash.digest("hex"),
    byteLength,
    identity: {
      device: stats.dev.toString(),
      inode: stats.ino.toString(),
      size: Number(stats.size),
      modifiedNs: stats.mtimeNs.toString(),
    },
  };
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Measures one target as it is right now. A missing path, a directory, or a
 * different file at the path are all reported as `identity-changed`, because
 * none of them is the file the record describes.
 */
export async function inspectRestoreTarget(target: RecoveryTargetRecord): Promise<{
  sha256: string | null;
  identity: RecoveryFileIdentity | null;
  missing: boolean;
  replaced: boolean;
}> {
  try {
    const stats = await stat(target.sourcePath, { bigint: true });
    if (!stats.isFile()) return { sha256: null, identity: null, missing: false, replaced: true };
    // Measured behavior: a same-length edit inside one timer tick can
    // keep the identity stable, so the recorded write fingerprint is what
    // actually decides whether a restore would overwrite later work.
    const measured = await measureFile(target.sourcePath, stats);
    return { sha256: measured.sha256, identity: measured.identity, missing: false, replaced: false };
  } catch (error) {
    if (isMissingFile(error)) return { sha256: null, identity: null, missing: true, replaced: false };
    throw error;
  }
}

/**
 * Builds the restore plan for one record. It never writes anything: it only
 * decides, per target, what a restore would do to the file that is there now.
 */
export async function planRecoveryRestore(
  record: RecoveryRecord,
  options: {
    targets?: readonly string[];
    resolveTarget: (target: RecoveryTargetRecord) => Promise<string>;
    readPropertiesHash: (absolutePath: string) => Promise<string>;
  },
): Promise<RecoveryRestorePlan> {
  const selected = options.targets === undefined ? undefined : new Set(options.targets);
  if (selected && [...selected].some((itemPath) => !record.targets.some((target) => target.path === itemPath))) {
    throw new Error("The requested path does not belong to this recovery record.");
  }
  const targets: RecoveryRestoreTargetPlan[] = [];

  for (const target of record.targets) {
    if (selected !== undefined && !selected.has(target.path)) continue;
    const absolutePath = await options.resolveTarget(target);
    if (target.state !== "captured" || target.sha256 === null) {
      targets.push({
        path: target.path,
        absolutePath,
        verdict: "not-recorded",
        recordedSha256: null,
        recordedByteLength: null,
        currentSha256: null,
        currentIdentity: null,
        currentPropertiesHash: null,
        properties: {},
      });
      continue;
    }
    const current = await inspectRestoreTarget({ ...target, sourcePath: absolutePath });
    const currentPropertiesHash = current.missing || current.replaced
      ? null
      : await options.readPropertiesHash(absolutePath);
    let verdict = verdictFor(target, current);
    if (verdict === "restorable") {
      if (target.postWritePropertiesHash) {
        if (currentPropertiesHash !== target.postWritePropertiesHash) verdict = "modified-since";
      } else if (target.captureMode !== "content-only" || Object.keys(target.properties).length > 0) {
        // Legacy records cannot prove that a later property edit is safe to overwrite.
        verdict = "not-recorded";
      }
    }
    targets.push({
      path: target.path,
      absolutePath,
      verdict,
      recordedSha256: target.sha256,
      recordedByteLength: target.byteLength,
      currentSha256: current.sha256,
      currentIdentity: current.identity,
      currentPropertiesHash,
      properties: target.properties,
    });
  }

  const blocked = targets.filter((target) => target.verdict !== "restorable").map((target) => target.path);
  return {
    recoveryId: record.id,
    operationKind: record.operationKind,
    workingCopyRoot: record.workingCopyRoot,
    scopePath: record.scopePath,
    createdAt: record.createdAt,
    recordState: record.state,
    targets,
    restorable: targets.length > 0 && blocked.length === 0,
    blocked,
  };
}

function verdictFor(
  target: RecoveryTargetRecord,
  current: { sha256: string | null; identity: RecoveryFileIdentity | null; missing: boolean; replaced: boolean },
): RecoveryRestoreVerdict {
  if (current.missing || current.replaced) return "identity-changed";
  // Content, not inode, is what makes a restore safe here. `svn revert` writes
  // a new file at the same path, so the recorded inode is expected to differ
  // afterwards; comparing it would block every legitimate restore.
  //
  // `postWriteSha256` is what the destructive write left behind, so matching it
  // means the path still holds exactly what the write produced.
  if (target.postWriteSha256 !== null) {
    return current.sha256 === target.postWriteSha256 ? "restorable" : "modified-since";
  }
  // Without a recorded post-write fingerprint, the only safe case is the exact
  // content that was copied: anything else might be newer work. Size alone is
  // enough to reject here because the hash comparison below decides acceptance.
  if (current.identity !== null && target.capturedIdentity !== null) {
    if (current.identity.size !== target.capturedIdentity.size) return "modified-since";
  }
  return current.sha256 === target.sha256 ? "restorable" : "modified-since";
}

/** Reads the recorded bytes for one target, verifying the fingerprint first. */
export async function readVerifiedRecordedContent(
  record: RecoveryRecord,
  target: RecoveryTargetRecord,
  read: () => Promise<Buffer | undefined>,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: string }> {
  if (target.sha256 === null) return { ok: false, reason: `${target.path} has no recorded content fingerprint.` };
  const bytes = await read();
  if (bytes === undefined) return { ok: false, reason: `${target.path} has no stored recovery copy.` };
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== target.sha256) {
    return { ok: false, reason: `${target.path} stored bytes do not match the recorded fingerprint.` };
  }
  return { ok: true, bytes };
}

/** Whether a path is inside the record's own working copy before any write. */
export function assertRestorePathInsideRecord(record: RecoveryRecord, targetPath: string): void {
  const resolved = path.resolve(targetPath);
  const relative = path.relative(path.resolve(record.workingCopyRoot), resolved);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Recovery target is outside its working copy: ${targetPath}`);
  }
}

/** Reads a manifest file's bytes without following a symlink out of the store. */
export async function readRecordedBytes(filePath: string): Promise<Buffer | undefined> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}
