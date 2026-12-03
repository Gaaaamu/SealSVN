import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveExplorerTarget } from "../../server/src/file-explorer.js";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-explorer-"));
  roots.push(root);
  const scopePath = path.join(root, "copy");
  await mkdir(scopePath);
  return { root, info: { scopePath, workingCopyRoot: scopePath, repositoryRoot: "file:///repo", repositoryUrl: "file:///repo/trunk", repositoryUuid: "fixture", revision: 1 } satisfies WorkingCopyInfo };
}

describe("local File Explorer targets", () => {
  it("selects exact files, opens folders and resolves missing descendants to the nearest existing folder", async () => {
    const { info } = await fixture();
    const folder = path.join(info.scopePath, "中文, folder");
    const file = path.join(folder, "a,@ & (b).txt");
    await mkdir(folder); await writeFile(file, "test");
    expect(await resolveExplorerTarget(info, file)).toEqual({ path: file, select: true, usedParent: false });
    expect(await resolveExplorerTarget(info, "中文, folder")).toEqual({ path: folder, select: false, usedParent: false });
    expect(await resolveExplorerTarget(info, "中文, folder/new/nested.txt")).toEqual({ path: folder, select: false, usedParent: true });
    expect(await resolveExplorerTarget(info, ".")).toEqual({ path: info.scopePath, select: false, usedParent: false });
  });

  it("rejects paths outside the scope, SVN administration and junction escapes including missing targets", async () => {
    const { root, info } = await fixture();
    await mkdir(path.join(info.scopePath, ".svn"));
    await mkdir(path.join(root, "outside"));
    await symlink(path.join(root, "outside"), path.join(info.scopePath, "link"), "junction");
    await symlink(path.join(info.scopePath, ".svn"), path.join(info.scopePath, "admin-link"), "junction");
    for (const target of ["../outside", root, ".svn/wc.db", "link/new.txt", "admin-link", "bad\nname", "file:stream"]) {
      await expect(resolveExplorerTarget(info, target), target).rejects.toThrow();
    }
    await expect(resolveExplorerTarget({ ...info, scopePath: path.join(info.scopePath, "gone") }, ".")).rejects.toThrow();
  });

  it("requires the authenticated scoped HTTP request while allowing read-only sessions and rejects changed copy identity", async () => {
    const { info } = await fixture();
    const liveInfo = { ...info };
    const service = { info: async () => liveInfo, checkoutBaseForWorkingCopy: async () => path.dirname(info.scopePath), isWorkingCopyWriteProtected: () => false, clearSession: () => undefined } as unknown as SvnService;
    const reveal = vi.fn(async () => undefined);
    const server = new WorkbenchHttpServer(service, info.scopePath, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, reveal);
    try {
      const opened = new URL((await server.open(info.scopePath, true)).url);
      const headers = { Authorization: `Bearer ${decodeURIComponent(opened.hash.slice(7))}`, Origin: opened.origin, "Content-Type": "application/json" };
      const post = (target: string, requestHeaders = headers) => fetch(`${opened.origin}/api/reveal-path`, { method: "POST", headers: requestHeaders, body: JSON.stringify({ path: target }) });
      expect((await post(".", { ...headers, Authorization: "Bearer wrong" })).status).toBe(401);
      expect((await post("../")).ok).toBe(false);
      expect(reveal).not.toHaveBeenCalled();
      const result = await post(".");
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ path: info.scopePath, select: false, usedParent: false });
      expect(reveal).toHaveBeenCalledTimes(1);
      liveInfo.repositoryUuid = "changed";
      expect((await post(".")).ok).toBe(false);
      expect(reveal).toHaveBeenCalledTimes(1);
    } finally { await server.close(); }
  });
});
