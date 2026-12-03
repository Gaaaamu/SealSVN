import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnInspectionTools } from "../../server/src/inspection-tools.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

describe.skipIf(!toolsAvailable)("inspection tools against an isolated SVN repository", () => {
  let temporaryRoot = "";
  let scope = "";
  let blameTarget = "";
  let propertyTarget = "";
  let patchTarget = "";
  let tools: SvnInspectionTools;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-inspection-e2e-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    const workingCopy = path.join(temporaryRoot, "working copy 中文");
    scope = path.join(workingCopy, "trunk");
    const folder = path.join(seed, "trunk", "folder space");
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, "blame @ 世界.txt"), "original line\nshared line\n", "utf8");
    await writeFile(path.join(folder, "property @ 世界.txt"), "property target\n", "utf8");
    await writeFile(path.join(folder, "patch @ 空格.txt"), "before\n第二行🙂\n", "utf8");
    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Initial inspection fixture", "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, workingCopy, "--non-interactive"]);

    blameTarget = path.join(scope, "folder space", "blame @ 世界.txt");
    propertyTarget = path.join(scope, "folder space", "property @ 世界.txt");
    patchTarget = path.join(scope, "folder space", "patch @ 空格.txt");
    await writeFile(blameTarget, "original line\nchanged at r2\n", "utf8");
    await run(svn, ["commit", `${blameTarget}@`, "-m", "Change one blame line", "--non-interactive"]);
    tools = new SvnInspectionTools(new SvnRunner(svn));
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("maps real blame XML to the exact cat content at a pinned revision", async () => {
    const result = await tools.blame(blameTarget, { startRevision: 1, endRevision: 2 });
    expect(result).toMatchObject({
      encoding: "utf8",
      eol: "lf",
      endsWithNewline: true,
      lines: [
        { lineNumber: 1, revision: 1, text: "original line" },
        { lineNumber: 2, revision: 2, text: "changed at r2" },
      ],
    });
    expect(result.lines.every((line) => line.author)).toBe(true);
  });

  it("sets, lists, and deletes text, empty, and binary properties at depth empty", async () => {
    await tools.setProperty(propertyTarget, "custom:text", "hello 世界");
    await tools.setProperty(propertyTarget, "custom:empty", Buffer.alloc(0));
    await tools.setProperty(propertyTarget, "custom:binary", Buffer.from([0, 1, 2, 255]));

    let listed = await tools.listProperties(propertyTarget);
    const properties = listed[0]?.properties ?? [];
    expect(properties).toEqual(expect.arrayContaining([
      { name: "custom:text", encoding: "utf8", value: "hello 世界", byteLength: Buffer.byteLength("hello 世界"), empty: false },
      { name: "custom:empty", encoding: "utf8", value: "", byteLength: 0, empty: true },
      { name: "custom:binary", encoding: "base64", value: "AAEC/w==", byteLength: 4, empty: false },
    ]));

    await tools.deleteProperty(propertyTarget, "custom:empty");
    listed = await tools.listProperties(propertyTarget);
    expect(listed[0]?.properties.some((property) => property.name === "custom:empty")).toBe(false);
    expect(listed[0]?.properties.some((property) => property.name === "custom:text")).toBe(true);
    await run(svn, ["revert", `${propertyTarget}@`, "--non-interactive"]);
  }, 60_000);

  it("exports and parses a Unicode patch, dry-runs without mutation, then applies it", async () => {
    const relativeTarget = "folder space/patch @ 空格.txt";
    await expect(run(svn, ["info", `${patchTarget}@`, "--non-interactive"])).resolves.toBeDefined();
    await writeFile(patchTarget, "after\n第二行🙂\n新增正文🎧\n", "utf8");
    const exported = await tools.exportPatch([relativeTarget], { cwd: scope });
    expect(exported.byteLength).toBeGreaterThan(0);
    expect(Buffer.from(exported.patchBase64, "base64")).toHaveLength(exported.byteLength);
    expect(exported.patch).toContain("Index: folder space/patch @ 空格.txt");
    expect(exported.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(tools.inspectPatch(exported.patch, { workingCopyRoot: scope }).paths).toEqual([
      expect.objectContaining({ path: relativeTarget, absolutePath: patchTarget }),
    ]);

    await run(svn, ["revert", `${patchTarget}@`, "--non-interactive"]);
    expect(await readFile(patchTarget, "utf8")).toBe("before\n第二行🙂\n");

    const dryRun = await tools.applyPatch({ patch: exported.patch, workingCopyRoot: scope, dryRun: true });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun).toMatchObject({ conflicted: false, failed: false, issues: [] });
    expect(dryRun.paths).toEqual([expect.objectContaining({ path: relativeTarget })]);
    expect(await readFile(patchTarget, "utf8")).toBe("before\n第二行🙂\n");

    const applied = await tools.applyPatch({ patch: Buffer.from(exported.patchBase64, "base64"), workingCopyRoot: scope });
    expect(applied).toMatchObject({ dryRun: false, conflicted: false, failed: false, issues: [] });
    expect(await readFile(patchTarget, "utf8")).toBe("after\n第二行🙂\n新增正文🎧\n");
  }, 60_000);

  it("rejects traversal before invoking svn patch and leaves the outside path absent", async () => {
    const outside = path.join(temporaryRoot, "outside.txt");
    const malicious = `Index: ../outside.txt
===================================================================
--- ../outside.txt\t(nonexistent)
+++ ../outside.txt\t(working copy)
@@ -0,0 +1 @@
+escaped
`;
    await expect(tools.applyPatch({ patch: malicious, workingCopyRoot: scope })).rejects.toThrow(/traversal/i);
    expect(existsSync(outside)).toBe(false);
  });
});
