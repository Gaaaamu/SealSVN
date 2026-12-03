import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import {
  CONFLICT_RESOLUTION_CHOICES,
  isConflictResolutionChoice,
  SvnService,
} from "../../server/src/svn-service.js";
import type {
  ConflictInventory,
  ConflictResolutionChoice,
  ConflictTarget,
  WorkingCopyInfo,
} from "../../server/src/types.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(target: Pick<ConflictTarget, "itemStatus" | "propertyStatus" | "treeConflicted">) {
  const workingCopyRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-resolve-choice-"));
  temporaryRoots.push(workingCopyRoot);
  const absolutePath = path.join(workingCopyRoot, "file.txt");
  await writeFile(absolutePath, "conflicted working content", "utf8");
  const info: WorkingCopyInfo = {
    scopePath: workingCopyRoot,
    workingCopyRoot,
    repositoryRoot: "file:///repository",
    repositoryUrl: "file:///repository/trunk",
    repositoryUuid: "resolve-choice-uuid",
    revision: 7,
  };
  const conflict: ConflictTarget = {
    path: "file.txt",
    ...target,
    owner: {
      kind: "working-copy",
      path: ".",
      scopePath: workingCopyRoot,
      workingCopyRoot,
    },
  };
  const inventory: ConflictInventory = {
    generatedAt: "2026-07-23T00:00:00.000Z",
    state: "complete",
    conflicts: [conflict],
    issues: [],
  };
  const internalTarget = { target: conflict, absolutePath, ownerInfo: info };
  const service = new SvnService(new SvnRunner(process.execPath));
  vi.spyOn(service, "info").mockResolvedValue(info);
  const scanConflictInventory = vi.spyOn(service as any, "scanConflictInventory").mockResolvedValue({
    primaryInfo: info,
    inventory,
    targets: [internalTarget],
  });
  vi.spyOn(service as any, "conflictTargetStateToken").mockResolvedValue("stable-conflict-state");
  return { service, info, inventory, internalTarget, scanConflictInventory };
}

describe("SVN conflict resolution choices", () => {
  it("uses one exhaustive server guard for each legal choice and rejects arbitrary values", () => {
    expect(CONFLICT_RESOLUTION_CHOICES).toEqual([
      "working",
      "merge-directories",
      "mine-conflict",
      "theirs-conflict",
      "mine-full",
      "theirs-full",
    ]);
    for (const choice of CONFLICT_RESOLUTION_CHOICES) expect(isConflictResolutionChoice(choice)).toBe(true);
    for (const invalid of ["", "MINE-CONFLICT", "theirs", "future-choice"]) {
      expect(isConflictResolutionChoice(invalid)).toBe(false);
    }
  });

  it.each([
    ["mine-conflict", "your local changes only for conflicting sections"],
    ["theirs-conflict", "incoming changes only for conflicting sections"],
    ["mine-full", "your full local version"],
    ["theirs-full", "the full incoming version"],
  ] satisfies Array<[ConflictResolutionChoice, string]>)(
    "previews and executes %s as the matching native SVN accept choice",
    async (accept, descriptionFragment) => {
      const { service, info } = await fixture({
        itemStatus: "conflicted",
        propertyStatus: "none",
        treeConflicted: false,
      });
      const runPathOperation = vi.spyOn(service as any, "runPathOperation").mockResolvedValue("Resolved file.txt");
      vi.spyOn(service as any, "ownerStillReportsConflict").mockResolvedValue(false);

      const preview = await service.previewOperation(
        `preview-${accept}`,
        path.dirname(info.workingCopyRoot),
        info.scopePath,
        { kind: "resolve", paths: ["file.txt"], accept },
      );
      expect(preview).toMatchObject({
        kind: "resolve",
        paths: ["file.txt"],
        description: expect.stringContaining(descriptionFragment),
        details: expect.arrayContaining([expect.objectContaining({ id: "accept", label: "Accept", value: accept })]),
      });

      await expect(service.executeOperation(`preview-${accept}`, preview.previewId)).resolves.toEqual({
        kind: "resolve",
        paths: ["file.txt"],
        output: "Resolved file.txt",
      });
      expect(runPathOperation).toHaveBeenCalledWith(
        "resolve",
        ["--accept", accept, "--depth", "empty"],
        info.workingCopyRoot,
        [path.join(info.workingCopyRoot, "file.txt")],
        180_000,
        expect.any(Object),
      );
    },
  );

  it("fails closed during execution when a simple text conflict becomes combined after preview", async () => {
    const { service, info, inventory, internalTarget, scanConflictInventory } = await fixture({
      itemStatus: "conflicted",
      propertyStatus: "none",
      treeConflicted: false,
    });
    const combinedConflict: ConflictTarget = {
      ...internalTarget.target,
      propertyStatus: "conflicted",
    };
    scanConflictInventory
      .mockResolvedValueOnce({
        primaryInfo: info,
        inventory,
        targets: [internalTarget],
      })
      .mockResolvedValueOnce({
        primaryInfo: info,
        inventory: { ...inventory, conflicts: [combinedConflict] },
        targets: [{ ...internalTarget, target: combinedConflict }],
      });
    const runPathOperation = vi.spyOn(service as any, "runPathOperation").mockResolvedValue("unexpected write");

    const preview = await service.previewOperation(
      "classification-change",
      path.dirname(info.workingCopyRoot),
      info.scopePath,
      { kind: "resolve", paths: ["file.txt"], accept: "theirs-conflict" },
    );
    await expect(service.executeOperation("classification-change", preview.previewId))
      .rejects.toThrow(/tree, combined, or ambiguous conflicts.*current working state/iu);
    expect(runPathOperation).not.toHaveBeenCalled();
  });

  it.each([
    ["mine-conflict", "tree", { itemStatus: "normal", propertyStatus: "none", treeConflicted: true }],
    ["theirs-conflict", "combined", { itemStatus: "conflicted", propertyStatus: "conflicted", treeConflicted: false }],
    ["mine-full", "combined", { itemStatus: "conflicted", propertyStatus: "none", treeConflicted: true }],
    ["theirs-full", "tree", { itemStatus: "normal", propertyStatus: "none", treeConflicted: true }],
  ] satisfies Array<[
    Exclude<ConflictResolutionChoice, "working" | "merge-directories">,
    string,
    Pick<ConflictTarget, "itemStatus" | "propertyStatus" | "treeConflicted">,
  ]>)("rejects %s for a %s conflict before creating a write preview", async (accept, _classification, target) => {
    const { service, info } = await fixture(target);
    await expect(service.previewOperation(
      `reject-${accept}`,
      path.dirname(info.workingCopyRoot),
      info.scopePath,
      { kind: "resolve", paths: ["file.txt"], accept },
    )).rejects.toThrow(/tree, combined, or ambiguous conflicts.*current working state/iu);
  });

  it.each([
    ["tree", { itemStatus: "normal", propertyStatus: "none", treeConflicted: true }],
    ["combined", { itemStatus: "conflicted", propertyStatus: "conflicted", treeConflicted: false }],
  ] satisfies Array<[
    string,
    Pick<ConflictTarget, "itemStatus" | "propertyStatus" | "treeConflicted">,
  ]>)("continues to allow the current working state for a %s conflict", async (_classification, target) => {
    const { service, info } = await fixture(target);
    await expect(service.previewOperation(
      `working-${_classification}`,
      path.dirname(info.workingCopyRoot),
      info.scopePath,
      { kind: "resolve", paths: ["file.txt"], accept: "working" },
    )).resolves.toMatchObject({
      kind: "resolve",
      description: expect.stringContaining("current working files"),
    });
  });
});
