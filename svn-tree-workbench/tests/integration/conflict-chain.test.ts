import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

// the continuous-conflict task. A real user works through several
// conflicts in one sitting, so this walks a genuine three-conflict working copy
// end to end and asserts the three things the exit gate names: each result is
// written and verified, each conflict is approved exactly once (no repeated
// approval), and the refreshed inventory - not a stale response - decides what
// comes next.

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

const PATHS = ["alpha.txt", "beta.txt", "gamma.txt"] as const;

async function createThreeConflictWorkingCopy(): Promise<{ fixture: IsolatedSvnFixture; workingCopy: string }> {
  const seed = Object.fromEntries(PATHS.map((name) => [name, `base-${name}\n`]));
  const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-conflict-chain-", seedFiles: seed });
  fixtures.push(fixture);
  const workingCopy = fixture.workingCopy;

  // A second checkout commits the incoming side; the first one then holds a
  // local edit per file, so one update postpones three independent conflicts.
  const second = await fixture.checkoutSecondWorkingCopy();
  for (const name of PATHS) await writeFile(path.join(second, name), `incoming-${name}\n`, "utf8");
  await execFileAsync(svn, ["commit", "--non-interactive", "-m", "Incoming side", "--", second], { cwd: second });
  for (const name of PATHS) await writeFile(path.join(workingCopy, name), `local-${name}\n`, "utf8");
  await execFileAsync(
    svn,
    ["update", "--accept", "postpone", "--non-interactive", "--", workingCopy],
    { cwd: workingCopy },
  );
  return { fixture, workingCopy };
}

describe.skipIf(!toolsAvailable)("Continuous conflict handling in an isolated repository", () => {
  it("resolves three real conflicts in a row, one approval each, driven by a fresh inventory", async () => {
    const { workingCopy } = await createThreeConflictWorkingCopy();
    const service = new SvnService(new SvnRunner(svn));
    const session = "conflict-chain-session";

    const initial = await service.conflicts(workingCopy);
    expect(initial.state).toBe("complete");
    expect([...initial.conflicts.map((item) => item.path)].sort()).toEqual([...PATHS]);

    const approved: string[] = [];
    let remaining = initial.conflicts.map((item) => item.path);

    for (const expectedPath of PATHS) {
      // The editor's list comes from a fresh scan, so a path that already left
      // the inventory is never re-presented for approval.
      const inventory = await service.conflicts(workingCopy);
      expect(inventory.state).toBe("complete");
      remaining = inventory.conflicts.map((item) => item.path);
      expect(remaining).toContain(expectedPath);

      const document = await service.conflict(workingCopy, expectedPath);
      const working = document.artifacts.find((artifact) => artifact.role === "working");
      expect(working?.state).toBe("text");
      // Each file carries its own markers: nothing leaks between conflicts.
      expect(working?.text).toContain(`<<<<<<< .mine\nlocal-${expectedPath}\n`);
      expect(working?.text).toContain(`>>>>>>> .r`);

      // Resolving is one approval: the reviewed result is written and the path
      // is marked resolved in the same reviewed write.
      const preview = await service.previewConflictEdit(session, workingCopy, {
        path: expectedPath,
        token: document.token,
        result: `merged-${expectedPath}\n`,
        mode: "save-and-resolve",
      });
      expect(preview.paths).toEqual([expectedPath]);
      const result = await service.executeConflictEdit(session, preview.previewId);
      expect(result).toMatchObject({ kind: "conflict-edit", resolved: true });
      approved.push(expectedPath);

      // The file on disk is exactly the reviewed result, and the next scan is
      // what decides what is left - no stale inventory is reused.
      expect(await readFile(path.join(workingCopy, expectedPath), "utf8")).toBe(`merged-${expectedPath}\n`);
      const after = await service.conflicts(workingCopy);
      expect(after.state).toBe("complete");
      expect(after.conflicts.map((item) => item.path)).not.toContain(expectedPath);
    }

    expect(approved).toEqual([...PATHS]);
    const final = await service.conflicts(workingCopy);
    expect(final.state).toBe("complete");
    expect(final.conflicts).toEqual([]);
  }, 180_000);

  it("does not reuse a consumed preview when the same conflict is submitted again", async () => {
    const { workingCopy } = await createThreeConflictWorkingCopy();
    const service = new SvnService(new SvnRunner(svn));
    const session = "conflict-chain-reuse-session";

    const document = await service.conflict(workingCopy, "alpha.txt");
    const preview = await service.previewConflictEdit(session, workingCopy, {
      path: "alpha.txt",
      token: document.token,
      result: "merged-alpha.txt\n",
      mode: "save-and-resolve",
    });
    await service.executeConflictEdit(session, preview.previewId);

    // The approval was bound to one reviewed write; a retry has to go back
    // through a fresh preview instead of silently repeating the write.
    await expect(service.executeConflictEdit(session, preview.previewId))
      .rejects.toThrow(/invalid|already been used|expired/i);
  }, 180_000);

  it("keeps an unresolved conflict visible so it can be worked on again", async () => {
    const { workingCopy } = await createThreeConflictWorkingCopy();
    const service = new SvnService(new SvnRunner(svn));
    const session = "conflict-chain-partial-session";

    const document = await service.conflict(workingCopy, "beta.txt");
    // A save that deliberately keeps the markers must not claim resolution.
    const preview = await service.previewConflictEdit(session, workingCopy, {
      path: "beta.txt",
      token: document.token,
      result: (document.artifacts.find((artifact) => artifact.role === "working")?.text ?? ""),
      mode: "save",
      acknowledgeMarkers: true,
    });
    const result = await service.executeConflictEdit(session, preview.previewId);
    expect(result).toMatchObject({ kind: "conflict-edit", resolved: false });

    const inventory = await service.conflicts(workingCopy);
    expect(inventory.conflicts.map((item) => item.path)).toContain("beta.txt");
  }, 180_000);
});
