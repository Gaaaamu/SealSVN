import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import type { ConflictInventory, WorkingCopyInfo } from "../../server/src/types.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("owner-aware batch Resolve preview", () => {
  it("allows a verified exact target during a partial scan but rejects an omitted target", async () => {
    const workingCopyRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-resolve-partial-"));
    temporaryRoots.push(workingCopyRoot);
    const vendorRoot = path.join(workingCopyRoot, "vendor");
    const targetPath = path.join(vendorRoot, "known.txt");
    const omittedPath = path.join(workingCopyRoot, "other-external", "missing.txt");
    // Each external is its own working copy, with its own administrative area.
    await Promise.all([
      mkdir(path.join(vendorRoot, ".svn"), { recursive: true }),
      mkdir(path.join(path.dirname(omittedPath), ".svn"), { recursive: true }),
    ]);
    await writeFile(targetPath, "known conflict", "utf8");
    await writeFile(omittedPath, "unverified conflict", "utf8");

    const primaryInfo: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "file:///primary",
      repositoryUrl: "file:///primary/trunk",
      repositoryUuid: "primary-uuid",
      revision: 4,
    };
    const ownerInfo: WorkingCopyInfo = {
      scopePath: vendorRoot,
      workingCopyRoot: vendorRoot,
      repositoryRoot: "file:///external",
      repositoryUrl: "file:///external/trunk",
      repositoryUuid: "external-uuid",
      revision: 9,
    };
    const inventory: ConflictInventory = {
      generatedAt: "2026-07-23T00:00:00.000Z",
      state: "partial",
      conflicts: [{
        path: "vendor/known.txt",
        itemStatus: "conflicted",
        propertyStatus: "none",
        treeConflicted: false,
        owner: {
          kind: "external",
          path: "vendor",
          scopePath: vendorRoot,
          workingCopyRoot: vendorRoot,
        },
      }],
      issues: [{
        ownerKind: "external",
        ownerPath: "other-external",
        stage: "status",
        message: "unavailable",
      }],
    };
    const service = new SvnService(new SvnRunner(process.execPath));
    vi.spyOn(service, "info").mockResolvedValue(primaryInfo);
    // Paths inside externals are never read narrowly: the owner-aware scan answers.
    vi.spyOn(service as any, "scanConflictInventory").mockResolvedValue({
      primaryInfo,
      inventory,
      targets: [{
        target: inventory.conflicts[0],
        absolutePath: targetPath,
        ownerInfo,
      }],
    });
    vi.spyOn(service as any, "conflictTargetStateToken").mockResolvedValue("state-token");

    const preview = await service.previewOperation(
      "partial-known-session",
      path.dirname(workingCopyRoot),
      workingCopyRoot,
      { kind: "resolve", paths: ["vendor/known.txt"], accept: "working" },
    );
    expect(preview).toMatchObject({
      kind: "resolve",
      paths: ["vendor/known.txt"],
      details: expect.arrayContaining([
        expect.objectContaining({ id: "external-owner", label: "External owner", value: "vendor" }),
      ]),
      warnings: expect.arrayContaining([
        expect.stringContaining("only the exact verified paths"),
      ]),
    });

    await expect(service.previewOperation(
      "partial-missing-session",
      path.dirname(workingCopyRoot),
      workingCopyRoot,
      { kind: "resolve", paths: ["other-external/missing.txt"], accept: "working" },
    )).rejects.toThrow(/inventory is incomplete/u);
  });
});
