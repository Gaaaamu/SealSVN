import type { ConflictResolutionChoice } from "../types.js";

export type ConflictRoute = "text-merge" | "whole-file" | "tree";

export type ConflictSideFact =
  | { kind: "text"; lines: number; encoding?: string }
  | { kind: "binary"; byteLength: number }
  | { kind: "missing" }
  | { kind: "too-large"; byteLength: number };

export interface ConflictResolutionOption {
  choice: ConflictResolutionChoice;
  /** What the choice does, in the user's terms. */
  tone: "safe" | "destructive";
  /** i18n keys the surface renders; the module never returns copy. */
  labelKey: string;
  consequenceKey: string;
}

export interface ConflictRouting {
  route: ConflictRoute;
  /** i18n key explaining why this conflict is handled this way. */
  reasonKey: string;
  /** True when the four-pane merge editor is offered for this conflict. */
  mergeEditor: boolean;
  /** Whole-file choices offered when the merge editor is not usable. */
  options: readonly ConflictResolutionOption[];
  /** True when the outcome depends on running another tool by hand. */
  needsExternalTool: boolean;
}

const WORKING_OPTION: ConflictResolutionOption = {
  choice: "working",
  tone: "safe",
  labelKey: "conflict.route.option.working",
  consequenceKey: "conflict.route.option.workingHint",
};
const MINE_OPTION: ConflictResolutionOption = {
  choice: "mine-full",
  tone: "destructive",
  labelKey: "conflict.route.option.mineFull",
  consequenceKey: "conflict.route.option.mineFullHint",
};
const THEIRS_OPTION: ConflictResolutionOption = {
  choice: "theirs-full",
  tone: "destructive",
  labelKey: "conflict.route.option.theirsFull",
  consequenceKey: "conflict.route.option.theirsFullHint",
};
const MERGE_DIRECTORIES_OPTION: ConflictResolutionOption = {
  choice: "merge-directories",
  tone: "safe",
  labelKey: "conflict.route.option.mergeDirectories",
  consequenceKey: "conflict.route.option.mergeDirectoriesHint",
};

/**
 * Classifies a conflict into the surface that can actually handle it, so a
 * binary, property, or tree conflict is never dropped into an empty four-pane
 * editor that cannot save it. The module returns i18n keys rather
 * than copy, and never invents an option the server cannot execute.
 */
export function routeConflict(document: {
  classification: string;
  aspects: readonly string[];
  unavailableReason?: string;
  editable: boolean;
  /** The state of the working artifact, which is what makes a text conflict uneditable. */
  workingState?: string;
  treeConflicts: readonly { operation?: string; action?: string; reason?: string; kind?: string }[];
}): ConflictRouting {
  const aspectSet = new Set(document.aspects);
  const classification = document.classification;

  if (classification === "tree" || (aspectSet.has("tree") && !aspectSet.has("text") && !aspectSet.has("property"))) {
    if (isObstructedUpdateAdd(document)) {
      // Update stopped because an unversioned local item sat where the
      // incoming one goes. Keeping the "current tree state" would leave the
      // incoming item scheduled for deletion, so the only offer is to take it
      // in and keep the local files.
      return {
        route: "tree",
        reasonKey: "conflict.route.obstructedReason",
        mergeEditor: false,
        options: [MERGE_DIRECTORIES_OPTION],
        needsExternalTool: false,
      };
    }
    return {
      route: "tree",
      reasonKey: "conflict.route.treeReason",
      mergeEditor: false,
      // A tree conflict is a local-action/incoming-action pair; the resolution
      // has to be described before it is chosen, not applied blindly.
      options: [
        { ...WORKING_OPTION, labelKey: "conflict.route.option.workingTree", consequenceKey: "conflict.route.option.workingTreeHint" },
      ],
      needsExternalTool: false,
    };
  }

  // Text plus property: the editor merges the content, and marking it
  // resolved asks the user to acknowledge the property aspect as well.
  const mergeableCombined = classification === "combined" && aspectSet.has("text") && !aspectSet.has("tree");
  if ((classification === "text" || mergeableCombined) && document.editable) {
    return {
      route: "text-merge",
      reasonKey: "conflict.route.textReason",
      mergeEditor: true,
      options: [],
      needsExternalTool: false,
    };
  }

  // Anything the editor cannot write as text. The server classifies a conflict
  // as text/property/tree/combined only, so a binary or oversized side is an
  // artifact state rather than a classification: it shows up as a text conflict
  // whose result is not editable.
  const binarySide = document.workingState === "binary" || document.workingState === "too-large";
  return {
    route: "whole-file",
    reasonKey: classification === "property" || aspectSet.has("property")
      ? "conflict.route.propertyReason"
      : document.unavailableReason === undefined
        ? "conflict.route.binaryReason"
        : "conflict.route.unavailableReason",
    mergeEditor: false,
    options: document.aspects.length !== 1 || aspectSet.has("tree")
      ? [WORKING_OPTION]
      : classification === "property"
      ? [
        { ...WORKING_OPTION, labelKey: "conflict.route.option.workingProperty", consequenceKey: "conflict.route.option.workingPropertyHint" },
        { ...MINE_OPTION, labelKey: "conflict.route.option.mineProperty", consequenceKey: "conflict.route.option.minePropertyHint" },
        { ...THEIRS_OPTION, labelKey: "conflict.route.option.theirsProperty", consequenceKey: "conflict.route.option.theirsPropertyHint" },
      ]
      : [WORKING_OPTION, MINE_OPTION, THEIRS_OPTION],
    // A binary side is the one case where the honest answer is "use your own
    // tool": SealSVN cannot merge it and does not pretend to.
    needsExternalTool: binarySide,
  };
}

/**
 * An Update that found an unversioned file or folder where it was adding one:
 * the one tree conflict that "take incoming, keep local files" resolves.
 */
export function isObstructedUpdateAdd(document: {
  aspects: readonly string[];
  treeConflicts: readonly { operation?: string; action?: string; reason?: string }[];
}): boolean {
  return document.aspects.length === 1
    && document.aspects[0] === "tree"
    && document.treeConflicts.length === 1
    && document.treeConflicts[0]?.operation === "update"
    && document.treeConflicts[0]?.action === "add"
    && document.treeConflicts[0]?.reason === "unversioned";
}

/** Summarises what is known about one side, without reading its bytes. */
export function conflictSideFact(artifact: {
  state: string;
  text?: string;
  byteLength: number;
  encoding?: string;
} | undefined): ConflictSideFact {
  if (!artifact || artifact.state === "missing") return { kind: "missing" };
  if (artifact.state === "binary") return { kind: "binary", byteLength: artifact.byteLength };
  if (artifact.state === "too-large") return { kind: "too-large", byteLength: artifact.byteLength };
  const text = artifact.text ?? "";
  const lines = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/u).length - (text.endsWith("\n") || text.endsWith("\r") ? 1 : 0);
  return { kind: "text", lines, ...(artifact.encoding ? { encoding: artifact.encoding } : {}) };
}
