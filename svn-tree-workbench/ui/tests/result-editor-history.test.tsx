import { describe, expect, it } from "vitest";
import { applyResultConflictChoice, joinConflictSides, scanResultConflictMarkers } from "../src/lib/conflict-navigation";
import {
  canRedoResultEditorChange,
  canUndoResultEditorChange,
  createResultEditorHistory,
  recordResultEditorChange,
  redoResultEditorChange,
  resultEditorUndoLabel,
  undoResultEditorChange,
  type ResultEditorHistoryState,
} from "../src/lib/result-editor-history";

const MARKER = [
  "head",
  "<<<<<<< mine",
  "local",
  "=======",
  "incoming",
  ">>>>>>> incoming",
  "tail",
  "",
].join("\n");

describe("result editor history", () => {
  const typeAt = (history: ResultEditorHistoryState, text: string, timestamp: number) => recordResultEditorChange(
    history,
    { text, selectionStart: text.length, selectionEnd: text.length, kind: "typing", timestamp },
  );

  it("undoes one accepted conflict block in a single step", () => {
    // accepting a block is one editing transaction, so one undo has
    // to bring the markers back rather than a character at a time.
    const hunk = scanResultConflictMarkers(MARKER).hunks[0]!;
    const accepted = applyResultConflictChoice(MARKER, hunk, "mine");
    expect(accepted).not.toContain("<<<<<<<");

    const history = createResultEditorHistory({ text: MARKER, selectionStart: 0, selectionEnd: 0 });
    expect(canUndoResultEditorChange(history)).toBe(false);

    const recorded = recordResultEditorChange(history, {
      text: accepted,
      selectionStart: 0,
      selectionEnd: 0,
      kind: "block-accept",
      choice: "mine",
    });
    expect(resultEditorUndoLabel(recorded)).toBe("block-accept");

    const undone = undoResultEditorChange(recorded)!;
    expect(undone.snapshot.text).toBe(MARKER);
    expect(undone.snapshot.text).toContain("<<<<<<< mine");
    expect(canRedoResultEditorChange(undone.state)).toBe(true);
  });

  it("coalesces a burst of typing into one step but keeps a block accept separate", () => {
    let history = createResultEditorHistory({ text: "", selectionStart: 0, selectionEnd: 0 });
    let timestamp = 1_000;
    for (const text of ["a", "ab", "abc"]) {
      history = typeAt(history, text, timestamp);
      timestamp += 200;
    }
    expect(history.past).toHaveLength(1);

    history = recordResultEditorChange(history, { text: "abcX", selectionStart: 4, selectionEnd: 4, kind: "block-accept", choice: "mine" });
    expect(history.past).toHaveLength(2);
    expect(resultEditorUndoLabel(history)).toBe("block-accept");

    // The typing burst is still one step underneath the acceptance.
    const first = undoResultEditorChange(history)!;
    expect(first.snapshot.text).toBe("abc");
    const second = undoResultEditorChange(first.state)!;
    expect(second.snapshot.text).toBe("");
    expect(canUndoResultEditorChange(second.state)).toBe(false);
  });

  it("undoes a change back to the content the history was created with", () => {
    const loaded = "head\nlocal\ntail\n";
    let history = createResultEditorHistory({ text: loaded, selectionStart: loaded.length, selectionEnd: loaded.length });
    history = typeAt(history, `${loaded}edited\n`, 1_000);

    expect(undoResultEditorChange(history)!.snapshot.text).toBe(loaded);
  });

  it("starts a new step when the caret jumps to another position", () => {
    let history = createResultEditorHistory({ text: "abc", selectionStart: 3, selectionEnd: 3 });
    history = typeAt(history, "abcX", 1_000);
    history = recordResultEditorChange(history, { text: "XabcX", selectionStart: 1, selectionEnd: 1, kind: "typing", timestamp: 1_100 });

    expect(history.past).toHaveLength(2);
    expect(undoResultEditorChange(history)!.snapshot.text).toBe("abcX");
  });

  it("starts a new step after a pause longer than the coalescing window", () => {
    let history = createResultEditorHistory({ text: "", selectionStart: 0, selectionEnd: 0 });
    history = typeAt(history, "a", 1_000);
    history = typeAt(history, "ab", 2_500);

    expect(history.past).toHaveLength(2);
    expect(undoResultEditorChange(history)!.snapshot.text).toBe("a");
  });

  it("does not fold a paste or a replaced selection into the typing burst", () => {
    let history = createResultEditorHistory({ text: "abcd", selectionStart: 4, selectionEnd: 4 });
    history = typeAt(history, "abcdX", 1_000);

    // A paste inserts more than one character at the caret.
    history = recordResultEditorChange(history, { text: "abcdXYZ", selectionStart: 7, selectionEnd: 7, kind: "typing", timestamp: 1_050 });
    expect(history.past).toHaveLength(2);

    // Typing over a selection the caret did not end at.
    history = recordResultEditorChange(history, { text: "abcdQ", selectionStart: 5, selectionEnd: 5, kind: "typing", timestamp: 1_100 });
    expect(history.past).toHaveLength(3);
    expect(undoResultEditorChange(history)!.snapshot.text).toBe("abcdXYZ");
  });

  it("never folds a whole-file change into a typing burst", () => {
    let history = createResultEditorHistory({ text: "abcd", selectionStart: 4, selectionEnd: 4 });
    history = typeAt(history, "abcdX", 1_000);
    history = recordResultEditorChange(history, { text: "abcdX\n", selectionStart: 6, selectionEnd: 6, kind: "whole-file", timestamp: 1_050 });

    expect(history.past).toHaveLength(2);
  });

  it("redoes back to the state an undo removed", () => {
    const base = createResultEditorHistory({ text: "before", selectionStart: 0, selectionEnd: 0 });
    const recorded = recordResultEditorChange(base, { text: "after", selectionStart: 5, selectionEnd: 5, kind: "block-accept", choice: "incoming" });

    const undone = undoResultEditorChange(recorded)!;
    expect(undone.snapshot.text).toBe("before");
    const redone = redoResultEditorChange(undone.state)!;
    expect(redone.snapshot.text).toBe("after");
    expect(canRedoResultEditorChange(redone.state)).toBe(false);
  });

  it("drops the redo branch once new editing happens", () => {
    const base = createResultEditorHistory({ text: "one", selectionStart: 0, selectionEnd: 0 });
    const recorded = recordResultEditorChange(base, { text: "two", selectionStart: 3, selectionEnd: 3, kind: "typing" });
    const undone = undoResultEditorChange(recorded)!;
    expect(canRedoResultEditorChange(undone.state)).toBe(true);

    const diverged = recordResultEditorChange(undone.state, { text: "other", selectionStart: 5, selectionEnd: 5, kind: "typing" });
    expect(canRedoResultEditorChange(diverged)).toBe(false);
    expect(diverged.present.text).toBe("other");
  });

  it("bounds the history so a long session cannot grow without limit", () => {
    let history = createResultEditorHistory({ text: "", selectionStart: 0, selectionEnd: 0 });
    for (let index = 0; index < 250; index += 1) {
      history = recordResultEditorChange(
        history,
        { text: `line-${index}`, selectionStart: 0, selectionEnd: 0, kind: "block-accept", choice: "mine" },
        { maxEntries: 50 },
      );
    }
    expect(history.past).toHaveLength(50);
    // The retained entries are the newest ones: `past` holds the state before
    // each change, so the last one is the change before the current value.
    expect(history.past.at(-1)?.text).toBe("line-248");
    expect(history.present.text).toBe("line-249");
  });

  it("reports nothing to undo or redo at the ends", () => {
    const history = createResultEditorHistory({ text: "only", selectionStart: 0, selectionEnd: 0 });
    expect(undoResultEditorChange(history)).toBeUndefined();
    expect(redoResultEditorChange(history)).toBeUndefined();
    expect(resultEditorUndoLabel(history)).toBeUndefined();
  });
});

describe("Accept Both join order", () => {
  it("joins the two sides in the order the user chose", () => {
    expect(joinConflictSides("mine\n", "incoming\n", "mine-first")).toBe("mine\nincoming\n");
    expect(joinConflictSides("mine\n", "incoming\n", "incoming-first")).toBe("incoming\nmine\n");
  });

  it("applies the chosen order when accepting both sides of a block", () => {
    const hunk = scanResultConflictMarkers(MARKER).hunks[0]!;

    expect(applyResultConflictChoice(MARKER, hunk, "both", "mine-first")).toContain("local\nincoming\n");
    expect(applyResultConflictChoice(MARKER, hunk, "both", "incoming-first")).toContain("incoming\nlocal\n");
    // The single-side choices are unaffected by the order setting.
    expect(applyResultConflictChoice(MARKER, hunk, "mine", "incoming-first")).toContain("head\nlocal\ntail");
  });
});
