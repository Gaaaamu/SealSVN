import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { CommitListStore } from "../../server/src/commit-list.js";

const temporary: string[] = [];
afterEach(async () => { await Promise.all(temporary.splice(0).map((target) => rm(target, { recursive: true, force: true }))); });

describe("durable commit draft compatibility", () => {
  it("keeps independent recoverable editor messages across store restarts and rejects stale replacement or cleanup", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-message-recovery-"));
    temporary.push(directory);
    const info = { scopePath: directory, workingCopyRoot: directory, repositoryUuid: "fixture", repositoryUrl: "file:///fixture", repositoryRoot: "file:///fixture", revision: 1 };
    const store = new CommitListStore(directory);
    const first = { editorId: "editor-first-0000001", revision: 1, baseRevision: 0, message: "人工输入\n尚未同步" };
    const second = { ...first, editorId: "editor-second-000001", message: "另一个窗口" };
    await store.saveMessageBuffer(info, first);
    await store.saveMessageBuffer(info, second);
    await store.saveMessageBuffer(info, { ...first, revision: 2, message: "更新的人工输入" });
    expect(await store.saveMessageBuffer(info, first)).toEqual({ conflict: true });
    expect(await store.removeMessageBuffer(info, first.editorId, 1)).toEqual({ conflict: true });
    const restarted = new CommitListStore(directory);
    expect(await restarted.messageBuffers(info)).toEqual(expect.arrayContaining([
      expect.objectContaining({ editorId: first.editorId, revision: 2, message: "更新的人工输入" }),
      expect.objectContaining(second),
    ]));
    expect(await restarted.read(info)).toEqual({ revision: 0, message: "", paths: [] });
    expect(await restarted.messageBuffers({ ...info, scopePath: path.join(directory, "sub") })).toEqual([]);
    expect(await restarted.messageBuffers({ ...info, repositoryUuid: "another-repository" })).toEqual([]);
    await restarted.removeMessageBuffer(info, first.editorId, 2);
    expect(await restarted.messageBuffers(info)).toEqual([expect.objectContaining(second)]);
  });
  it("upgrades legacy lists without losing selected paths and isolates scopes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "sealsvn-list-upgrade-"));
    temporary.push(directory);
    const info = { scopePath: directory, workingCopyRoot: directory, repositoryUuid: "fixture", repositoryUrl: "file:///fixture", repositoryRoot: "file:///fixture", revision: 1 };
    const store = new CommitListStore(directory);
    await store.change(info, "add", ["one.txt"]);
    const file = path.join(directory, (await readdir(directory))[0]!);
    await writeFile(file, JSON.stringify({ version: 1, revision: 7, paths: ["one.txt"] }));
    expect(await store.read(info)).toEqual({ revision: 7, paths: ["one.txt"], message: "" });
    expect(await store.updateMessage(info, 7, "中文\nSecond line")).toMatchObject({ conflict: false, revision: 8, paths: ["one.txt"] });
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ version: 2, message: "中文\nSecond line" });
    expect(await store.read({ ...info, scopePath: path.join(directory, "sub") })).toEqual({ revision: 0, paths: [], message: "" });
    await expect(store.updateMessage(info, 8, "bad\0text")).rejects.toThrow(/NUL/u);
    expect((await store.read(info)).revision).toBe(8);
  });
});
