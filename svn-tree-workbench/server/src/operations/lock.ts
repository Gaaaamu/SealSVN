import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { WorkbenchHttpError } from "../http-errors.js";
import { toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parsePathInfoXml } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  MAX_SVN_MESSAGE_BYTES,
  quietExecution,
  singleInfoRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";
import { resolveOperationPaths } from "./working-copy-state.js";

/**
 * SVN Lock and Unlock: never steals or breaks a lock. The preview binds the
 * local and repository lock state of every exact file.
 */

/** The trimmed lock message, rejected before any other preview work runs. */
export function normalizeLockMessage(message: string | undefined): string {
  const lockMessage = (message ?? "").trim();
  if (lockMessage.includes("\0")) {
    throw new Error("Lock message contains an unsupported NUL character.");
  }
  if (Buffer.byteLength(lockMessage, "utf8") > MAX_SVN_MESSAGE_BYTES) {
    throw new Error("Lock message is too large.");
  }
  return lockMessage;
}

export async function previewLock(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"lock" | "unlock">,
  lockMessage: string | undefined,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const resolved = await resolveOperationPaths(ctx, snapshot.info, request.paths);
  const lockState = await pathLockFingerprint(ctx, snapshot.info, resolved.absolutePaths, quietExecution(execution));
  if (request.kind === "lock") {
    const alreadyLocked = lockState.states.filter((state) => state.remote.lock);
    if (alreadyLocked.length) {
      throw new WorkbenchHttpError("SVN_LOCK_ALREADY_HELD",
        `Already locked in the repository: ${alreadyLocked.map((state) => `${toRelativeDisplayPath(snapshot.info.scopePath, state.absolutePath)} (${state.remote.lock?.owner || "unknown"})`).join(", ")}`,
        { owners: [...new Set(alreadyLocked.map((state) => state.remote.lock?.owner || "unknown"))].join(", ") });
    }
  } else {
    const notOwned = lockState.states.filter((state) => !state.local.lock?.token);
    if (notOwned.length) throw new Error(`This working copy does not own a lock for: ${notOwned.map((state) => toRelativeDisplayPath(snapshot.info.scopePath, state.absolutePath)).join(", ")}`);
  }
  const stored: StoredOperationPreview = {
    ...common,
    kind: request.kind,
    scopePath: snapshot.info.scopePath,
    request: request.kind === "lock" ? { ...request, message: lockMessage ?? "" } : request,
    preconditionHash: lockState.fingerprint,
    title: request.kind === "lock" ? "Confirm SVN Lock" : "Confirm SVN Unlock",
    description: request.kind === "lock"
      ? "Locks these versioned files in the repository. Existing locks are never stolen."
      : "Releases locks owned by this working copy. Other users' locks are never broken.",
    paths: resolved.paths,
    details: request.kind === "lock" && lockMessage
      ? [{ label: "Lock message", value: lockMessage }]
      : [],
    warnings: [],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeLock(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"lock" | "unlock">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  const resolved = await resolveOperationPaths(ctx, info, preview.paths);
  const currentState = await pathLockFingerprint(ctx, info, resolved.absolutePaths, quietExecution(execution));
  if (currentState.fingerprint !== preview.preconditionHash) {
    throw new Error("Repository lock state changed after preview; the operation was cancelled.");
  }
  let output: string;
  if (request.kind === "lock" && request.message) {
    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "svn-tree-workbench-lock-message-"));
    try {
      const messageFile = path.join(temporaryDirectory, "message.txt");
      await writeFile(messageFile, request.message, "utf8");
      execution.onProgress?.({ phase: "lock", message: "Locking the approved repository paths." });
      output = await ctx.runPathOperation("lock", ["--file", messageFile, "--encoding", "UTF-8"], info.scopePath, resolved.absolutePaths, 180_000, execution, true);
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
  } else {
    execution.onProgress?.({ phase: request.kind, message: `${request.kind === "lock" ? "Locking" : "Unlocking"} the approved repository paths.` });
    output = await ctx.runPathOperation(request.kind, [], info.scopePath, resolved.absolutePaths, 180_000, execution, true);
  }
  return { kind: request.kind, paths: preview.paths, output };
}

async function pathLockFingerprint(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  absolutePaths: readonly string[],
  execution: SvnExecutionOptions = {},
) {
  const states = [];
  for (const absolutePath of absolutePaths) {
    const details = await stat(absolutePath);
    if (!details.isFile()) throw new Error(`SVN locks are supported for files only: ${absolutePath}`);
    const localResult = await ctx.runner.run(
      ["info", "--xml", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
      singleInfoRunnerOptions(execution, { cwd: info.scopePath, timeoutMs: 30_000 }),
    );
    const local = parsePathInfoXml(localResult.stdout);
    if (!local.url || local.kind !== "file" || local.repositoryUuid !== info.repositoryUuid) {
      throw new Error(`Path is not a versioned file in the active repository: ${absolutePath}`);
    }
    const remoteResult = await ctx.runner.run(
      ["info", "--xml", "-r", "HEAD", "--non-interactive", "--", `${local.url}@HEAD`],
      singleInfoRunnerOptions(execution, { cwd: info.scopePath, timeoutMs: 60_000 }, true),
    );
    const remote = parsePathInfoXml(remoteResult.stdout);
    states.push({
      absolutePath,
      local,
      remote,
    });
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(states.map(({ absolutePath, local, remote }) => ({ absolutePath, local, remote }))))
    .digest("hex");
  return { states, fingerprint };
}
