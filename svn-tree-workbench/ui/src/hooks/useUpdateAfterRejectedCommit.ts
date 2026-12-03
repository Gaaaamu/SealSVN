import { useCallback, useRef, useState } from "preact/hooks";
import type { OperationJobSnapshot, OperationKind, OperationRequest } from "../types";

/**
 * The Update a rejected commit points to. These are the advanced form's own
 * defaults (whole scope, HEAD, working-copy depth, externals included), so the
 * shortcut previews exactly what the form would have proposed.
 */
export function updateAfterRejectedCommitRequest(): OperationRequest {
  return { kind: "update", paths: [], revision: "HEAD", depth: "working", includeExternals: true };
}

export interface UpdateAfterRejectedCommitOptions {
  /** Opens the operation task and returns whether it obtained the write intent. */
  beginOperation: (kind: OperationKind, paths?: string[], accept?: undefined, extra?: { reviewDirectly: true }) => boolean;
  reviewOperation: (request: OperationRequest) => Promise<void>;
}

/**
 * Recovery from an out-of-date commit: open the Update preview directly, never
 * its execution. The one-time preview and the user's final confirmation stay
 * mandatory; only the parameter form is skipped, and it reappears with the
 * same defaults if the preview fails.
 */
export function useUpdateAfterRejectedCommit({ beginOperation, reviewOperation }: UpdateAfterRejectedCommitOptions) {
  // Identity of the reviewed request; an edited form request is a new object.
  const pendingRequest = useRef<OperationRequest>();
  const [jobId, setJobId] = useState<string>();

  const start = useCallback(() => {
    if (!beginOperation("update", [], undefined, { reviewDirectly: true })) return;
    const request = updateAfterRejectedCommitRequest();
    pendingRequest.current = request;
    void reviewOperation(request);
  }, [beginOperation, reviewOperation]);

  /** Records which started job, if any, is this shortcut's Update. */
  const noteStarted = useCallback((request: OperationRequest | undefined, job: OperationJobSnapshot) => {
    const followUp = request !== undefined && request === pendingRequest.current && job.kind === "update";
    pendingRequest.current = undefined;
    if (followUp) setJobId(job.id);
  }, []);

  const isFollowUp = useCallback((job: OperationJobSnapshot | undefined) => Boolean(job && jobId === job.id), [jobId]);

  return { start, noteStarted, isFollowUp };
}
