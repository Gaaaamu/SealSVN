import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const canonicalPathState = vi.hoisted(() => ({
  mode: "original" as "original" | "retargeted",
  lexicalRoot: "",
  retargetedRoot: "",
  mappedPaths: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const pathModule = await import("node:path");
  const pathApi = pathModule.default;
  return {
    ...actual,
    realpath: async (candidate: Parameters<typeof actual.realpath>[0]) => {
      const canonical = await actual.realpath(candidate) as string;
      if (canonicalPathState.mode !== "retargeted" || !canonicalPathState.lexicalRoot) return canonical;
      const relative = pathApi.relative(canonicalPathState.lexicalRoot, canonical);
      if (relative === "" || (!relative.startsWith("..") && !pathApi.isAbsolute(relative))) {
        canonicalPathState.mappedPaths.push(canonical);
        return pathApi.join(canonicalPathState.retargetedRoot, relative);
      }
      return canonical;
    },
  };
});

import type { SvnRunResult, SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  canonicalPathState.mode = "original";
  canonicalPathState.lexicalRoot = "";
  canonicalPathState.retargetedRoot = "";
  canonicalPathState.mappedPaths = [];
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function conflictInfoXml(root: string, victim: string, base: string, mine: string, incoming: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
    <info><entry kind="file" path="${xmlEscape(path.basename(victim))}" revision="2">
      <url>file:///repository/trunk/file.txt</url>
      <repository><root>file:///repository</root><uuid>canonical-revalidation</uuid></repository>
      <wc-info><wcroot-abspath>${xmlEscape(root)}</wcroot-abspath></wc-info>
      <conflict operation="update" type="text">
        <version side="source-left" kind="file" path-in-repos="trunk/file.txt" repos-url="file:///repository" revision="1"/>
        <version side="source-right" kind="file" path-in-repos="trunk/file.txt" repos-url="file:///repository" revision="2"/>
        <prev-base-file>${xmlEscape(base)}</prev-base-file>
        <prev-wc-file>${xmlEscape(mine)}</prev-wc-file>
        <cur-base-file>${xmlEscape(incoming)}</cur-base-file>
      </conflict>
    </entry></info>`;
}

describe("conflict edit canonical target revalidation", () => {
  it("rejects an unchanged conflict when its canonical working-copy target changes after preview", async () => {
    const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-conflict-canonical-"));
    temporaryRoots.push(temporaryRoot);
    const workingCopyRoot = path.join(temporaryRoot, "working-copy");
    const victim = path.join(workingCopyRoot, "file.txt");
    const base = path.join(workingCopyRoot, "file.txt.base");
    const mine = path.join(workingCopyRoot, "file.txt.mine");
    const incoming = path.join(workingCopyRoot, "file.txt.incoming");
    await mkdir(workingCopyRoot, { recursive: true });
    await Promise.all([
      writeFile(victim, "one\n<<<<<<< .mine\nmine\n=======\nincoming\n>>>>>>> .r2\nthree\n", "utf8"),
      writeFile(base, "one\nbase\nthree\n", "utf8"),
      writeFile(mine, "one\nmine\nthree\n", "utf8"),
      writeFile(incoming, "one\nincoming\nthree\n", "utf8"),
    ]);
    const infoXml = conflictInfoXml(workingCopyRoot, victim, base, mine, incoming);
    const statusXml = `<status><target path="${xmlEscape(workingCopyRoot)}">
      <entry path="${xmlEscape(victim)}">
        <wc-status item="conflicted" props="none" revision="2"/>
      </entry>
    </target></status>`;
    const runner = {
      executable: "svn",
      run: vi.fn(async (args: readonly string[]): Promise<SvnRunResult> => ({
        stdout: args[0] === "status" ? statusXml : infoXml,
        stderr: "",
        exitCode: 0,
      })),
    } as unknown as SvnRunner;
    const service = new SvnService(runner);

    canonicalPathState.lexicalRoot = await import("node:fs/promises")
      .then(({ realpath }) => realpath(workingCopyRoot)) as string;
    canonicalPathState.retargetedRoot = path.join(temporaryRoot, "different-working-copy");
    const document = await service.conflict(workingCopyRoot, "file.txt");
    const preview = await service.previewConflictEdit("canonical-session", workingCopyRoot, {
      path: "file.txt",
      token: document.token,
      result: "one\napproved merge\nthree\n",
      mode: "save",
    });
    const unchangedBeforeExecution = await readFile(victim, "utf8");

    // This emulates retargeting an ancestor junction: lexical paths and every
    // conflict byte stay identical, but their execution-time realpaths move.
    canonicalPathState.mode = "retargeted";
    const retargetedDocument = await service.conflict(workingCopyRoot, "file.txt");
    expect(retargetedDocument.token).toBe(document.token);
    await expect(service.executeConflictEdit("canonical-session", preview.previewId))
      .rejects.toThrow(/canonical conflict target.*changed after preview/i);

    expect(canonicalPathState.mappedPaths).toContain(canonicalPathState.lexicalRoot);
    expect(canonicalPathState.mappedPaths).toContain(victim);
    expect(await readFile(victim, "utf8")).toBe(unchangedBeforeExecution);
  });
});
