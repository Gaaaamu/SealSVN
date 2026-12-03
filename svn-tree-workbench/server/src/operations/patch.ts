import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { patchPreconditionHash } from "../operation-preconditions.js";
import { toRelativeDisplayPath, toSvnPathArgument } from "../path-security.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import { parseStatusXml, statusStructureFingerprint } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  fileExists,
  hashFile,
  MAX_EXACT_OPERATION_TARGETS,
  quietExecution,
  statusRunnerOptions,
  streamingExecution,
  type SvnExecutionOptions,
} from "./shared.js";
import { assertSameWorkingCopy } from "./working-copy-state.js";

/**
 * SVN patch apply: the exact reviewed patch bytes, bound to a dry run and to
 * the state of every target path. The bytes are zeroed when the preview is
 * disposed.
 */

function decodePatchWriteValue(value: string, encoding: "utf8" | "base64"): Buffer {
  if (encoding === "utf8") return Buffer.from(value, "utf8");
  const compact = value.replace(/[\t\r\n ]/gu, "");
  if (compact.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(compact)) {
    throw new Error("Patch input is not canonical base64.");
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.toString("base64") !== compact) {
    bytes.fill(0);
    throw new Error("Patch input is not canonical base64.");
  }
  return bytes;
}

export async function previewPatch(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"patch-apply">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const patchEncoding = request.patchEncoding ?? "utf8";
  const patchBytes = decodePatchWriteValue(request.patch, patchEncoding);
  try {
    const patchPlan = ctx.inspectionTools.inspectPatch(patchBytes, {
      ...(request.strip === undefined ? {} : { strip: request.strip }),
      workingCopyRoot: snapshot.info.scopePath,
    });
    if (patchPlan.paths.length > MAX_EXACT_OPERATION_TARGETS) {
      throw new Error(`Patch input exceeded the ${MAX_EXACT_OPERATION_TARGETS}-target safety limit.`);
    }
    if (patchPlan.paths.some((target) => target.path.split("/").some((segment) => segment.toLocaleLowerCase("en-US") === ".svn"))) {
      throw new Error("Patch targets cannot include SVN administrative metadata.");
    }
    const absolutePaths = patchPlan.paths.map((target) => target.absolutePath!);
    ctx.assertWriteAllowed(snapshot.info, absolutePaths);
    const localState = await patchTargetsFingerprint(ctx, snapshot.info, absolutePaths, quietExecution(execution));
    const dryRun = await ctx.inspectionTools.applyPatch(
      { patch: patchBytes, workingCopyRoot: snapshot.info.scopePath, strip: patchPlan.strip, dryRun: true },
      {
        cwd: snapshot.info.scopePath,
        ...(execution.signal ? { signal: execution.signal } : {}),
        ...(execution.credentials ? { credentials: execution.credentials } : {}),
      },
    );
    if (dryRun.failed || dryRun.conflicted) {
      throw new Error(`Patch dry run reported rejected, skipped, or conflicted targets: ${dryRun.issues.join("; ") || "review the SVN patch output"}`);
    }
    const patchDryRunHash = createHash("sha256").update(dryRun.output).digest("hex");
    const preconditionHash = patchPreconditionHash({
      patchSha256: patchPlan.sha256,
      paths: patchPlan.paths,
      localState,
      dryRunHash: patchDryRunHash,
    });
    const stored: StoredOperationPreview = {
      ...common,
      kind: "patch-apply",
      scopePath: snapshot.info.scopePath,
      request: { kind: "patch-apply", patch: "", patchEncoding, strip: patchPlan.strip },
      preconditionHash,
      patchBytes,
      patchPlan,
      patchDryRunHash,
      patchDryRunOutput: dryRun.output,
      title: "Confirm SVN Patch Apply",
      description: "Applies the exact reviewed patch bytes to the active working-copy scope.",
      paths: patchPlan.paths.map((target) => target.path),
      details: [
        { label: "Patch bytes", value: String(patchPlan.byteLength) },
        { label: "Patch SHA-256", value: patchPlan.sha256 },
        { label: "Strip components", value: String(patchPlan.strip) },
        { label: "Working copy scope", value: snapshot.info.scopePath },
        { label: "Working copy root", value: snapshot.info.workingCopyRoot },
        { label: "Dry-run SHA-256", value: patchDryRunHash },
        ...(dryRun.output.trim() ? [{ label: "Dry-run output excerpt", value: dryRun.output.trim().slice(0, 8192) }] : []),
      ],
      warnings: ["Patch application creates local working-copy changes only; review and commit them separately."],
    };
    return ctx.storeOperationPreview(stored);
  } catch (error) {
    patchBytes.fill(0);
    throw error;
  }
}

