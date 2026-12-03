import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnService } from "../../server/src/svn-service.js";
import type { SvnRunResult } from "../../server/src/svn-runner.js";
import { canEncodeNativeText } from "../../server/src/windows-encoding.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

// The argv branch only exists when the active ANSI code page cannot encode the
// selection (e.g. emoji on CP936); on a UTF-8 code page every path takes the
// targets-file branch and this test is meaningless.
const emojiPathEncodableNatively = canEncodeNativeText("docs 🚀 space");

describe.skipIf(emojiPathEncodableNatively)("commit argv branch for non-ANSI paths", () => {
  it("commits exact absolute paths with --depth empty when paths leave the ANSI code page", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-commit-argv-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const directory = path.join(scope, "docs 🚀 space");
    const chosen = path.join(directory, "hello world.txt");
    const sibling = path.join(directory, "other.txt");
    await mkdir(directory, { recursive: true });
    await writeFile(chosen, "chosen", "utf8");
    await writeFile(sibling, "sibling", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}">` +
      `<entry path="${directory}"><wc-status item="added" props="none" /></entry>` +
      `<entry path="${chosen}"><wc-status item="added" props="none" /></entry>` +
      `<entry path="${sibling}"><wc-status item="added" props="none" /></entry>` +
      `</target></status>`;
    let commitArguments: readonly string[] = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") {
          commitArguments = args;
          return { stdout: "Committed revision 2.\n", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);

    const preview = await service.previewCommit("session", scope, ["docs 🚀 space/hello world.txt"], "Unicode argv branch");
    expect(preview.paths).toEqual(["docs 🚀 space", "docs 🚀 space/hello world.txt"]);
    await expect(service.executeCommit("session", preview.previewId)).resolves.toMatchObject({ revision: 2 });

    expect(commitArguments[0]).toBe("commit");
    const depthIndex = commitArguments.indexOf("--depth");
    expect(depthIndex).toBeGreaterThan(-1);
    expect(commitArguments[depthIndex + 1]).toBe("empty");
    expect(commitArguments).not.toContain("--targets");
    const separatorIndex = commitArguments.indexOf("--");
    expect(separatorIndex).toBeGreaterThan(-1);
    const targets = commitArguments.slice(separatorIndex + 1);
    expect(targets.some((target) => target.endsWith("hello world.txt"))).toBe(true);
    expect(targets.some((target) => target.includes("docs 🚀 space"))).toBe(true);
    expect(targets.some((target) => target.endsWith("other.txt"))).toBe(false);
  });
});

describe("commit invocation shape", () => {
  it("commits an over-length selection exactly once through a targets file with --depth empty", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-commit-targets-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope, { recursive: true });
    // 700 paths x ~48 characters each > the 24,000-character argv safety
    // threshold; all ASCII so every ANSI code page takes the targets-file
    // branch. A logical commit must never be split into multiple svn commit
    // invocations.
    const names = Array.from(
      { length: 700 },
      (_, index) => `file-${String(index).padStart(4, "0")}-with-a-fairly-long-name.txt`,
    );
    await Promise.all(names.map((name) => writeFile(path.join(scope, name), "x", "utf8")));
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}">${names
      .map((name) => `<entry path="${path.join(scope, name)}"><wc-status item="added" props="none" /></entry>`)
      .join("")}</target></status>`;
    let commitArguments: readonly string[] = [];
    let commitCalls = 0;
    let targetsFileContent = "";
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") {
          commitCalls += 1;
          commitArguments = args;
          const targetsIndex = args.indexOf("--targets");
          if (targetsIndex !== -1) {
            targetsFileContent = await readFile(args[targetsIndex + 1]!, "utf8");
          }
          return { stdout: "Committed revision 2.\n", stderr: "", exitCode: 0 };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);

    const preview = await service.previewCommit("session", scope, names, "Over-length selection");
    expect(preview.paths).toHaveLength(names.length);
    await expect(service.executeCommit("session", preview.previewId)).resolves.toMatchObject({ revision: 2 });

    expect(commitCalls).toBe(1);
    expect(commitArguments).toContain("--targets");
    expect(commitArguments).not.toContain("--");
    const depthIndex = commitArguments.indexOf("--depth");
    expect(depthIndex).toBeGreaterThan(-1);
    expect(commitArguments[depthIndex + 1]).toBe("empty");
    for (const name of names) {
      expect(targetsFileContent).toContain(name);
    }
  });
});

describe("commit outcome verification", () => {
  it("treats a commit without a committed revision line as an unknown outcome", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-commit-silent-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    const file = path.join(scope, "file.txt");
    await mkdir(scope, { recursive: true });
    await writeFile(file, "content", "utf8");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${root.replaceAll("\\", "/")}</wcroot-abspath></wc-info></entry></info>`;
    const statusXml = `<status><target path="${scope}"><entry path="${file}"><wc-status item="modified" props="none" revision="1" /></entry></target></status>`;
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "status") return { stdout: statusXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff" && args.includes("--properties-only")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "commit") return { stdout: "", stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const preview = await service.previewCommit("session", scope, ["file.txt"], "Silent commit detection");

    await expect(service.executeCommit("session", preview.previewId)).rejects.toThrow(/without reporting a committed revision/i);
  });
});
