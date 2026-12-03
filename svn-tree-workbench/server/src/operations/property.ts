import { createHash } from "node:crypto";
import os from "node:os";
import { propertyDeletePreconditionHash, propertySetPreconditionHash } from "../operation-preconditions.js";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import {
  MAX_APPROVAL_TEXT_REVIEW_CHARACTERS,
  MAX_EXACT_OPERATION_TARGETS,
  nativePathsEqual,
  quietExecution,
  streamingExecution,
  type SvnExecutionOptions,
} from "./shared.js";
import { localStructureFingerprint, resolveOperationPaths } from "./working-copy-state.js";

/**
 * SVN property set and delete on exact versioned paths at depth empty. The
 * value bytes stay server-side and are zeroed when the preview is disposed.
 */

const MAX_PROPERTY_WRITE_BYTES = 64 * 1024;

function decodePropertyWriteValue(value: string, encoding: "utf8" | "base64"): Buffer {
  if (encoding === "utf8") {
    if (value.includes("\0")) throw new Error("Property text cannot contain NUL characters.");
    const bytes = Buffer.from(value, "utf8");
    if (bytes.length > MAX_PROPERTY_WRITE_BYTES) throw new Error("Property value exceeds the 65536-byte write limit.");
    return bytes;
  }
  const compact = value.replace(/[\t\r\n ]/gu, "");
  if (compact.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(compact)) {
    throw new Error("Property value is not canonical base64.");
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.toString("base64") !== compact) throw new Error("Property value is not canonical base64.");
  if (bytes.length > MAX_PROPERTY_WRITE_BYTES) throw new Error("Property value exceeds the 65536-byte write limit.");
  return bytes;
}

export async function previewProperty(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"property-set" | "property-delete">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  if (!request.paths.length || request.paths.length > MAX_EXACT_OPERATION_TARGETS) {
    throw new Error(`Property changes require between 1 and ${MAX_EXACT_OPERATION_TARGETS} exact targets.`);
  }
  const propertyName = request.name.trim();
  if (!propertyName || propertyName.length > 1024 || /[\0\r\n]/u.test(propertyName)) {
    throw new Error("SVN property name is invalid.");
  }
  const resolved = await resolveOperationPaths(ctx, snapshot.info, request.paths);
  const localState = await localStructureFingerprint(ctx, snapshot.info, resolved.absolutePaths, quietExecution(execution));
  const currentProperties = await Promise.all(resolved.absolutePaths.map((absolutePath) =>
    ctx.inspectionTools.listProperties(absolutePath, {
      cwd: snapshot.info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    })));
  if (request.kind === "property-delete") {
    const missing = currentProperties.flat().filter((target) => !target.properties.some((property) => property.name === propertyName));
    if (missing.length) throw new Error(`Property ${propertyName} is not explicitly set on every selected path.`);
    const preconditionHash = propertyDeletePreconditionHash({
      localState,
      propertyName,
      currentProperties,
    });
    const stored: StoredOperationPreview = {
      ...common,
      kind: "property-delete",
      scopePath: snapshot.info.scopePath,
      request: { kind: "property-delete", paths: resolved.paths, name: propertyName },
      preconditionHash,
      propertyTargets: resolved.absolutePaths,
      title: "Confirm SVN Property Delete",
      description: "Deletes this exact property from each reviewed versioned path at depth empty.",
      paths: resolved.paths,
      details: [
        { label: "Property", value: propertyName },
        { label: "Targets", value: `${resolved.paths.length} exact path(s)` },
        { label: "Working copy scope", value: snapshot.info.scopePath },
        { label: "Working copy root", value: snapshot.info.workingCopyRoot },
      ],
      warnings: ["This changes working-copy properties only; commit the property changes separately."],
    };
    return ctx.storeOperationPreview(stored);
  }
  const valueEncoding = request.valueEncoding ?? "utf8";
  const propertyBytes = decodePropertyWriteValue(request.value, valueEncoding);
  try {
    const valueSha256 = createHash("sha256").update(propertyBytes).digest("hex");
    const preconditionHash = propertySetPreconditionHash({
      localState,
      propertyName,
      currentProperties,
      valueSha256,
      valueEncoding,
    });
    const fullValueReview = valueEncoding === "utf8"
      ? propertyBytes.toString("utf8")
      : `[base64] ${request.value.replace(/[\t\r\n ]/gu, "")}`;
    const valueReviewTruncated = fullValueReview.length > MAX_APPROVAL_TEXT_REVIEW_CHARACTERS;
    const valueReview = valueReviewTruncated
      ? `${fullValueReview.slice(0, MAX_APPROVAL_TEXT_REVIEW_CHARACTERS)}\n… [review excerpt truncated; verify byte count and SHA-256]`
      : fullValueReview;
    const stored: StoredOperationPreview = {
      ...common,
      kind: "property-set",
      scopePath: snapshot.info.scopePath,
      request: { kind: "property-set", paths: resolved.paths, name: propertyName, value: "", valueEncoding },
      preconditionHash,
      propertyBytes,
      propertyTargets: resolved.absolutePaths,
      title: "Confirm SVN Property Set",
      description: "Sets this exact property value on each reviewed versioned path at depth empty.",
      paths: resolved.paths,
      details: [
        { label: "Property", value: propertyName },
        { label: "Value", value: valueReview },
        { label: "Value bytes", value: String(propertyBytes.length) },
        { label: "Value SHA-256", value: valueSha256 },
        { label: "Working copy scope", value: snapshot.info.scopePath },
        { label: "Working copy root", value: snapshot.info.workingCopyRoot },
      ],
      warnings: [
        "This changes working-copy properties only; commit the property changes separately.",
        ...(valueReviewTruncated ? ["The displayed property value is an excerpt; the approved full value is bound by byte count and SHA-256."] : []),
      ],
    };
    return ctx.storeOperationPreview(stored);
  } catch (error) {
    propertyBytes.fill(0);
    throw error;
  }
}

