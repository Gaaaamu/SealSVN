import { createHash } from "node:crypto";
import type { OperationPreview, StatusSnapshot, WorkingCopyInfo } from "../types.js";
import type {
  OperationContext,
  OperationRequestOf,
  PreviewCommon,
  ScopedOperationPreview,
  StoredOperationPreview,
} from "./context.js";
import { MAX_APPROVAL_TEXT_REVIEW_CHARACTERS, streamingExecution, type SvnExecutionOptions } from "./shared.js";

/**
 * SVN Branch and Tag: one repository-side cheap copy at the reviewed URL and
 * pinned revision, with the commit message bound by byte count and SHA-256.
 */

export async function previewBranchTag(
  ctx: OperationContext,
  common: PreviewCommon,
  request: OperationRequestOf<"branch" | "tag">,
  snapshot: StatusSnapshot,
  execution: SvnExecutionOptions,
): Promise<OperationPreview> {
  const plan = await ctx.branchMerge.prepareCopy(
    { repositoryRoot: snapshot.info.repositoryRoot, repositoryUuid: snapshot.info.repositoryUuid },
    request,
    {
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    },
  );
  const messageBytes = Buffer.byteLength(plan.message, "utf8");
  const messageSha256 = createHash("sha256").update(plan.message, "utf8").digest("hex");
  const messageReviewTruncated = plan.message.length > MAX_APPROVAL_TEXT_REVIEW_CHARACTERS;
  const messageReview = messageReviewTruncated
    ? `${plan.message.slice(0, MAX_APPROVAL_TEXT_REVIEW_CHARACTERS)}\n… [review excerpt truncated; verify byte count and SHA-256]`
    : plan.message;
  const stored: StoredOperationPreview = {
    ...common,
    kind: request.kind,
    scopePath: snapshot.info.scopePath,
    repositoryUuid: snapshot.info.repositoryUuid,
    request: {
      kind: request.kind,
      sourceUrl: plan.sourceUrl,
      targetUrl: plan.targetUrl,
      sourceRevision: String(plan.sourceRevision),
      message: plan.message,
    },
    preconditionHash: plan.stateToken,
    branchTagPlan: plan,
    title: request.kind === "branch" ? "Confirm SVN Branch" : "Confirm SVN Tag",
    description: `Creates one repository-side cheap copy at the exact reviewed URL and pinned revision.`,
    paths: [plan.targetUrl],
    details: [
      { label: "Source", value: plan.sourceUrl },
      { label: "Source revision", value: `r${plan.sourceRevision}` },
      { label: "Destination", value: plan.targetUrl },
      { label: "Commit message", value: messageReview },
      { label: "Message bytes", value: String(messageBytes) },
      { label: "Message SHA-256", value: messageSha256 },
    ],
    warnings: [
      "This commits a new repository path immediately; it does not create local working-copy changes.",
      ...(messageReviewTruncated ? ["The displayed commit message is an excerpt; the approved full message is bound by byte count and SHA-256."] : []),
    ],
  };
  return ctx.storeOperationPreview(stored);
}

export async function executeBranchTag(
  ctx: OperationContext,
  preview: ScopedOperationPreview,
  request: OperationRequestOf<"branch" | "tag">,
  info: WorkingCopyInfo,
  execution: SvnExecutionOptions,
) {
  if (!preview.branchTagPlan || !preview.repositoryUuid) throw new Error("Branch or tag preview is incomplete.");
  const currentPlan = await ctx.branchMerge.prepareCopy(
    { repositoryRoot: info.repositoryRoot, repositoryUuid: info.repositoryUuid },
    request,
    {
      ...(execution.signal ? { signal: execution.signal } : {}),
      ...(execution.credentials ? { credentials: execution.credentials } : {}),
    },
  );
  if (currentPlan.stateToken !== preview.preconditionHash || currentPlan.stateToken !== preview.branchTagPlan.stateToken) {
    throw new Error("Branch or tag repository state changed after preview; the operation was cancelled.");
  }
  execution.onProgress?.({ phase: request.kind, message: `Creating the approved SVN ${request.kind}.` });
  const result = await ctx.branchMerge.executeCopy(currentPlan, streamingExecution(execution));
  return {
    kind: request.kind,
    paths: [currentPlan.targetUrl],
    output: result.stdout.trim(),
    revision: result.committedRevision ?? result.repositoryRevision,
  };
}
