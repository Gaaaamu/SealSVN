import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { WorkingCopyRegistryStore } from "../../server/src/working-copy-registry.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import { CommitListStore } from "../../server/src/commit-list.js";
import { CommitPreparationService } from "../../server/src/commit-preparation.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createIsolatedSvnFixture, type IsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const fixtures: IsolatedSvnFixture[] = [];
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe.skipIf(!areSvnToolsAvailable([svn, svnadmin]))("shared commit preparation", () => {
  it("does not include unstaged descendants in a directory diff", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-directory-diff-", seedFiles: { "docs/child.txt": "before\n" } });
    fixtures.push(fixture);
    const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-directory-diff-state-"));
    temporary.push(directory);
    const runner = new SvnRunner(svn);
    const service = new SvnService(runner);
    const preparation = new CommitPreparationService(service, new CommitListStore(directory));
    await writeFile(path.join(fixture.workingCopy, "docs/child.txt"), "Unselected child must not appear\n");
    await runner.run(["propset", "review-property", "value", "docs", "--non-interactive"], { cwd: fixture.workingCopy });
    const info = await service.info(fixture.workingCopy);
    const draft = await preparation.change(info, "add", ["docs"]);
    const result = await preparation.diffs(info, draft.revision, ["docs"]);
    expect(result.complete).toBe(true);
    expect(result.items[0]?.diff?.raw).toContain("review-property");
    expect(result.items[0]?.diff?.raw).not.toContain("child.txt");
    expect(result.items[0]?.diff?.raw).not.toContain("Unselected child");
  }, 60_000);

  it("shares messages over HTTP, rejects stale reviewed drafts, and clears a successful unchanged draft", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-draft-http-", seedFiles: { "one.txt": "one\n" } });
    fixtures.push(fixture);
    await writeFile(path.join(fixture.workingCopy, "one.txt"), "changed\n");
    const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-draft-http-state-"));
    temporary.push(directory);
    const service = new SvnService(new SvnRunner(svn));
    const preparation = new CommitPreparationService(service, new CommitListStore(path.join(directory, "draft")));
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(service, directory, undefined, undefined, undefined, undefined, jobs,
      new WorkingCopyRegistryStore(path.join(directory, "registry")), undefined, undefined, undefined, undefined, preparation);
    try {
      const opened = await server.open(fixture.workingCopy);
      const url = new URL(opened.url);
      const headers = { Authorization: `Bearer ${opened.session.token}`, Origin: url.origin, "Content-Type": "application/json" };
      const post = (route: string, body: unknown) => fetch(`${url.origin}/api/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
      const info = await preparation.info(fixture.workingCopy);
      const draft = await preparation.change(info, "add", ["one.txt"]);
      const saved = await (await post("commit-list/message", { expectedRevision: draft.revision, message: "Reviewed" })).json() as { revision: number };
      expect(await (await post("commit-list/message", { expectedRevision: draft.revision, message: "Stale" })).json()).toMatchObject({ conflict: true, message: "Reviewed" });
      const preview = await (await post("commit/preview", { paths: ["one.txt"], message: "Reviewed" })).json() as { previewId: string };
      const newer = await preparation.updateMessage(info, saved.revision, "Updated by Agent");
      expect((await post("commit/execute", { previewId: preview.previewId })).ok).toBe(false);
      expect((await service.status(fixture.workingCopy)).items).toHaveLength(1);
      const nextPreview = await (await post("commit/preview", { paths: ["one.txt"], message: newer.message })).json() as { previewId: string };
      const response = await post("commit/execute", { previewId: nextPreview.previewId });
      expect(response.status).toBe(202);
      const started = await response.json() as { id: string };
      await vi.waitFor(() => expect(["queued", "running"]).not.toContain(jobs.get(opened.session.id, started.id).state), { timeout: 30_000 });
      const finished = jobs.get(opened.session.id, started.id);
      expect(finished.state, JSON.stringify(finished)).toBe("succeeded");
      expect(await preparation.list(info)).toMatchObject({ message: "", paths: [] });
      expect((await service.status(fixture.workingCopy)).items).toHaveLength(0);
      const readOnly = await server.open(fixture.workingCopy, true);
      const denied = await fetch(`${url.origin}/api/commit-list/message`, { method: "POST", headers: { ...headers, Authorization: `Bearer ${readOnly.session.token}` }, body: JSON.stringify({ expectedRevision: newer.revision, message: "No" }) });
      expect(denied.ok).toBe(false);
    } finally { await server.close(); }
  }, 60_000);

  it("protects shared message versions, summarizes drift, and reads only selected diff nodes", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-draft-", seedFiles: { "docs/one.txt": "one\n", "docs/two.txt": "two\n" } });
    fixtures.push(fixture);
    const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-draft-state-"));
    temporary.push(directory);
    const service = new SvnService(new SvnRunner(svn));
    const first = new CommitPreparationService(service, new CommitListStore(directory));
    const second = new CommitPreparationService(service, new CommitListStore(directory));
    const info = await service.info(fixture.workingCopy);
    await writeFile(path.join(fixture.workingCopy, "docs/one.txt"), "changed one\n");
    await writeFile(path.join(fixture.workingCopy, "docs/two.txt"), "changed two\n");
    await writeFile(path.join(fixture.workingCopy, "new.txt"), "new\n");
    const added = await first.change(info, "add", ["docs/one.txt", "new.txt"]);
    const competing = await Promise.all([
      first.updateMessage(info, added.revision, "First"), second.updateMessage(info, added.revision, "Second"),
    ]);
    expect(competing.filter((item) => !item.conflict)).toHaveLength(1);
    const saved = await first.list(info);
    expect(saved.paths).toEqual(added.paths);
    expect((await first.updateMessage(info, added.revision, "Stale")).conflict).toBe(true);
    const summary = await first.summary(info);
    expect(summary.message).toBe(saved.message);
    expect(summary.statistics).toMatchObject({ selected: 2, files: 2, byStatus: { modified: 1, unversioned: 1 } });
    expect(summary.issues).toContainEqual({ code: "requires-add", path: "new.txt", severity: "action" });
    const batch = await first.diffs(info, saved.revision, saved.paths);
    expect(batch.items[0]).toMatchObject({ path: "docs/one.txt", additions: 1, deletions: 1 });
    expect(batch.items[0]?.diff?.raw).not.toContain("two.txt");
    expect(batch.items[1]).toMatchObject({ path: "new.txt", additions: 1, deletions: 0, diff: { binary: false, raw: expect.stringContaining("+new") } });
    expect(batch.complete).toBe(true);
    expect((await service.status(fixture.workingCopy)).items.find((item) => item.path === "new.txt")?.itemStatus).toBe("unversioned");
    await expect(first.diffs(info, saved.revision, ["docs/two.txt"])).rejects.toThrow(/belong/u);
    const newer = await second.updateMessage(info, saved.revision, "Next commit");
    expect((await first.settle(info, saved.revision)).conflict).toBe(true);
    expect((await first.list(info)).message).toBe("Next commit");
    await expect(first.diffs(info, saved.revision, saved.paths)).rejects.toThrow(/changed/u);
    await writeFile(path.join(fixture.workingCopy, "docs/one.txt"), "one\n");
    expect((await first.summary(info)).issues).toContainEqual({ code: "path-no-longer-changed", path: "docs/one.txt", severity: "blocker" });
    expect(await first.settle(info, newer.revision)).toMatchObject({ conflict: false, paths: [], message: "" });
  }, 60_000);

  it("appends to one durable list across clients and removes only named paths", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-commit-list-", seedFiles: { "one.txt": "one\n", "two.txt": "two\n" } });
    fixtures.push(fixture);
    await writeFile(path.join(fixture.workingCopy, "one.txt"), "changed one\n");
    await writeFile(path.join(fixture.workingCopy, "two.txt"), "changed two\n");
    const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-commit-list-state-"));
    temporary.push(stateDirectory);
    const service = new SvnService(new SvnRunner(svn));
    const first = new CommitPreparationService(service, new CommitListStore(stateDirectory));
    const second = new CommitPreparationService(service, new CommitListStore(stateDirectory));
    const info = await service.info(fixture.workingCopy);

    expect((await first.change(info, "add", ["one.txt"])).added).toEqual(["one.txt"]);
    expect((await second.change(info, "add", ["two.txt", "one.txt"]))).toMatchObject({
      added: ["two.txt"], skipped: ["one.txt"], paths: ["one.txt", "two.txt"],
    });
    expect((await first.list(info)).paths).toEqual(["one.txt", "two.txt"]);
    expect((await first.change(info, "remove", ["one.txt"])).paths).toEqual(["two.txt"]);
    expect((await second.list(info)).paths).toEqual(["two.txt"]);
  }, 60_000);

  it("adds only explicit nodes, then optionally includes exactly those nodes in the list", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-exact-add-", seedFiles: { "tracked.txt": "tracked\n" } });
    fixtures.push(fixture);
    const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-exact-add-state-"));
    temporary.push(stateDirectory);
    const folder = path.join(fixture.workingCopy, "docs");
    await mkdir(folder);
    await writeFile(path.join(folder, "chosen.txt"), "chosen\n");
    await writeFile(path.join(folder, "other.txt"), "other\n");
    const service = new SvnService(new SvnRunner(svn));
    const preparation = new CommitPreparationService(service, new CommitListStore(stateDirectory));
    const info = await service.info(fixture.workingCopy);

    await expect(preparation.addExact(info, ["docs/chosen.txt"], true)).rejects.toThrow();
    const result = await preparation.addExact(info, ["docs", "docs/chosen.txt"], true);
    expect(result.added).toEqual(["docs", "docs/chosen.txt"]);
    expect(result.included?.paths).toEqual(["docs", "docs/chosen.txt"]);
    const status = await service.status(fixture.workingCopy);
    expect(status.items.find((item) => item.path === "docs")?.itemStatus).toBe("added");
    expect(status.items.find((item) => item.path === "docs/chosen.txt")?.itemStatus).toBe("added");
    expect(status.items.find((item) => item.path === "docs/other.txt")?.itemStatus).toBe("unversioned");
    expect(await readFile(path.join(folder, "other.txt"), "utf8")).toBe("other\n");
    expect((await preparation.addExact(info, ["docs/chosen.txt"], true)).skipped).toEqual(["docs/chosen.txt"]);
  }, 60_000);
});