export async function executeProperty(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"property-set" | "property-delete">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.propertyTargets?.length) throw new Error("Property preview is incomplete.");
  const resolved = await resolveOperationPaths(ctx, info, request.paths);
  if (
    resolved.absolutePaths.length !== preview.propertyTargets.length ||
    resolved.absolutePaths.some((target, index) => !nativePathsEqual(target, preview.propertyTargets![index]!))
  ) {
    throw new Error("Property target paths changed after preview.");
  }
  const localState = await localStructureFingerprint(ctx, info, resolved.absolutePaths, quietExecution(execution));
  const currentProperties = await Promise.all(resolved.absolutePaths.map((absolutePath) =>
    ctx.inspectionTools.listProperties(absolutePath, {
      cwd: info.scopePath,
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    })));
  const currentHash = request.kind === "property-set"
    ? (() => {
        if (!preview.propertyBytes) throw new Error("Property value preview is incomplete.");
        const valueSha256 = createHash("sha256").update(preview.propertyBytes).digest("hex");
        return propertySetPreconditionHash({
          localState,
          propertyName: request.name,
          currentProperties,
          valueSha256,
          valueEncoding: request.valueEncoding ?? "utf8",
        });
      })()
    : propertyDeletePreconditionHash({
        localState,
        propertyName: request.name,
        currentProperties,
      });
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Property targets or current property values changed after preview; the operation was cancelled.");
  }
  const output: string[] = [];
  for (let index = 0; index < resolved.absolutePaths.length; index += 1) {
    const target = resolved.absolutePaths[index]!;
    execution.onProgress?.({
      phase: request.kind,
      message: `${request.kind === "property-set" ? "Setting" : "Deleting"} the approved SVN property.`,
      ...(resolved.paths[index] ? { currentPath: resolved.paths[index] } : {}),
    });
    if (request.kind === "property-set") {
      if (!preview.propertyBytes) throw new Error("Property value preview is incomplete.");
      await ctx.inspectionTools.setProperty(target, request.name, preview.propertyBytes, {
        cwd: info.scopePath,
        ...streamingExecution(execution),
      });
      output.push(`Set ${request.name} on ${resolved.paths[index]}.`);
    } else {
      await ctx.inspectionTools.deleteProperty(target, request.name, {
        cwd: info.scopePath,
        ...streamingExecution(execution),
      });
      output.push(`Deleted ${request.name} from ${resolved.paths[index]}.`);
    }
  }
  return { kind: request.kind, paths: resolved.paths, output: output.join(os.EOL) };
}
