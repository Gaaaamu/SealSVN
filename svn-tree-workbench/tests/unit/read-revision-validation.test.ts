import { mkdtemp, mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnService } from "../../server/src/svn-service.js";
import type { SvnRunResult } from "../../server/src/svn-runner.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("read revision validation", () => {
  it("rejects invalid or unsafe revisions before any SVN command", async () => {
    const commands: string[][] = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        commands.push([...args]);
        throw new Error("SVN must not run for an invalid revision.");
      },
    };
    const service = new SvnService(fakeRunner);
    const invalidRevisions = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ];

    for (const revision of invalidRevisions) {
      await expect(service.revisionDiff("unused-scope", revision))
        .rejects.toThrow("Revision must be a positive safe integer.");
      await expect(service.revision("unused-scope", revision))
        .rejects.toThrow("Revision must be a positive safe integer.");
      await expect(service.log("unused-scope", 100, revision))
        .rejects.toThrow("Start revision must be a positive safe integer.");
    }
    expect(commands).toEqual([]);
  });

  it("accepts the maximum safe revision without changing its command text", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-read-revision-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    const normalizedRoot = root.replaceAll("\\", "/");
    const maximumSafeRevision = String(Number.MAX_SAFE_INTEGER);
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="1"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${normalizedRoot}</wcroot-abspath></wc-info></entry></info>`;
    const logXml = `<log><logentry revision="${maximumSafeRevision}"><author>tester</author><date>2026-07-27T00:00:00Z</date><msg>Maximum safe revision</msg></logentry></log>`;
    const commands: string[][] = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        commands.push([...args]);
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "log") {
          return {
            stdout: args.includes(maximumSafeRevision) ? logXml : "<log></log>",
            stderr: "",
            exitCode: 0,
          };
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);

    await expect(service.revisionDiff(scope, Number.MAX_SAFE_INTEGER))
      .resolves.toMatchObject({ path: `r${maximumSafeRevision}` });
    await expect(service.revision(scope, Number.MAX_SAFE_INTEGER))
      .resolves.toMatchObject({ revision: Number.MAX_SAFE_INTEGER });
    await expect(service.log(scope, 25, Number.MAX_SAFE_INTEGER))
      .resolves.toEqual({ entries: [] });

    const readCommands = commands.filter(([command]) => command !== "info");
    expect(readCommands).toHaveLength(3);
    expect(readCommands[0]).toContain(maximumSafeRevision);
    expect(readCommands[1]).toContain(maximumSafeRevision);
    expect(readCommands[2]).toContain(`${maximumSafeRevision}:1`);
  });
});
