import { describe, expect, it } from "vitest";
import type { OperationEffectKind, PlannedEffect } from "../../shared/operation-plan.js";
import { planRevertRecovery } from "../../server/src/revert-recovery.js";
import type { StatusItem } from "../../server/src/types.js";

function item(path: string, overrides: Partial<StatusItem> = {}): StatusItem {
  return {
    path,
    absolutePath: `/wc/${path}`,
    name: path.split("/").pop() ?? path,
    itemStatus: "modified",
    propertyStatus: "none",
    isVersioned: true,
    isDirectory: false,
    treeConflicted: false,
    ...overrides,
  };
}

function effect(
  target: string,
  kind: OperationEffectKind,
  revert: NonNullable<PlannedEffect["revert"]>,
): PlannedEffect {
  return { target, kind, scope: "working-copy", appliesTo: "node", revert };
}

describe("revert recovery planning", () => {
  it("asks for the local property values only when the working copy reports a property difference", () => {
    const items = [
      item("content-only.txt"),
      item("with-props.txt", { propertyStatus: "modified" }),
      item("prop-conflict.txt", { itemStatus: "conflicted", propertyStatus: "conflicted" }),
    ];
    const effects = [
      effect("content-only.txt", "content-write", { aspects: ["content"], localFile: "restored-from-base" }),
      effect("with-props.txt", "content-write", {
        aspects: ["content", "properties"],
        localFile: "restored-from-base",
      }),
      effect("prop-conflict.txt", "content-write", {
        aspects: ["properties", "conflict-state"],
        localFile: "restored-from-base",
      }),
    ];

    const { captureTargets, assessment } = planRevertRecovery({
      items,
      effects,
      paths: items.map((entry) => entry.path),
    });

    expect(assessment.capturedTargets).toEqual(["content-only.txt", "prop-conflict.txt", "with-props.txt"]);
    expect(captureTargets).toEqual([
      { path: "content-only.txt", kind: "file", captureMode: "content-only", readProperties: false },
      { path: "prop-conflict.txt", kind: "file", captureMode: "content-and-properties", readProperties: true },
      { path: "with-props.txt", kind: "file", captureMode: "content-and-properties", readProperties: true },
    ]);
  });

  it("ignores targets outside the requested set so an unrelated local change is never copied", () => {
    const items = [item("selected.txt"), item("untouched.txt")];
    const effects = [
      effect("selected.txt", "content-write", { aspects: ["content"], localFile: "restored-from-base" }),
      effect("untouched.txt", "content-write", { aspects: ["content"], localFile: "restored-from-base" }),
    ];

    const { assessment } = planRevertRecovery({ items, effects, paths: ["selected.txt"] });

    expect(assessment.capturedTargets).toEqual(["selected.txt"]);
  });

  it("keeps the preview's promise and the executor's plan identical", () => {
    const items = [item("edited.txt"), item("deleted.txt", { itemStatus: "deleted" })];
    const effects = [
      effect("edited.txt", "content-write", { aspects: ["content"], localFile: "restored-from-base" }),
      effect("deleted.txt", "structure", { aspects: ["schedule-delete"], localFile: "restored-from-base" }),
    ];

    const preview = planRevertRecovery({ items, effects, paths: items.map((entry) => entry.path) });
    const executor = planRevertRecovery({ items, effects, paths: items.map((entry) => entry.path) });

    expect(executor).toEqual(preview);
    expect(preview.assessment.capability).toBe("content");
    expect(preview.captureTargets.map((target) => target.path)).toEqual(["edited.txt"]);
  });
});
