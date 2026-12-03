import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";
import { withoutConflictArtifacts } from "../../ui/src/lib/conflict-artifacts.js";
import { buildDirectoryTree } from "../../server/src/tree.js";

// The status snapshot carries the conflict artifact names SVN itself reports,
// so Local Changes can hide `.mine` / `.rN` / `.prej` files without guessing
// from suffixes. Runs only in an isolated temporary repository.

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const fixtures: IsolatedSvnFixture[] = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

const run = (cwd: string, args: string[]) => execFileAsync(svn, ["--non-interactive", ...args], { cwd });

describe.skipIf(!toolsAvailable)("conflict artifacts in the status snapshot", () => {
  it("reports text and property conflict artifacts and leaves look-alike files visible", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "svn-tree-conflict-artifacts-", seedFiles: { "a.txt": "base\n" } });
    fixtures.push(fixture);
    const workingCopy = fixture.workingCopy;
    await mkdir(path.join(workingCopy, "dir"));
    await run(workingCopy, ["add", "--", path.join(workingCopy, "dir")]);
    await run(workingCopy, ["propset", "p", "base", "--", path.join(workingCopy, "dir")]);
    await run(workingCopy, ["commit", "-m", "Add a directory with a property", "--", workingCopy]);

    const second = await fixture.checkoutSecondWorkingCopy();
    await writeFile(path.join(second, "a.txt"), "incoming\n", "utf8");
    await run(second, ["propset", "p", "incoming", "--", path.join(second, "dir")]);
    await run(second, ["commit", "-m", "Incoming side", "--", second]);

    await writeFile(path.join(workingCopy, "a.txt"), "local\n", "utf8");
    await run(workingCopy, ["propset", "p", "local", "--", path.join(workingCopy, "dir")]);
    await run(workingCopy, ["update", "--accept", "postpone", "--", workingCopy]);
    // A genuinely new file whose name merely looks like an artifact.
    await writeFile(path.join(workingCopy, "notes.txt.mine"), "mine\n", "utf8");

    const service = new SvnService(new SvnRunner(svn));
    const snapshot = await service.status(workingCopy);
    const text = snapshot.items.find((item) => item.path === "a.txt");
    const property = snapshot.items.find((item) => item.path === "dir");
    expect(text?.itemStatus).toBe("conflicted");
    expect(property?.propertyStatus).toBe("conflicted");
    expect([...text!.conflictArtifacts!].sort()).toEqual(
      snapshot.items.filter((item) => /^a\.txt\.(?:mine|r\d+)$/u.test(item.path)).map((item) => item.path).sort(),
    );
    expect(text!.conflictArtifacts!.length).toBe(3);
    expect(property?.conflictArtifacts).toEqual(["dir/dir_conflicts.prej"]);

    const visible = withoutConflictArtifacts({ ...snapshot, tree: buildDirectoryTree(snapshot.items) });
    const unversioned = visible.items.filter((item) => item.itemStatus === "unversioned").map((item) => item.path);
    expect(unversioned).toEqual(["notes.txt.mine"]);
    expect(visible.items.map((item) => item.path)).toEqual(expect.arrayContaining(["a.txt", "dir"]));
  });
});
