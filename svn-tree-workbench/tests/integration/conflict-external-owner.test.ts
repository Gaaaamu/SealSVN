import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("owner-aware external conflict editing in an isolated repository", () => {
  let temporaryRoot = "";
  let primaryWorkingCopy = "";
  let primaryPublisher = "";
  let externalWorkingCopy = "";
  let conflictedPrimaryPath = "";
  let conflictedExternalPath = "";
  let secondConflictedExternalPath = "";
  let propertyConflictedExternalPath = "";

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-external-conflict-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    const mainTrunk = path.join(seed, "main", "trunk");
    const externalTrunk = path.join(seed, "external", "trunk");
    primaryWorkingCopy = path.join(temporaryRoot, "primary");
    primaryPublisher = path.join(temporaryRoot, "primary-publisher");
    externalWorkingCopy = path.join(temporaryRoot, "external-publisher");

    await Promise.all([
      mkdir(mainTrunk, { recursive: true }),
      mkdir(externalTrunk, { recursive: true }),
    ]);
    await writeFile(path.join(mainTrunk, "main.txt"), "one\nbase\nthree\n", "utf8");
    await writeFile(path.join(externalTrunk, "conflicted.txt"), "one\nbase\nthree\n", "utf8");
    await writeFile(path.join(externalTrunk, "batch.txt"), "one\nbase\nthree\n", "utf8");
    await writeFile(path.join(externalTrunk, "property.txt"), "property victim\n", "utf8");

    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    const mainUrl = `${repositoryUrl}/main/trunk`;
    const externalUrl = `${repositoryUrl}/external/trunk`;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed main and external working copies", "--non-interactive"]);
    await run(svn, ["checkout", mainUrl, primaryWorkingCopy, "--non-interactive"]);
    await run(svn, ["checkout", externalUrl, externalWorkingCopy, "--non-interactive"]);

    await run(
      svn,
      ["propset", "svn:externals", "^/external/trunk vendor", primaryWorkingCopy, "--non-interactive"],
      primaryWorkingCopy,
    );
    await run(svn, ["commit", primaryWorkingCopy, "-m", "Configure nested external", "--non-interactive"], primaryWorkingCopy);
    await run(svn, ["update", "--non-interactive", "--", primaryWorkingCopy], primaryWorkingCopy);
    await run(svn, ["checkout", mainUrl, primaryPublisher, "--non-interactive"]);

    conflictedPrimaryPath = path.join(primaryWorkingCopy, "main.txt");
    conflictedExternalPath = path.join(primaryWorkingCopy, "vendor", "conflicted.txt");
    secondConflictedExternalPath = path.join(primaryWorkingCopy, "vendor", "batch.txt");
    propertyConflictedExternalPath = path.join(primaryWorkingCopy, "vendor", "property.txt");
    const publishedPropertyPath = path.join(externalWorkingCopy, "property.txt");
    await run(svn, ["propset", "test:mode", "base", publishedPropertyPath, "--non-interactive"], externalWorkingCopy);
    await run(svn, ["commit", publishedPropertyPath, "-m", "Seed external property", "--non-interactive"], externalWorkingCopy);
    await run(svn, ["update", "--non-interactive", "--", propertyConflictedExternalPath], path.dirname(propertyConflictedExternalPath));

    await writeFile(conflictedPrimaryPath, "one\nmine\nthree\n", "utf8");
    await writeFile(conflictedExternalPath, "one\nmine\nthree\n", "utf8");
    await writeFile(secondConflictedExternalPath, "one\nmine\nthree\n", "utf8");
    await writeFile(path.join(primaryPublisher, "main.txt"), "one\nincoming\nthree\n", "utf8");
    await writeFile(path.join(externalWorkingCopy, "conflicted.txt"), "one\nincoming\nthree\n", "utf8");
    await writeFile(path.join(externalWorkingCopy, "batch.txt"), "one\nincoming\nthree\n", "utf8");
    await run(svn, ["propset", "test:mode", "mine", propertyConflictedExternalPath, "--non-interactive"], path.dirname(propertyConflictedExternalPath));
    await run(svn, ["propset", "test:mode", "incoming", publishedPropertyPath, "--non-interactive"], externalWorkingCopy);
    await run(
      svn,
      ["commit", primaryPublisher, "-m", "Create incoming primary side", "--non-interactive"],
      primaryPublisher,
    );
    await run(
      svn,
      ["commit", externalWorkingCopy, "-m", "Create incoming external side", "--non-interactive"],
      externalWorkingCopy,
    );
    await run(
      svn,
      ["update", "--accept", "postpone", "--non-interactive", "--", conflictedPrimaryPath],
      primaryWorkingCopy,
    );
    await run(
      svn,
      ["update", "--accept", "postpone", "--non-interactive", "--", path.dirname(conflictedExternalPath)],
      path.dirname(conflictedExternalPath),
    );
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("inventories, inspects, previews, saves, resolves, and postchecks the actual external owner", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const initialInventory = await service.conflicts(primaryWorkingCopy);

    expect(initialInventory.state).toBe("complete");
    expect(initialInventory.issues).toEqual([]);
    expect(initialInventory.conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: "main.txt",
        itemStatus: "conflicted",
        owner: expect.objectContaining({
          kind: "working-copy",
          path: ".",
          scopePath: primaryWorkingCopy,
          workingCopyRoot: primaryWorkingCopy,
        }),
      }),
      expect.objectContaining({
        path: "vendor/batch.txt",
        itemStatus: "conflicted",
        owner: expect.objectContaining({
          kind: "external",
          path: "vendor",
          scopePath: path.dirname(secondConflictedExternalPath),
          workingCopyRoot: path.dirname(secondConflictedExternalPath),
        }),
      }),
      expect.objectContaining({
        path: "vendor/property.txt",
        itemStatus: "normal",
        propertyStatus: "conflicted",
        owner: expect.objectContaining({
          kind: "external",
          path: "vendor",
          scopePath: path.dirname(propertyConflictedExternalPath),
          workingCopyRoot: path.dirname(propertyConflictedExternalPath),
        }),
      }),
      expect.objectContaining(
        {
          path: "vendor/conflicted.txt",
          itemStatus: "conflicted",
          propertyStatus: "none",
          treeConflicted: false,
          owner: {
            kind: "external",
            path: "vendor",
            scopePath: path.dirname(conflictedExternalPath),
            workingCopyRoot: path.dirname(conflictedExternalPath),
          },
        },
      ),
    ]));

    const document = await service.conflict(primaryWorkingCopy, "vendor/conflicted.txt");
    const workingArtifact = document.artifacts.find((artifact) => artifact.role === "working");
    expect(document).toMatchObject({
      path: "vendor/conflicted.txt",
      classification: "text",
      aspects: ["text"],
      editable: true,
    });
    expect(workingArtifact).toMatchObject({
      relativePath: "conflicted.txt",
      state: "text",
      text: expect.stringMatching(/<<<<<<<[\s\S]*mine[\s\S]*incoming[\s\S]*>>>>>>>/),
    });

    const sessionId = "external-conflict-session";
    const preview = await service.previewConflictEdit(sessionId, primaryWorkingCopy, {
      path: "vendor/conflicted.txt",
      token: document.token,
      result: "one\nreviewed external merge\nthree\n",
      mode: "save-and-resolve",
    });
    expect(preview).toMatchObject({
      kind: "conflict-edit",
      paths: ["vendor/conflicted.txt"],
      details: expect.arrayContaining([
        expect.objectContaining({ id: "mode", label: "Mode", value: "Save and mark resolved" }),
      ]),
    });

    const executed = await service.executeConflictEdit(sessionId, preview.previewId);
    expect(executed).toMatchObject({
      kind: "conflict-edit",
      paths: ["vendor/conflicted.txt"],
      resolved: true,
    });
    expect(await readFile(conflictedExternalPath, "utf8")).toBe("one\nreviewed external merge\nthree\n");

    const directExternalStatus = await run(
      svn,
      ["status", "--xml", "--verbose", "--ignore-externals", "--depth", "empty", "--non-interactive", "--", conflictedExternalPath],
      path.dirname(conflictedExternalPath),
    );
    expect(directExternalStatus.stdout).not.toContain('item="conflicted"');

    const finalInventory = await service.conflicts(primaryWorkingCopy);
    expect(finalInventory.state).toBe("complete");
    expect(finalInventory.issues).toEqual([]);
    expect(finalInventory.conflicts.map((target) => target.path)).toEqual([
      "main.txt",
      "vendor/batch.txt",
      "vendor/property.txt",
    ]);
  }, 60_000);

  it("prevalidates and resolves one approved batch across the primary and external owners", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const sessionId = "multi-owner-resolve-session";
    const info = await service.info(primaryWorkingCopy);
    const preview = await service.previewOperation(
      sessionId,
      path.dirname(primaryWorkingCopy),
      primaryWorkingCopy,
      {
        kind: "resolve",
        paths: ["vendor/batch.txt", "main.txt"],
        accept: "working",
      },
      {},
      info,
    );
    expect(preview).toMatchObject({
      kind: "resolve",
      paths: ["main.txt", "vendor/batch.txt"],
      plan: { risks: ["crosses-owner"], confirmationTier: "consequence" },
      details: expect.arrayContaining([
        expect.objectContaining({ id: "accept", label: "Accept", value: "working" }),
        expect.objectContaining({ id: "working-copies", label: "Working copies", value: "2" }),
        expect.objectContaining({ id: "active-working-copy", label: "Active working copy", value: "1 path(s)" }),
        expect.objectContaining({ id: "external-working-copy", label: "External · vendor", value: "1 path(s)" }),
      ]),
      warnings: expect.arrayContaining([
        expect.stringContaining("resolved sequentially"),
      ]),
    });

    await writeFile(secondConflictedExternalPath, "one\nreview changed after preview\nthree\n", "utf8");
    await expect(service.executeOperation(sessionId, preview.previewId)).rejects.toThrow(
      /metadata, artifacts, or working content changed after preview/u,
    );
    const stillConflicted = await service.conflicts(primaryWorkingCopy);
    expect(stillConflicted.conflicts.map((target) => target.path)).toEqual([
      "main.txt",
      "vendor/batch.txt",
      "vendor/property.txt",
    ]);

    const refreshedPreview = await service.previewOperation(
      sessionId,
      path.dirname(primaryWorkingCopy),
      primaryWorkingCopy,
      {
        kind: "resolve",
        paths: ["vendor/batch.txt", "main.txt"],
        accept: "working",
      },
      {},
      info,
    );
    const executed = await service.executeOperation(sessionId, refreshedPreview.previewId);
    expect(executed).toMatchObject({
      kind: "resolve",
      paths: ["main.txt", "vendor/batch.txt"],
    });

    for (const [targetPath, cwd] of [
      [conflictedPrimaryPath, primaryWorkingCopy],
      [secondConflictedExternalPath, path.dirname(secondConflictedExternalPath)],
    ] as const) {
      const directStatus = await run(
        svn,
        ["status", "--xml", "--verbose", "--ignore-externals", "--depth", "empty", "--non-interactive", "--", targetPath],
        cwd,
      );
      expect(directStatus.stdout).not.toContain('item="conflicted"');
    }
    const remainingInventory = await service.conflicts(primaryWorkingCopy);
    expect(remainingInventory.state).toBe("complete");
    expect(remainingInventory.issues).toEqual([]);
    expect(remainingInventory.conflicts.map((target) => target.path)).toEqual(["vendor/property.txt"]);
  }, 60_000);

  it("invalidates a property-only external Resolve preview when the working property changes", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const sessionId = "property-resolve-session";
    const info = await service.info(primaryWorkingCopy);
    const preview = await service.previewOperation(
      sessionId,
      path.dirname(primaryWorkingCopy),
      primaryWorkingCopy,
      {
        kind: "resolve",
        paths: ["vendor/property.txt"],
        accept: "working",
      },
      {},
      info,
    );
    expect(preview).toMatchObject({
      kind: "resolve",
      paths: ["vendor/property.txt"],
      details: expect.arrayContaining([
        expect.objectContaining({ id: "external-owner", label: "External owner", value: "vendor" }),
      ]),
    });

    await run(
      svn,
      ["propset", "test:mode", "review-changed-after-preview", propertyConflictedExternalPath, "--non-interactive"],
      path.dirname(propertyConflictedExternalPath),
    );
    await expect(service.executeOperation(sessionId, preview.previewId)).rejects.toThrow(
      /metadata, artifacts, or working content changed after preview/u,
    );
    expect((await service.conflicts(primaryWorkingCopy)).conflicts.map((target) => target.path)).toEqual([
      "vendor/property.txt",
    ]);

    const refreshedPreview = await service.previewOperation(
      sessionId,
      path.dirname(primaryWorkingCopy),
      primaryWorkingCopy,
      {
        kind: "resolve",
        paths: ["vendor/property.txt"],
        accept: "working",
      },
      {},
      info,
    );
    await service.executeOperation(sessionId, refreshedPreview.previewId);
    expect(await service.conflicts(primaryWorkingCopy)).toMatchObject({
      state: "complete",
      conflicts: [],
      issues: [],
    });
  }, 60_000);
});
