import { describe, expect, it } from "vitest";
import {
  assessRevertRecovery,
  recoveryCapabilityOf,
  recoveryRestoreLabelKey,
  type RevertRecoveryTarget,
} from "../../shared/recovery.js";

function target(
  path: string,
  options: {
    kind?: "file" | "directory";
    effectKinds?: readonly ("content-write" | "property-write" | "schedule-add" | "schedule-delete" | "structure" | "remote-revision")[];
    aspects?: readonly ("content" | "properties" | "schedule-add" | "schedule-copy" | "schedule-delete" | "schedule-replace" | "conflict-state" | "tree-conflict")[];
    localFile?: "restored-from-base" | "kept-unversioned" | "removed" | "none";
    obstructedBy?: string;
  } = {},
): RevertRecoveryTarget {
  const effectKinds = options.effectKinds ?? ["content-write"];
  return {
    path,
    kind: options.kind ?? "file",
    effects: effectKinds.map((kind) => ({
      kind,
      revert: {
        aspects: options.aspects ?? ["content"],
        localFile: options.localFile ?? "restored-from-base",
        ...(options.obstructedBy === undefined ? {} : { obstructedBy: options.obstructedBy }),
      },
    })),
  };
}

describe("recovery capability assessment", () => {
  it("promises content recovery for an ordinary modified file", () => {
    const assessment = assessRevertRecovery([target("src/app.ts")]);

    expect(assessment.capability).toBe("content");
    expect(assessment.capturedTargets).toEqual(["src/app.ts"]);
    expect(assessment.notCaptured).toEqual([]);
    expect(assessment.restorable).toBe(true);
  });

  it("captures properties as well when the same target changes them", () => {
    const assessment = assessRevertRecovery([
      target("src/app.ts", {
        effectKinds: ["content-write", "property-write"],
        aspects: ["content", "properties"],
      }),
    ]);

    expect(assessment.capturedTargets).toEqual(["src/app.ts"]);
    expect(assessment.captureModes).toEqual({ "src/app.ts": "content-and-properties" });
  });

  it("keeps a property-only change recoverable through the same single file copy", () => {
    const assessment = assessRevertRecovery([
      target("docs/readme.md", {
        effectKinds: ["property-write"],
        aspects: ["properties"],
        localFile: "none",
      }),
    ]);

    expect(assessment.capability).toBe("content");
    expect(assessment.captureModes).toEqual({ "docs/readme.md": "content-and-properties" });
  });

  it("does not promise recovery for a deleted file, because the local bytes are already gone", () => {
    const assessment = assessRevertRecovery([
      target("gone.txt", { effectKinds: ["structure"], aspects: ["schedule-delete"] }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.capturedTargets).toEqual([]);
    expect(assessment.notCaptured).toEqual([{ path: "gone.txt", reason: "absent-source" }]);
    expect(assessment.restorable).toBe(false);
  });

  it("does not promise recovery for a scheduled replacement", () => {
    const assessment = assessRevertRecovery([
      target("swapped.txt", { effectKinds: ["structure"], aspects: ["schedule-replace"] }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "swapped.txt", reason: "schedule-change" }]);
  });

  it("does not promise recovery for the copy end of a move", () => {
    const assessment = assessRevertRecovery([
      target("moved/new.txt", { effectKinds: ["structure"], aspects: ["schedule-copy"], localFile: "removed" }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "moved/new.txt", reason: "schedule-change" }]);
  });

  it("does not promise recovery for a tree conflict", () => {
    const assessment = assessRevertRecovery([
      target("tree/conflict.txt", {
        effectKinds: ["structure"],
        aspects: ["schedule-delete", "tree-conflict"],
      }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "tree/conflict.txt", reason: "structural-change" }]);
  });

  it("reports a plain addition as unrecoverable content while keeping its local file", () => {
    const assessment = assessRevertRecovery([
      target("new-file.txt", {
        effectKinds: ["schedule-add"],
        aspects: ["schedule-add"],
        localFile: "kept-unversioned",
      }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "new-file.txt", reason: "schedule-change" }]);
  });

  it("reports a directory subtree target as a structural change", () => {
    const assessment = assessRevertRecovery([
      target("feature", { kind: "directory", effectKinds: ["content-write"], aspects: ["properties"], localFile: "none" }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "feature", reason: "structural-change" }]);
  });

  it("explains a deleted directory by the scheduling loss rather than by its kind", () => {
    const assessment = assessRevertRecovery([
      target("feature", { kind: "directory", effectKinds: ["structure"], aspects: ["schedule-delete"] }),
    ]);

    expect(assessment.notCaptured).toEqual([{ path: "feature", reason: "absent-source" }]);
  });

  it("treats an obstructed target as not capturable, so the plan never claims its bytes are held", () => {
    const assessment = assessRevertRecovery([
      target("gone.txt", {
        effectKinds: ["structure"],
        aspects: ["schedule-delete"],
        obstructedBy: "gone.txt",
      }),
    ]);

    expect(assessment.capability).toBe("none");
    expect(assessment.notCaptured).toEqual([{ path: "gone.txt", reason: "absent-source" }]);
  });

  it("records content coverage as partial when only some targets can be captured", () => {
    const assessment = assessRevertRecovery([
      target("edited.txt"),
      target("deleted.txt", { effectKinds: ["structure"], aspects: ["schedule-delete"] }),
    ]);

    expect(assessment.capability).toBe("content");
    expect(assessment.capturedTargets).toEqual(["edited.txt"]);
    expect(assessment.notCaptured).toEqual([{ path: "deleted.txt", reason: "absent-source" }]);
    expect(assessment.restorable).toBe(true);
  });

  it("never claims a capability without at least one capturable target", () => {
    const assessment = assessRevertRecovery([]);

    expect(assessment.capability).toBe("none");
    expect(assessment.restorable).toBe(false);
  });

  it("labels the executed plan by its real capability rather than by the operation name", () => {
    expect(recoveryCapabilityOf(assessRevertRecovery([target("edited.txt")]).capability)).toBe("content");
    expect(recoveryCapabilityOf(assessRevertRecovery([
      target("deleted.txt", { effectKinds: ["structure"], aspects: ["schedule-delete"] }),
    ]).capability)).toBe("none");
  });

  it("gives every capability a restore label key so copy can never overclaim", () => {
    expect(recoveryRestoreLabelKey("none")).toBe("recovery.restore.none");
    expect(recoveryRestoreLabelKey("export-only")).toBe("recovery.restore.exportOnly");
    expect(recoveryRestoreLabelKey("content")).toBe("recovery.restore.content");
    expect(recoveryRestoreLabelKey("verified-reverse")).toBe("recovery.restore.verifiedReverse");
  });
});