export async function executePatch(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"patch-apply">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.patchBytes || !preview.patchPlan || !preview.patchDryRunHash) throw new Error("Patch preview is incomplete.");
  const patchPlan = ctx.inspectionTools.inspectPatch(preview.patchBytes, {
    ...(request.strip === undefined ? {} : { strip: request.strip }),
    workingCopyRoot: info.scopePath,
  });
  if (
    patchPlan.sha256 !== preview.patchPlan.sha256 ||
    patchPlan.strip !== preview.patchPlan.strip ||
    JSON.stringify(patchPlan.paths) !== JSON.stringify(preview.patchPlan.paths)
  ) {
    throw new Error("Patch bytes or resolved target paths changed after preview.");
  }
  const absolutePaths = patchPlan.paths.map((target) => target.absolutePath!);
  ctx.assertWriteAllowed(info, absolutePaths);
  const localState = await patchTargetsFingerprint(ctx, info, absolutePaths, quietExecution(execution));
  const dryRun = await ctx.inspectionTools.applyPatch(
    { patch: preview.patchBytes, workingCopyRoot: info.scopePath, strip: patchPlan.strip, dryRun: true },
    {
      cwd: info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    },
  );
  if (dryRun.failed || dryRun.conflicted) {
    throw new Error(`Patch dry run reported rejected, skipped, or conflicted targets: ${dryRun.issues.join("; ") || "review the SVN patch output"}`);
  }
  const dryRunHash = createHash("sha256").update(dryRun.output).digest("hex");
  const currentHash = patchPreconditionHash({
    patchSha256: patchPlan.sha256,
    paths: patchPlan.paths,
    localState,
    dryRunHash,
  });
  if (currentHash !== preview.preconditionHash || dryRunHash !== preview.patchDryRunHash) {
    throw new Error("Patch targets or dry-run result changed after preview; patch application was cancelled.");
  }
  execution.onProgress?.({ phase: "patch-apply", message: "Applying the approved SVN patch." });
  const result = await ctx.inspectionTools.applyPatch(
    { patch: preview.patchBytes, workingCopyRoot: info.scopePath, strip: patchPlan.strip, dryRun: false },
    {
      cwd: info.scopePath,
      ...streamingExecution(execution),
    },
  );
  if (result.failed || result.conflicted) {
    throw new Error(`Patch application reported rejected, skipped, or conflicted targets after writing began: ${result.issues.join("; ") || "review the SVN patch output"}`);
  }
  return { kind: "patch-apply" as const, paths: patchPlan.paths.map((target) => target.path), output: result.output.trim() };
}

async function patchTargetsFingerprint(
  ctx: OperationContext,
  info: WorkingCopyInfo,
  absolutePaths: readonly string[],
  execution: SvnExecutionOptions = {},
): Promise<string> {
  const states = [];
  for (const absolutePath of absolutePaths) {
    ctx.assertWriteAllowed(info, [absolutePath]);
    let details: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      details = await lstat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (details?.isSymbolicLink()) throw new Error("Patch targets cannot be symbolic links or junctions.");
    if (details && !details.isFile() && !details.isDirectory()) {
      throw new Error("Patch targets must be files, directories, or new file paths.");
    }
    let ownerPath = details ? absolutePath : path.dirname(absolutePath);
    while (!(await fileExists(ownerPath))) {
      const parent = path.dirname(ownerPath);
      if (parent === ownerPath) throw new Error("Patch target has no existing versioned parent.");
      ownerPath = parent;
    }
    const owner = await ctx.info(ownerPath, execution.signal);
    assertSameWorkingCopy(info, owner, "Patch target");
    const statusResult = await ctx.runner.run(
      ["status", "--xml", "--verbose", "--ignore-externals", "--depth", "empty", "--non-interactive", "--", toSvnPathArgument(absolutePath)],
      statusRunnerOptions(quietExecution(execution), { cwd: info.scopePath, timeoutMs: 90_000 }),
    );
    const targetStatus = await parseStatusXml(statusResult.stdout, info);
    const targetStructure = statusStructureFingerprint(statusResult.stdout, info);
    if (details && targetStatus.items.some((item) => item.itemStatus === "unversioned" || item.itemStatus === "ignored")) {
      throw new Error(`Patch cannot overwrite an existing unversioned or ignored file: ${toRelativeDisplayPath(info.scopePath, absolutePath)}`);
    }
    states.push({
      absolutePath,
      exists: Boolean(details),
      size: details?.size,
      mtimeMs: details?.mtimeMs,
      contentHash: details?.isFile() ? await hashFile(absolutePath) : undefined,
      statusStructureHash: targetStructure.hash,
      ownerUrl: owner.repositoryUrl,
      ownerRoot: owner.workingCopyRoot,
    });
  }
  return createHash("sha256").update(JSON.stringify(states)).digest("hex");
}
