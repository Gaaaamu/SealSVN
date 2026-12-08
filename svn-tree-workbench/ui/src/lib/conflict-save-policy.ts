import type { ResultConflictMarkerScan } from "./conflict-navigation";
import type { ConflictResolutionMode } from "../types.js";

export type ConflictSaveReviewReason =
  | "markers-remain"
  | "additional-aspects"
  | "malformed-markers";

export interface ConflictSaveDecision {
  /** True when the editor must ask before writing. */
  needsReview: boolean;
  reasons: readonly ConflictSaveReviewReason[];
}

/**
 * Decides whether a save needs an explicit user decision.
 *
 * A routine save writes the reviewed result and nothing else, so it runs
 * straight from the editor: the server still re-validates the exact bytes,
 * encoding and conflict state, but the user is not asked to re-approve the
 * content they just typed. A save is only escalated when the result
 * would leave something behind that the user has to own: unresolved markers, or
 * conflict aspects this editor cannot repair.
 */
export function decideConflictSave(args: {
  mode: ConflictResolutionMode;
  markerScan: Pick<ResultConflictMarkerScan, "hunks" | "malformed">;
  additionalAspectCount: number;
}): ConflictSaveDecision {
  // Saving without resolving keeps the path conflicted, so markers and other
  // aspects left in the result are still SVN's to report: progress can be
  // saved as it is. Only marking it resolved needs the user's decision.
  if (args.mode === "save") return { needsReview: false, reasons: [] };
  const reasons: ConflictSaveReviewReason[] = [];
  if (args.markerScan.malformed) reasons.push("malformed-markers");
  else if (args.markerScan.hunks.length > 0) reasons.push("markers-remain");
  if (args.additionalAspectCount > 0) reasons.push("additional-aspects");
  return { needsReview: reasons.length > 0, reasons };
}

/**
 * The acknowledgement the server requires for the reviewed content. Sending
 * true is only acceptable when the editor actually showed the user those
 * aspects; an automatic save must never claim an acknowledgement on its own.
 */
export function conflictSaveAcknowledgements(args: {
  decision: ConflictSaveDecision;
  acknowledgeAdditionalAspects: boolean;
  acknowledgeMarkers: boolean;
}): { acknowledgeAdditionalAspects: boolean; acknowledgeMarkers: boolean } {
  if (args.decision.needsReview) {
    return {
      acknowledgeAdditionalAspects: args.acknowledgeAdditionalAspects,
      acknowledgeMarkers: args.acknowledgeMarkers,
    };
  }
  return { acknowledgeAdditionalAspects: false, acknowledgeMarkers: false };
}
