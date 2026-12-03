import type { OperationJobState } from "../types.js";

export const ACTIVE_JOB_STORAGE_KEY = "svn-tree-workbench:active-job";

export interface ActiveJobPresentation {
  id: string;
  visible: boolean;
  acknowledged: boolean;
  /**
   * Remains true until the terminal job's status/conflict postflight has
   * completed and any resulting conflict attention has been acknowledged.
   */
  postflightPending: boolean;
}

interface StoredActiveJobPresentation extends ActiveJobPresentation {
  version: 2;
}

const TERMINAL_JOB_STATES = new Set<OperationJobState>(["succeeded", "failed", "cancelled"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function parseActiveJobPresentation(raw: string | null): ActiveJobPresentation | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (UUID_PATTERN.test(value)) {
    return {
      id: value,
      visible: true,
      acknowledged: false,
      postflightPending: true,
    };
  }
  try {
    const candidate = JSON.parse(value) as Partial<Omit<StoredActiveJobPresentation, "version">> & {
      version?: number;
    };
    if (
      candidate.version !== 1
      && candidate.version !== 2
    ) {
      return undefined;
    }
    if (
      typeof candidate.id !== "string"
      || !UUID_PATTERN.test(candidate.id)
      || typeof candidate.visible !== "boolean"
      || typeof candidate.acknowledged !== "boolean"
    ) {
      return undefined;
    }
    if (candidate.version === 2 && typeof candidate.postflightPending !== "boolean") {
      return undefined;
    }
    return {
      id: candidate.id,
      visible: candidate.visible,
      acknowledged: candidate.acknowledged,
      // Version 1 did not persist postflight completion. Rechecking once is
      // safer than silently dropping a conflict produced before an upgrade.
      postflightPending: candidate.version === 2
        ? candidate.postflightPending!
        : true,
    };
  } catch {
    return undefined;
  }
}

export function serializeActiveJobPresentation(presentation: ActiveJobPresentation): string {
  return JSON.stringify({
    version: 2,
    id: presentation.id,
    visible: presentation.visible,
    acknowledged: presentation.acknowledged,
    postflightPending: presentation.postflightPending,
  } satisfies StoredActiveJobPresentation);
}

export function closeActiveJobPresentation(
  presentation: ActiveJobPresentation,
  state: OperationJobState,
): ActiveJobPresentation {
  return {
    ...presentation,
    visible: false,
    acknowledged: TERMINAL_JOB_STATES.has(state),
  };
}

export function shouldShowOperationStatus(
  presentation: ActiveJobPresentation | undefined,
  jobId: string | undefined,
): boolean {
  return Boolean(
    presentation
    && jobId
    && presentation.id === jobId
    && !presentation.visible
    && (!presentation.acknowledged || presentation.postflightPending),
  );
}

export function canOpenOperationProgress(
  presentation: ActiveJobPresentation | undefined,
  jobId: string | undefined,
): boolean {
  return Boolean(
    presentation
    && jobId
    && presentation.id === jobId
    && (!presentation.acknowledged || presentation.postflightPending),
  );
}

export function shouldBlockAnotherWrite(
  presentation: ActiveJobPresentation | undefined,
  jobId: string,
  state: OperationJobState,
  errorCode?: string,
  verifiedContinuationOf?: string,
): boolean {
  if (errorCode === "SVN_AUTH_REQUIRED") return false;
  return !TERMINAL_JOB_STATES.has(state)
    || Boolean(presentation?.id === jobId && presentation.postflightPending
      && verifiedContinuationOf !== jobId);
}
