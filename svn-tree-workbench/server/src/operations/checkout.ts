import { createHash } from "node:crypto";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { checkoutPreconditionHash, checkoutPreconditionInput } from "../operation-preconditions.js";
import { normalizeWriteRevision } from "../operation-revision.js";
import { isNativePathInside, toSvnPathArgument } from "../path-security.js";
import { normalizeWriteRepositoryUrl, repositoryTransportKey, repositoryUrlsEqual } from "../repository-url.js";
import type { OperationPreview, OperationRequest } from "../types.js";
import { parsePropertyValuesXml, parseRepositoryInfoXml } from "../xml.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  StoredOperationPreview,
} from "./context.js";
import {
  externalDefinitionCount,
  OperationPostflightError,
  quietExecution,
  runnerOptions,
  singleInfoRunnerOptions,
  type SvnExecutionOptions,
} from "./shared.js";

/**
 * SVN Checkout: the only write outside the active working copy. The preview
 * binds the destination state; the repository is contacted only after the
 * user confirms.
 */

export const CHECKOUT_DEPTHS = new Set(["empty", "files", "immediates", "infinity"]);

export async function previewCheckout(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"checkout">,
  scopeReference: string | undefined,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const { basePath } = common;
  if (scopeReference) {
    const sourceInfo = await ctx.info(scopeReference, execution.signal);
    ctx.assertWriteAllowed(sourceInfo);
  }
  const repositoryUrl = normalizeWriteRepositoryUrl(request.repositoryUrl, "Checkout repository URL");
  const revisionInput = normalizeWriteRevision(request.revision, "Checkout");
  const depth = request.depth ?? "infinity";
  if (!CHECKOUT_DEPTHS.has(depth)) throw new Error("Checkout depth is invalid.");
  const includeExternals = request.includeExternals ?? true;
  const destination = await checkoutDestinationState(ctx, basePath, request.destination);
  const checkoutRequest: Extract<OperationRequest, { kind: "checkout" }> = {
    kind: "checkout",
    repositoryUrl,
    destination: request.destination,
    revision: revisionInput,
    depth,
    includeExternals,
  };
  const stored: StoredOperationPreview = {
    ...common,
    kind: "checkout",
    request: checkoutRequest,
    preconditionHash: checkoutPreconditionHash(
      destination.hash,
      checkoutPreconditionInput(checkoutRequest),
    ),
    destinationPath: destination.destinationPath,
    title: "Confirm SVN Checkout",
    description: "This exact repository URL will be contacted only after you confirm the local destination and options.",
    paths: [destination.destinationPath],
    details: [
      { label: "Repository", value: repositoryUrl },
      {
        label: "Revision",
        value: revisionInput === "HEAD" ? "HEAD (resolved after confirmation)" : `r${revisionInput}`,
      },
      { label: "Depth", value: depth },
      { label: "Externals", value: includeExternals ? "Included" : "Ignored" },
      { label: "Remote validation", value: "Runs after final confirmation", tone: "warning" },
    ],
    warnings: [
      "The repository has not been contacted yet. Its node identity and revision will be verified when the approved job starts.",
      "A failed checkout may leave a partial destination; the workbench will not delete it automatically.",
    ],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeCheckout(
  ctx: OperationContext,
  preview: StoredOperationPreview,
  request: OperationRequestOf<"checkout">,
  execution: SvnExecutionOptions,
) {
  if (!preview.destinationPath) throw new Error("Checkout preview is incomplete.");
  const destination = await checkoutDestinationState(ctx, preview.basePath, request.destination);
  const currentHash = checkoutPreconditionHash(
    destination.hash,
    checkoutPreconditionInput(request),
  );
  if (currentHash !== preview.preconditionHash) {
    throw new Error("Checkout destination changed after preview; checkout was cancelled.");
  }
  const revisionInput = request.revision ?? "HEAD";
  const remoteResult = await ctx.runner.run(
    ["info", "--xml", "-r", revisionInput, "--non-interactive", "--", toSvnPathArgument(request.repositoryUrl)],
    singleInfoRunnerOptions(quietExecution(execution), { cwd: preview.basePath, timeoutMs: 60_000 }, true),
  );
  const remote = parseRepositoryInfoXml(remoteResult.stdout);
  if (!remote.repositoryUuid || !remote.url) throw new Error("Repository URL did not resolve to an SVN node.");
  if (remote.kind !== "dir") throw new Error("Checkout repository URL must identify a directory.");
  if (
    repositoryTransportKey(request.repositoryUrl) !==
      repositoryTransportKey(remote.url)
  ) {
    throw new Error(
      "Checkout repository URL resolved to a different authority; checkout was cancelled before additional repository requests.",
    );
  }
  const resolvedRevision = revisionInput === "HEAD" ? remote.revision : Number(revisionInput);
  if (!Number.isInteger(resolvedRevision) || resolvedRevision <= 0) {
    throw new Error("Checkout repository revision could not be resolved.");
  }
  if (execution.credentials && (request.includeExternals ?? true)) {
    const externalProperties = await ctx.runner.run(
      [
        "propget",
        "svn:externals",
        "--xml",
        "--depth",
        "infinity",
        "-r",
        String(resolvedRevision),
        "--non-interactive",
        "--",
        `${remote.url}@${resolvedRevision}`,
      ],
      runnerOptions(quietExecution(execution), { cwd: preview.basePath, timeoutMs: 90_000 }, true),
    );
    const checkoutHasExternalDefinitions = externalDefinitionCount(
      parsePropertyValuesXml(externalProperties.stdout, "svn:externals"),
    ) > 0;
    if (checkoutHasExternalDefinitions) {
      throw new Error(
        "Checkout cannot forward one session credential to unverified SVN externals. " +
        "Retry with Externals ignored, or clear the session credentials and use repository-specific cached authentication.",
      );
    }
  }
  const destinationAfterRemoteValidation = await checkoutDestinationState(ctx,
    preview.basePath,
    request.destination,
  );
  if (
    checkoutPreconditionHash(
      destinationAfterRemoteValidation.hash,
      checkoutPreconditionInput(request),
    ) !== preview.preconditionHash
  ) {
    throw new Error("Checkout destination changed during repository validation; checkout was cancelled.");
  }
  const checkoutArguments = [
    "checkout",
    "--revision",
    String(resolvedRevision),
    "--depth",
    request.depth ?? "infinity",
  ];
  if (request.includeExternals === false) checkoutArguments.push("--ignore-externals");
  checkoutArguments.push(
    "--non-interactive",
    "--",
    `${request.repositoryUrl}@${resolvedRevision}`,
    toSvnPathArgument(preview.destinationPath),
  );
  execution.onProgress?.({ phase: "checkout", message: "Checking out the approved repository destination." });
  const result = await ctx.runner.run(
    checkoutArguments,
    runnerOptions(execution, { cwd: preview.basePath, timeoutMs: 15 * 60_000, outputEncoding: "native" }, true),
  );
  const completion = {
    kind: "checkout" as const,
    paths: [preview.destinationPath],
    output: result.stdout.trim(),
  };
  try {
    const checkedOutInfo = await ctx.info(preview.destinationPath, execution.signal);
    if (
      checkedOutInfo.repositoryUuid !== remote.repositoryUuid ||
      !repositoryUrlsEqual(checkedOutInfo.repositoryUrl, remote.url)
    ) {
      throw new Error("Checked-out working copy identity did not match the previewed repository.");
    }
    return { ...completion, info: checkedOutInfo };
  } catch (error) {
    throw new OperationPostflightError(completion, error);
  }
}

export async function checkoutDestinationState(ctx: OperationContext, basePath: string, destinationInput: string) {
  if (!destinationInput || /[\0\r\n]/.test(destinationInput)) throw new Error("Checkout destination is required.");
  if (!path.isAbsolute(destinationInput)) throw new Error("Checkout destination must be an absolute path.");
  const destinationPath = path.resolve(destinationInput);
  if (destinationPath === path.resolve(basePath) || !isNativePathInside(basePath, destinationPath)) {
    throw new Error("Checkout destination must be a child of the displayed checkout base.");
  }
  const parentPath = path.dirname(destinationPath);
  let parentDetails;
  try {
    parentDetails = await stat(parentPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Checkout destination parent must be an existing directory.");
    }
    throw error;
  }
  if (!parentDetails.isDirectory()) throw new Error("Checkout destination parent must be an existing directory.");
  const [canonicalBase, canonicalParent] = await Promise.all([realpath(basePath), realpath(parentPath)]);
  if (!isNativePathInside(canonicalBase, canonicalParent)) throw new Error("Checkout destination resolves outside its allowed base.");
  const details = await lstat(destinationPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const exists = details !== undefined;
  if (details && !details.isDirectory()) throw new Error("Checkout destination already exists and is not a directory.");
  const empty = !details || (await readdir(destinationPath)).length === 0;
  if (!empty) throw new Error("Checkout destination must not exist or must be an empty directory.");
  if (ctx.isPathWriteProtected(destinationPath)) throw new Error("Checkout destination overlaps a protected read-only workspace.");
  const hash = createHash("sha256").update(JSON.stringify({ canonicalBase, canonicalParent, destinationPath, exists, empty })).digest("hex");
  return { destinationPath, exists, empty, hash };
}
