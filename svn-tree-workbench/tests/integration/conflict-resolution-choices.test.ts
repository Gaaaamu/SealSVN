import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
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

const baseText = [
  "top base",
  "keep 1",
  "keep 2",
  "keep 3",
  "keep 4",
  "conflict base",
  "keep 5",
  "keep 6",
  "keep 7",
  "keep 8",
  "bottom base",
  "",
].join("\n");

function sideText(top: string, conflict: string, bottom: string): string {
  return [
    top,
    "keep 1",
    "keep 2",
    "keep 3",
    "keep 4",
    conflict,
    "keep 5",
    "keep 6",
    "keep 7",
    "keep 8",
    bottom,
    "",
  ].join("\n");
}

describe.skipIf(!toolsAvailable)("native SVN conflict-section resolution choices", () => {
  let temporaryRoot = "";
  let workingCopy = "";
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-conflict-choice-e2e-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed", "trunk");
    const incomingWorkingCopy = path.join(temporaryRoot, "incoming");
    workingCopy = path.join(temporaryRoot, "mine");
    await mkdir(seed, { recursive: true });
    await Promise.all([
      writeFile(path.join(seed, "mine.txt"), baseText, "utf8"),
      writeFile(path.join(seed, "theirs.txt"), baseText, "utf8"),
      writeFile(path.join(seed, "working.txt"), baseText, "utf8"),
    ]);
    await run(svnadmin, ["create", repository]);
    const repositoryUrl = pathToFileURL(repository).href;
    const trunkUrl = `${repositoryUrl}/trunk`;
    await run(svn, ["import", path.dirname(seed), repositoryUrl, "-m", "Seed conflict choices", "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, incomingWorkingCopy, "--non-interactive"]);
    await run(svn, ["checkout", trunkUrl, workingCopy, "--non-interactive"]);

    for (const name of ["mine.txt", "theirs.txt", "working.txt"]) {
      await writeFile(
        path.join(incomingWorkingCopy, name),
        sideText("incoming top", "incoming conflict", "bottom base"),
        "utf8",
      );
      await writeFile(
        path.join(workingCopy, name),
        sideText("top base", "mine conflict", "mine bottom"),
        "utf8",
      );
    }
    await run(svn, ["commit", incomingWorkingCopy, "-m", "Create incoming sides", "--non-interactive"]);
    await run(svn, ["update", "--accept", "postpone", "--non-interactive", "--", workingCopy], workingCopy);
    service = new SvnService(new SvnRunner(svn));
  }, 60_000);

  it("previews and executes the current-working resolution path", async () => {
    const preview = await service.previewOperation(
      "native-working",
      temporaryRoot,
      workingCopy,
      { kind: "resolve", paths: ["working.txt"], accept: "working" },
    );
    // A virus scanner or sync tool touched the file: same bytes, a new time.
    // Nothing the preview showed changed, so it still applies.
    const later = new Date(Date.now() + 60_000);
    await utimes(path.join(workingCopy, "working.txt"), later, later);
    await expect(service.executeOperation("native-working", preview.previewId)).resolves.toMatchObject({
      kind: "resolve",
      paths: ["working.txt"],
    });
    expect((await service.conflicts(workingCopy)).conflicts.map(({ path: conflictPath }) => conflictPath))
      .not.toContain("working.txt");
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it.each([
    ["mine.txt", "mine-conflict", "mine conflict"],
    ["theirs.txt", "theirs-conflict", "incoming conflict"],
  ] as const)("keeps automatic merges while choosing %s conflict sections with %s", async (name, accept, conflictLine) => {
    const sessionId = `native-${accept}`;
    const preview = await service.previewOperation(
      sessionId,
      temporaryRoot,
      workingCopy,
      { kind: "resolve", paths: [name], accept },
    );
    expect(preview.plan).toMatchObject({
      risks: ["discards-uncommitted-content", "no-verified-recovery"],
      confirmationTier: "consequence",
    });
    await expect(service.executeOperation(sessionId, preview.previewId)).resolves.toMatchObject({
      kind: "resolve",
      paths: [name],
    });
    expect(await readFile(path.join(workingCopy, name), "utf8")).toBe(
      sideText("incoming top", conflictLine, "mine bottom"),
    );
    expect((await service.conflicts(workingCopy)).conflicts.map(({ path: conflictPath }) => conflictPath))
      .not.toContain(name);
  }, 60_000);
});
