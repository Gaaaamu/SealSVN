export type ConflictPostflightState = "clean" | "conflicts" | "partial" | "scan-failed";

export interface ConflictPostflightInventory {
  state: "complete" | "partial";
  conflicts: readonly unknown[];
}

export type ConflictPostflightScan = ConflictPostflightInventory | "scan-failed";

export type ConflictPostflightOutcome =
  | {
      state: "clean";
      conflictCount: 0;
      shouldReopenActivePrompt: false;
    }
  | {
      state: "conflicts" | "partial";
      conflictCount: number;
      shouldReopenActivePrompt: true;
    }
  | {
      state: "scan-failed";
      shouldReopenActivePrompt: true;
    };

const CONFLICT_PRODUCING_JOB_KINDS = new Set([
  "update",
  "switch",
  "merge",
  "patch-apply",
]);

/**
 * Reduces a post-operation conflict scan to the state App needs for routing.
 * A partial scan remains actionable even when it found no conflicts because
 * an incomplete inventory must never be presented as a clean working copy.
 */
export function classifyConflictPostflight(
  jobKind: string,
  scan: ConflictPostflightScan,
): ConflictPostflightOutcome | undefined {
  if (!CONFLICT_PRODUCING_JOB_KINDS.has(jobKind)) return undefined;

  if (scan === "scan-failed") {
    return {
      state: "scan-failed",
      shouldReopenActivePrompt: true,
    };
  }

  const conflictCount = scan.conflicts.length;
  if (scan.state === "partial") {
    return {
      state: "partial",
      conflictCount,
      shouldReopenActivePrompt: true,
    };
  }

  if (conflictCount > 0) {
    return {
      state: "conflicts",
      conflictCount,
      shouldReopenActivePrompt: true,
    };
  }

  return {
    state: "clean",
    conflictCount: 0,
    shouldReopenActivePrompt: false,
  };
}
