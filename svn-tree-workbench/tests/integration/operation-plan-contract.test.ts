import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";
import {
  deriveConfirmationTier,
  type OperationPlan,
} from "../../shared/operation-plan.js";
import type { OperationRequest } from "../../server/src/types.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function createFixture(seedFiles: Record<string, string> = {}) {
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-plan-contract-", seedFiles });
  fixtures.push(fixture);
  return {
    scope: fixture.workingCopy,
    base: fixture.root,
    service: new SvnService(new SvnRunner(svn)),
  };
}

// The shared plan contract: exactly these keys cross the wire, so a plan can
// never smuggle execution credentials, command arguments, or state
// fingerprints (targetsFile/argv/snapshotHash stay in server-side previews).
const CONTRACT_KEYS = [
  "blockers",
  "confirmationTier",
  "effectCoverage",
  "effects",
  "intentRevision",
  "kind",
  "planId",
  "recovery",
  "requestedTargets",
  "requiredTargets",
  "risks",
];

function assertPlanContract(
  plan: OperationPlan | undefined,
  previewId: string,
  kind: string,
  options: { optionalKeys?: readonly string[] } = {},
): void {
  expect(plan, "preview must carry a plan").toBeDefined();
  const value = plan! as OperationPlan & Record<string, unknown>;
  const optionalKeys = new Set(options.optionalKeys ?? []);
  const keys = Object.keys(value).sort();
  // Recovery added `recoveryAssessment`, which only revert-shaped plans carry;
  // it is asserted separately so an absent optional key still fails the shape.
  expect(keys.filter((key) => !optionalKeys.has(key))).toEqual(CONTRACT_KEYS);
  for (const key of optionalKeys) {
    expect(keys, `${key} must be present on this path`).toContain(key);
  }
  expect(value.planId).toBe(previewId);
  expect(value.kind).toBe(kind);
  expect(typeof value.intentRevision).toBe("number");
  expect(value.intentRevision).toBeGreaterThan(0);
  expect(Array.isArray(value.requestedTargets)).toBe(true);
  expect(Array.isArray(value.requiredTargets)).toBe(true);
  expect(Array.isArray(value.effects)).toBe(true);
  expect(Array.isArray(value.risks)).toBe(true);
  expect(Array.isArray(value.blockers)).toBe(true);
  // The tier is derived from risks, never independently authored.
  expect(value.confirmationTier).toBe(deriveConfirmationTier(value.risks));
}

describe.skipIf(!toolsAvailable)("Operation plan wire contract on production preview paths", () => {
  it("commit preview responses carry a contract-shaped plan", async () => {
    const { scope, service } = await createFixture({ "modified.txt": "pristine\n" });
    await writeFile(path.join(scope, "modified.txt"), "pristine\nlocal edit\n", "utf8");

    const preview = await service.previewCommit("contract-session", scope, ["modified.txt"], "contract commit");

    assertPlanContract(preview.plan, preview.previewId, "commit");
    expect(preview.plan?.requestedTargets).toEqual([{ path: "modified.txt", kind: "file" }]);
  }, 60_000);

  it("revert preview responses carry a contract-shaped plan", async () => {
    const { scope, base, service } = await createFixture({ "modified.txt": "pristine\n" });
    await writeFile(path.join(scope, "modified.txt"), "pristine\nlocal edit\n", "utf8");

    const preview = await service.previewOperation("contract-session", base, scope, {
      kind: "revert",
      paths: ["modified.txt"],
    });

    assertPlanContract(preview.plan, preview.previewId, "revert", { optionalKeys: ["recoveryAssessment"] });
    expect(preview.plan?.risks).toContain("discards-uncommitted-content");
    // The revert path is the one that measures its own recovery capability, so
    // the assessment must be there and must agree with the plan's tier.
    expect(preview.plan?.recoveryAssessment?.capturedTargets).toEqual(["modified.txt"]);
    expect(preview.plan?.recovery).toBe("content");
  }, 60_000);

  it("every production operation preview carries the plan its confirmation reads", async () => {
    // the generic confirmation used to decide "is this destructive?"
    // from the operation name when a preview had no plan. These are the real
    // preview routes on a production fixture, so the transitional fallback now
    // has nothing left to guess about.
    const { scope, base, service } = await createFixture({ "versioned.txt": "pristine\n" });
    await writeFile(path.join(scope, "unversioned.txt"), "new\n", "utf8");

    const cases: Array<{
      request: OperationRequest;
      kind: string;
      tier: string;
      /** The targets the plan must report, or undefined to skip that assertion. */
      targets: string[] | undefined;
    }> = [
      { request: { kind: "delete", paths: ["versioned.txt"] }, kind: "delete", tier: "consequence", targets: ["versioned.txt"] },
      { request: { kind: "cleanup" }, kind: "cleanup", tier: "in-task", targets: ["."] },
      { request: { kind: "lock", paths: ["versioned.txt"], message: "review" }, kind: "lock", tier: "consequence", targets: ["versioned.txt"] },
      { request: { kind: "ignore", paths: ["unversioned.txt"], mode: "exact" }, kind: "ignore", tier: "in-task", targets: ["unversioned.txt"] },
      // Relocate is rejected before a preview exists unless both roots are real
      // repository roots, so its plan is asserted by the unit table instead.
    ];

    for (const entry of cases) {
      const preview = await service.previewOperation("contract-session", base, scope, entry.request);
      expect(preview.kind, entry.kind).toBe(entry.kind);
      const plan = preview.plan;
      expect(plan, `${entry.kind} must carry a plan`).toBeDefined();
      expect(plan!.kind, entry.kind).toBe(entry.kind);
      expect(plan!.confirmationTier, entry.kind).toBe(entry.tier);
      expect(plan!.confirmationTier).toBe(deriveConfirmationTier(plan!.risks));
      expect(plan!.requestedTargets.map((target) => target.path), entry.kind).toEqual(entry.targets);
      // The contract-shaped key set is the same one every other plan obeys.
      expect(Object.keys(plan!).sort()).toEqual(CONTRACT_KEYS);
    }
  }, 60_000);
});
