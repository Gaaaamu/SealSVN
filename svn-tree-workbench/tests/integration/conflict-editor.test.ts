import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  collectConflictArtifactReferences,
  loadConflictDocumentFromInfoXml,
  parseConflictInfoXml,
  parseConflictMarkerHunks,
  resolveConflictMarkers,
} from "../../server/src/conflicts.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("conflict editor metadata in an isolated repository", () => {
  let temporaryRoot = "";
  let workingCopy = "";

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  const windowsMetadata = async (filePath: string, protectAcl: boolean): Promise<string> => {
    if (protectAcl) await run("icacls.exe", [filePath, "/inheritance:d"]);
    const script = protectAcl
      ? "$path = [Environment]::GetEnvironmentVariable('SVN_TREE_WORKBENCH_TEST_FILE', 'Process'); [System.IO.File]::SetAttributes($path, [System.IO.File]::GetAttributes($path) -bor [System.IO.FileAttributes]::Hidden); [int][System.IO.File]::GetAttributes($path)"
      : "$path = [Environment]::GetEnvironmentVariable('SVN_TREE_WORKBENCH_TEST_FILE', 'Process'); [int][System.IO.File]::GetAttributes($path)";
    const attributes = await execFileAsync(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        env: {
          ...process.env,
          SVN_TREE_WORKBENCH_TEST_FILE: filePath,
        },
      },
    );
    const acl = await run("icacls.exe", [filePath]);
    return JSON.stringify({
      attributes: attributes.stdout.trim(),
      acl: acl.stdout.replaceAll("\r\n", "\n").trim(),
    });
  };

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-conflict-editor-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed", "trunk");
    const incomingWorkingCopy = path.join(temporaryRoot, "incoming");
    workingCopy = path.join(temporaryRoot, "mine");

    await mkdir(seed, { recursive: true });
    for (const name of ["text.txt", "property.txt", "combined.txt", "tree.txt"]) {
      await writeFile(path.join(seed, name), "one\nbase\nthree\n", "utf8");
    }

    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    const trunkUrl = `${repositoryUrl}/trunk`;
    await run(svn, ["import", path.dirname(seed), repositoryUrl, "-m", "Seed conflict fixtures", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, incomingWorkingCopy, "--non-interactive"]);
    await run(svn, ["propset", "test:value", "base", path.join(incomingWorkingCopy, "property.txt"), "--non-interactive"]);
    await run(svn, ["propset", "test:value", "base", path.join(incomingWorkingCopy, "combined.txt"), "--non-interactive"]);
    await run(svn, ["commit", incomingWorkingCopy, "-m", "Add base properties", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, workingCopy, "--non-interactive"]);

    await writeFile(path.join(incomingWorkingCopy, "text.txt"), "one\nincoming\nthree\n", "utf8");
    await run(svn, ["propset", "test:value", "incoming", path.join(incomingWorkingCopy, "property.txt"), "--non-interactive"]);
    await writeFile(path.join(incomingWorkingCopy, "combined.txt"), "one\nincoming\nthree\n", "utf8");
    await run(svn, ["propset", "test:value", "incoming", path.join(incomingWorkingCopy, "combined.txt"), "--non-interactive"]);
    await run(svn, ["delete", path.join(incomingWorkingCopy, "tree.txt"), "--non-interactive"]);
    await run(svn, ["commit", incomingWorkingCopy, "-m", "Create incoming conflict sides", "--non-interactive"]);

    await writeFile(path.join(workingCopy, "text.txt"), "one\nmine\nthree\n", "utf8");
    await run(svn, ["propset", "test:value", "mine", path.join(workingCopy, "property.txt"), "--non-interactive"]);
    await writeFile(path.join(workingCopy, "combined.txt"), "one\nmine\nthree\n", "utf8");
    await run(svn, ["propset", "test:value", "mine", path.join(workingCopy, "combined.txt"), "--non-interactive"]);
    await writeFile(path.join(workingCopy, "tree.txt"), "one\nlocally edited\nthree\n", "utf8");
    await run(svn, ["update", "--accept", "postpone", "--non-interactive", "--", workingCopy], workingCopy);
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  const infoXml = async (name: string): Promise<string> => {
    const result = await run(
      svn,
      ["info", "--xml", "--depth", "empty", "--non-interactive", "--", path.join(workingCopy, name)],
      workingCopy,
    );
    return result.stdout;
  };

  it("parses exact artifact paths from a real text conflict and resolves its standard markers", async () => {
    const victim = path.join(workingCopy, "text.txt");
    const xml = await infoXml("text.txt");
    const parsed = parseConflictInfoXml(xml, victim);
    expect(parsed).toMatchObject({ classification: "text", aspects: ["text"] });
    expect(parsed.textConflicts).toHaveLength(1);
    expect(parsed.textConflicts[0]).toMatchObject({
      previousBasePath: expect.stringMatching(/text\.txt\.r\d+$/),
      previousWorkingPath: expect.stringMatching(/text\.txt\.mine$/),
      currentBasePath: expect.stringMatching(/text\.txt\.r\d+$/),
    });

    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, workingCopy);
    expect(snapshot.artifacts.map((artifact) => artifact.role)).toEqual(["working", "base", "mine", "incoming"]);
    expect(snapshot.artifacts.every((artifact) => artifact.state === "text")).toBe(true);
    const working = snapshot.artifacts.find((artifact) => artifact.role === "working");
    expect(working).toMatchObject({ encoding: "utf8", eol: "lf" });
    const hunks = parseConflictMarkerHunks(working?.text ?? "");
    expect(hunks).toHaveLength(1);
    expect(resolveConflictMarkers(working?.text ?? "", "mine")).toContain("mine");
    expect(resolveConflictMarkers(working?.text ?? "", "incoming")).toContain("incoming");
  });

  it("parses the real property reject artifact returned by SVN", async () => {
    const victim = path.join(workingCopy, "property.txt");
    const xml = await infoXml("property.txt");
    const parsed = parseConflictInfoXml(xml, victim);
    expect(parsed).toMatchObject({ classification: "property", aspects: ["property"] });
    expect(parsed.propertyConflicts).toHaveLength(1);
    expect(parsed.propertyConflicts[0]?.rejectPath).toMatch(/property\.txt\.prej$/);
    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, workingCopy);
    expect(snapshot.artifacts.map((artifact) => artifact.role)).toEqual(["working", "property-reject"]);
    expect(snapshot.artifacts.find((artifact) => artifact.role === "property-reject")).toMatchObject({ state: "text" });
  });

  it("deduplicates repeated real text/property nodes and classifies them as combined", async () => {
    const victim = path.join(workingCopy, "combined.txt");
    const xml = await infoXml("combined.txt");
    const parsed = parseConflictInfoXml(xml, victim);
    expect(parsed).toMatchObject({ classification: "combined", aspects: ["text", "property"] });
    expect(parsed.textConflicts).toHaveLength(1);
    expect(parsed.propertyConflicts).toHaveLength(1);
    expect(collectConflictArtifactReferences(parsed).map((artifact) => artifact.role)).toEqual([
      "working",
      "base",
      "mine",
      "incoming",
      "property-reject",
    ]);
    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, workingCopy);
    const incoming = snapshot.artifacts.find((artifact) => artifact.role === "incoming");
    const reject = snapshot.artifacts.find((artifact) => artifact.role === "property-reject");
    expect(reject?.path).toBe(incoming?.path);
    expect(reject?.sha256).toBe(incoming?.sha256);
    expect(snapshot.stateToken).toMatch(/^[a-f0-9]{64}$/);
  });

  it("parses real tree-conflict metadata without inventing artifact names", async () => {
    const victim = path.join(workingCopy, "tree.txt");
    const xml = await infoXml("tree.txt");
    const parsed = parseConflictInfoXml(xml, victim);
    expect(parsed).toMatchObject({ classification: "tree", aspects: ["tree"] });
    expect(parsed.treeConflicts).toEqual([expect.objectContaining({
      operation: "update",
      action: "delete",
      reason: "edit",
      kind: "file",
      victim: "tree.txt",
    })]);
    expect(collectConflictArtifactReferences(parsed)).toEqual([{ role: "working", path: victim }]);
    const snapshot = await loadConflictDocumentFromInfoXml(xml, victim, workingCopy);
    expect(snapshot.artifacts).toEqual([expect.objectContaining({ role: "working", state: "text" })]);
  });

  it("requires combined-aspect and marker acknowledgements before resolve preview", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const combined = await service.conflict(workingCopy, "combined.txt");
    const workingArtifact = combined.artifacts.find((artifact) => artifact.role === "working");
    expect(workingArtifact?.text).toContain("<<<<<<<");

    await expect(service.previewConflictEdit("combined-session", workingCopy, {
      path: "combined.txt",
      token: combined.token,
      result: "one\nmerged\nthree\n",
      mode: "save-and-resolve",
    })).rejects.toThrow(/acknowledging.*property|additional conflict aspects/i);

    await expect(service.previewConflictEdit("combined-session", workingCopy, {
      path: "combined.txt",
      token: combined.token,
      result: workingArtifact?.text ?? "",
      mode: "save-and-resolve",
      acknowledgeAdditionalAspects: true,
    })).rejects.toThrow(/marker lines/i);

    const preview = await service.previewConflictEdit("combined-session", workingCopy, {
      path: "combined.txt",
      token: combined.token,
      result: workingArtifact?.text ?? "",
      mode: "save-and-resolve",
      acknowledgeAdditionalAspects: true,
      acknowledgeMarkers: true,
    });
    expect(preview.warnings.join("\n")).toMatch(/property|marker/i);
    service.clearSession("combined-session");
  });

  it("fails closed for mixed or CR-only conflict artifacts before browser editing can normalize them", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const workingPath = path.join(workingCopy, "combined.txt");
    const original = await readFile(workingPath, "utf8");
    try {
      for (const [label, value] of [
        ["mixed", original.replace(/\n/u, "\r\n")],
        ["CR-only", original.replaceAll("\n", "\r")],
      ] as const) {
        await writeFile(workingPath, value, "utf8");
        const document = await service.conflict(workingCopy, "combined.txt");
        expect(document.editable, label).toBe(false);
        expect(document.unavailableReason, label).toMatch(/mixed|CR-only.*external merge editor/i);
        expect(document.artifacts.find((artifact) => artifact.role === "working"), label).toMatchObject({
          state: "text",
          eol: "mixed",
          reason: expect.stringMatching(/external merge editor/i),
        });
        await expect(service.previewConflictEdit(`unsafe-eol-${label}`, workingCopy, {
          path: "combined.txt",
          token: document.token,
          result: document.artifacts.find((artifact) => artifact.role === "working")?.text ?? "",
          mode: "save",
        })).rejects.toThrow(/external merge editor/i);
      }
    } finally {
      await writeFile(workingPath, original, "utf8");
    }
  });

  it("fails closed when the exact host-approval change review is too large", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const document = await service.conflict(workingCopy, "combined.txt");
    await expect(service.previewConflictEdit("large-review", workingCopy, {
      path: "combined.txt",
      token: document.token,
      result: `${"changed line\n".repeat(8_000)}`,
      mode: "save",
    })).rejects.toThrow(/external merge editor/i);
  });

  it("saves an exact reviewed result, keeps it conflicted, then resolves it on a fresh token", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const workingPath = path.join(workingCopy, "text.txt");
    let originalMetadata: string | bigint;
    if (process.platform === "win32") {
      originalMetadata = await windowsMetadata(workingPath, true);
    } else {
      await chmod(workingPath, 0o751);
      originalMetadata = (await lstat(workingPath, { bigint: true })).mode & 0o7777n;
    }
    const first = await service.conflict(workingCopy, "text.txt");
    const savePreview = await service.previewConflictEdit("text-session", workingCopy, {
      path: "text.txt",
      token: first.token,
      result: "one\nreviewed merge\nthree\n",
      mode: "save",
    });
    expect(JSON.stringify(savePreview)).not.toContain("reviewed merge");
    const approval = service.writeApprovalRequest("text-session", savePreview.previewId, "conflict");
    expect(JSON.stringify(approval)).toContain("reviewed merge");
    expect(approval.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Canonical working copy root", value: expect.stringContaining(path.basename(workingCopy)) }),
      expect.objectContaining({ label: "Canonical absolute victim", value: path.join(workingCopy, "text.txt") }),
      expect.objectContaining({ label: "Exact working-to-result review", value: expect.stringMatching(/CURRENT CHANGED REGION[\s\S]*APPROVED CHANGED REGION/) }),
    ]));
    const saved = await service.executeConflictEdit("text-session", savePreview.previewId);
    expect(saved).toMatchObject({ kind: "conflict-edit", resolved: false });
    expect(await readFile(workingPath, "utf8")).toBe("one\nreviewed merge\nthree\n");
    const replacedMetadata = process.platform === "win32"
      ? await windowsMetadata(workingPath, false)
      : (await lstat(workingPath, { bigint: true })).mode & 0o7777n;
    expect(replacedMetadata).toBe(originalMetadata);
    if (process.platform === "win32") {
      expect((await readdir(workingCopy)).filter((name) => name.startsWith(".svn-tree-workbench-") && name.endsWith(".backup"))).toEqual([]);
    }

    const afterSave = await service.conflict(workingCopy, "text.txt");
    expect(afterSave.token).not.toBe(first.token);
    const resolvePreview = await service.previewConflictEdit("text-session", workingCopy, {
      path: "text.txt",
      token: afterSave.token,
      result: "one\nreviewed merge\nthree\n",
      mode: "save-and-resolve",
    });
    const resolved = await service.executeConflictEdit("text-session", resolvePreview.previewId);
    expect(resolved).toMatchObject({ kind: "conflict-edit", resolved: true });
    await expect(service.conflict(workingCopy, "text.txt")).rejects.toThrow(/conflict metadata/i);
    const status = (await run(svn, ["status", "--xml", "--non-interactive", "--", path.join(workingCopy, "text.txt")], workingCopy)).stdout;
    expect(status).not.toContain('item="conflicted"');
  });

  it.skipIf(process.platform !== "win32")("retains the original Windows backup and reports its recovery path until SHA postconditions pass", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const workingPath = path.join(workingCopy, "combined.txt");
    const original = await readFile(workingPath);
    const document = await service.conflict(workingCopy, "combined.txt");
    const preview = await service.previewConflictEdit("postcondition-recovery", workingCopy, {
      path: "combined.txt",
      token: document.token,
      result: "one\npostcondition probe\nthree\n",
      mode: "save",
    });
    const internals = service as unknown as {
      conflictPreviews: Map<string, { resultSha256: string }>;
    };
    const stored = internals.conflictPreviews.get(preview.previewId);
    expect(stored).toBeDefined();
    stored!.resultSha256 = "0".repeat(64);

    await expect(service.executeConflictEdit("postcondition-recovery", preview.previewId))
      .rejects.toThrow(/postcondition.*original file is preserved.*recovery path: .*\.backup/i);
    const backups = (await readdir(workingCopy))
      .filter((name) => name.startsWith(".svn-tree-workbench-") && name.endsWith(".backup"));
    expect(backups).toHaveLength(1);
    const backupPath = path.join(workingCopy, backups[0]!);
    expect(await readFile(backupPath)).toEqual(original);

    // Restore the isolated fixture explicitly; production intentionally leaves
    // this original backup untouched for user-directed recovery.
    await writeFile(workingPath, original);
    await rm(backupPath, { force: true });
  });

  it("invalidates a conflict edit preview when the working result changes", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const document = await service.conflict(workingCopy, "combined.txt");
    const workingPath = path.join(workingCopy, "combined.txt");
    const original = await readFile(workingPath);
    const preview = await service.previewConflictEdit("stale-conflict", workingCopy, {
      path: "combined.txt",
      token: document.token,
      result: "one\nmerged\nthree\n",
      mode: "save",
    });
    await writeFile(workingPath, Buffer.concat([original, Buffer.from("changed after preview\n")]));
    await expect(service.executeConflictEdit("stale-conflict", preview.previewId)).rejects.toThrow(/changed after preview/i);
    await writeFile(workingPath, original);
  });

  it("does not let another session consume a conflict edit preview", async () => {
    const service = new SvnService(new SvnRunner(svn));
    const document = await service.conflict(workingCopy, "combined.txt");
    const preview = await service.previewConflictEdit("preview-owner", workingCopy, {
      path: "combined.txt",
      token: document.token,
      result: "one\nowner result\nthree\n",
      mode: "save",
    });

    await expect(service.executeConflictEdit("different-session", preview.previewId)).rejects.toThrow(/another session|invalid/i);
    const executed = await service.executeConflictEdit("preview-owner", preview.previewId);
    expect(executed).toMatchObject({ kind: "conflict-edit", resolved: false });
    expect(await readFile(path.join(workingCopy, "combined.txt"), "utf8")).toBe("one\nowner result\nthree\n");
  });
});
