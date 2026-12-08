import { describe, expect, it } from "vitest";
import { scanResultConflictMarkers } from "../src/lib/conflict-navigation";
import { conflictSaveAcknowledgements, decideConflictSave } from "../src/lib/conflict-save-policy";

const CLEAN = "head\nresolved\ntail\n";
const WITH_MARKERS = [
  "head",
  "<<<<<<< mine",
  "local",
  "=======",
  "incoming",
  ">>>>>>> incoming",
  "tail",
  "",
].join("\n");
const MALFORMED = ["head", "<<<<<<< mine", "local", ""].join("\n");

describe("decideConflictSave", () => {
  it("writes a routine save straight through without asking", () => {
    // the user already reviewed the content by editing it. The server
    // still validates the exact bytes; the UI does not add a second approval.
    expect(decideConflictSave({
      mode: "save",
      markerScan: scanResultConflictMarkers(CLEAN),
      additionalAspectCount: 0,
    })).toEqual({ needsReview: false, reasons: [] });
  });

  it("saves unfinished work as is: the path stays conflicted until it is marked resolved", () => {
    for (const [text, additionalAspectCount] of [[WITH_MARKERS, 0], [MALFORMED, 0], [CLEAN, 2]] as const) {
      expect(decideConflictSave({
        mode: "save",
        markerScan: scanResultConflictMarkers(text),
        additionalAspectCount,
      })).toEqual({ needsReview: false, reasons: [] });
    }
  });

  it("escalates marking resolved while conflict markers remain", () => {
    const decision = decideConflictSave({
      mode: "save-and-resolve",
      markerScan: scanResultConflictMarkers(WITH_MARKERS),
      additionalAspectCount: 0,
    });

    expect(decision.needsReview).toBe(true);
    expect(decision.reasons).toEqual(["markers-remain"]);
  });

  it("escalates malformed markers rather than treating them as none", () => {
    const decision = decideConflictSave({
      mode: "save-and-resolve",
      markerScan: scanResultConflictMarkers(MALFORMED),
      additionalAspectCount: 0,
    });

    expect(decision.reasons).toEqual(["malformed-markers"]);
  });

  it("escalates marking resolved on a path with aspects this editor cannot repair", () => {
    const decision = decideConflictSave({
      mode: "save-and-resolve",
      markerScan: scanResultConflictMarkers(CLEAN),
      additionalAspectCount: 2,
    });

    expect(decision.needsReview).toBe(true);
    expect(decision.reasons).toEqual(["additional-aspects"]);
  });

  it("reports every reason at once so the user sees the whole picture", () => {
    const decision = decideConflictSave({
      mode: "save-and-resolve",
      markerScan: scanResultConflictMarkers(WITH_MARKERS),
      additionalAspectCount: 1,
    });

    expect(decision.reasons).toEqual(["markers-remain", "additional-aspects"]);
  });

  it("never claims an acknowledgement on an automatic save", () => {
    const clean = decideConflictSave({
      mode: "save",
      markerScan: scanResultConflictMarkers(CLEAN),
      additionalAspectCount: 0,
    });
    // The checkboxes are irrelevant when nothing needs acknowledging.
    expect(conflictSaveAcknowledgements({
      decision: clean,
      acknowledgeAdditionalAspects: false,
      acknowledgeMarkers: false,
    })).toEqual({ acknowledgeAdditionalAspects: false, acknowledgeMarkers: false });

    const escalated = decideConflictSave({
      mode: "save-and-resolve",
      markerScan: scanResultConflictMarkers(WITH_MARKERS),
      additionalAspectCount: 1,
    });
    // Once the user acknowledged, that acknowledgement is forwarded verbatim.
    expect(conflictSaveAcknowledgements({
      decision: escalated,
      acknowledgeAdditionalAspects: true,
      acknowledgeMarkers: true,
    })).toEqual({ acknowledgeAdditionalAspects: true, acknowledgeMarkers: true });
  });
});
