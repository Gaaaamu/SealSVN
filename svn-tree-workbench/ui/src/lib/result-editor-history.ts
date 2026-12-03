import type { ResultConflictChoice } from "./conflict-navigation.js";

/** One editor state, enough to restore the text and where the caret was. */
export interface ResultEditorSnapshot {
  text: string;
  selectionStart: number;
  selectionEnd: number;
}

export type ResultEditorChangeKind = "typing" | "block-accept" | "whole-file";

export interface ResultEditorChange extends ResultEditorSnapshot {
  kind: ResultEditorChangeKind;
  /** Present for a block acceptance, for labelling the undo entry. */
  choice?: ResultConflictChoice;
  /** When the change was made, for the typing coalescing window. */
  timestamp?: number;
}

export interface ResultEditorHistoryState {
  past: readonly ResultEditorChange[];
  present: ResultEditorSnapshot;
  future: readonly ResultEditorChange[];
}

export interface ResultEditorHistoryLimits {
  /** Bounded so a long editing session cannot grow without limit. */
  maxEntries: number;
}

export const DEFAULT_RESULT_HISTORY_LIMITS: ResultEditorHistoryLimits = { maxEntries: 200 };

export function createResultEditorHistory(initial: ResultEditorSnapshot): ResultEditorHistoryState {
  return { past: [], present: initial, future: [] };
}

const TYPING_COALESCE_WINDOW_MS = 1000;

/**
 * A typing burst stays one undo step only while it is still one character
 * typed at the caret: a caret that jumped, a replaced selection or a pasted
 * block starts its own step, and so does a pause longer than the window.
 */
function typingCoalesces(
  previous: ResultEditorChange | undefined,
  present: ResultEditorSnapshot,
  change: ResultEditorChange,
): boolean {
  if (change.kind !== "typing" || previous?.kind !== "typing") return false;
  const typed = change.text.length - present.text.length;
  if (Math.abs(typed) !== 1 || change.selectionStart !== present.selectionEnd + typed) return false;
  if (previous.timestamp === undefined || change.timestamp === undefined) return false;
  return change.timestamp - previous.timestamp <= TYPING_COALESCE_WINDOW_MS;
}

/**
 * Records a change. `past` holds the states the editor was in *before* each
 * change, so an undo means moving back to that earlier state. Typing coalesces
 * into the previous entry so one undo removes a burst of keystrokes instead of
 * a single character, while a block acceptance or a whole-file change always
 * starts its own step, which is what makes "undo once" mean "undo that
 * acceptance".
 */
export function recordResultEditorChange(
  history: ResultEditorHistoryState,
  change: ResultEditorChange,
  limits: ResultEditorHistoryLimits = DEFAULT_RESULT_HISTORY_LIMITS,
): ResultEditorHistoryState {
  const snapshot: ResultEditorSnapshot = {
    text: change.text,
    selectionStart: change.selectionStart,
    selectionEnd: change.selectionEnd,
  };
  const past = typingCoalesces(history.past.at(-1), history.present, change)
    ? history.past
    : [...history.past, { kind: change.kind, ...history.present, timestamp: change.timestamp } as ResultEditorChange];
  const bounded = past.length > limits.maxEntries ? past.slice(past.length - limits.maxEntries) : past;
  return { past: bounded, present: snapshot, future: [] };
}

export interface ResultEditorHistoryStep {
  state: ResultEditorHistoryState;
  snapshot: ResultEditorSnapshot;
}

export function undoResultEditorChange(
  history: ResultEditorHistoryState,
): ResultEditorHistoryStep | undefined {
  const target = history.past.at(-1);
  if (!target) return undefined;
  const snapshot: ResultEditorSnapshot = {
    text: target.text,
    selectionStart: target.selectionStart,
    selectionEnd: target.selectionEnd,
  };
  return {
    state: {
      past: history.past.slice(0, -1),
      present: snapshot,
      future: [{ ...history.present, kind: target.kind, ...(target.choice ? { choice: target.choice } : {}) }, ...history.future] as ResultEditorChange[],
    },
    snapshot,
  };
}

export function redoResultEditorChange(
  history: ResultEditorHistoryState,
): ResultEditorHistoryStep | undefined {
  const target = history.future[0];
  if (!target) return undefined;
  const snapshot: ResultEditorSnapshot = {
    text: target.text,
    selectionStart: target.selectionStart,
    selectionEnd: target.selectionEnd,
  };
  return {
    state: {
      past: [...history.past, { ...history.present, kind: target.kind, ...(target.choice ? { choice: target.choice } : {}) } as ResultEditorChange],
      present: snapshot,
      future: history.future.slice(1),
    },
    snapshot,
  };
}

export function canUndoResultEditorChange(history: ResultEditorHistoryState): boolean {
  return history.past.length > 0;
}

export function canRedoResultEditorChange(history: ResultEditorHistoryState): boolean {
  return history.future.length > 0;
}

/** The label of the step an undo would remove, for the action tooltip. */
export function resultEditorUndoLabel(history: ResultEditorHistoryState): ResultEditorChangeKind | undefined {
  return history.past.at(-1)?.kind;
}


