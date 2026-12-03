import { screen, waitFor } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { writeSessionToken } from "../src/api";
import { App } from "../src/App";
import type { StatusItem, StatusSnapshot } from "../src/types";
import { renderWorkbench } from "./render-workbench";

function status(path: string, itemStatus = "modified", isVersioned = true, isDirectory = false): StatusItem {
  return {
    path,
    absolutePath: `D:\\fixture\\${path}`,
    name: path.split("/").at(-1) ?? path,
    itemStatus,
    propertyStatus: "none",
    isVersioned,
    isDirectory,
    treeConflicted: false,
  };
}

const modified = status("Src/report.final.txt", "modified", true);
const unversioned = status("new.txt", "unversioned", false);

const snapshot: StatusSnapshot = {
  info: {
    scopePath: "D:\\fixture",
    workingCopyRoot: "D:\\fixture",
    repositoryRoot: "https://example.test/svn/repo",
    repositoryUrl: "https://example.test/svn/repo/trunk",
    repositoryUuid: "11111111-1111-4111-8111-111111111111",
    revision: 1,
  },
  generatedAt: "2026-09-01T00:00:00.000Z",
  hash: "status-hash-1",
  items: [modified, unversioned],
  tree: [
    {
      id: "Src",
      name: "Src",
      path: "Src",
      kind: "directory",
      children: [{
        id: modified.path,
        name: "report.final.txt",
        path: modified.path,
        kind: "file",
        status: modified,
        children: [],
        descendantChangeCount: 1,
      }],
      descendantChangeCount: 1,
    },
    {
      id: unversioned.path,
      name: unversioned.name,
      path: unversioned.path,
      kind: "file",
      status: unversioned,
      children: [],
      descendantChangeCount: 1,
    },
  ],
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// The bootstrap may restart once while the session publishes, so every status
// request of one phase gets the same answer.
function workingCopyNetwork(statusResponse: { current: () => Promise<Response> }) {
  const requests: string[] = [];
  const network = vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(typeof input === "string" ? input : input.toString(), window.location.origin).pathname;
    requests.push(pathname);
    if (pathname === "/api/session") {
      return json({
        sessionId: "initial-status-session",
        workingCopyId: "initial-status-working-copy",
        mode: "working-copy",
        basePath: "D:\fixture",
        readOnly: false,
        info: snapshot.info,
        createdAt: "2026-09-01T00:00:00.000Z",
      });
    }
    if (pathname === "/api/svn-environment") {
      return json({
        status: "ready",
        checkedAt: "2026-09-01T00:00:00.000Z",
        svnExecutable: "C:\Tools\svn.exe",
        svnVersion: "1.14.5",
        clients: [],
        packageManagers: ["winget"],
      });
    }
    if (pathname === "/api/status") {
      return statusResponse.current();
    }
    if (pathname === "/api/preferences") return json({});
    if (pathname === "/api/credentials") return json({ configured: false });
    if (pathname === "/api/jobs/active") return json([]);
    if (pathname === "/api/working-copies") return json({ entries: [] });
    if (pathname === "/api/automation") return json({ profiles: [] });
    if (pathname === "/api/commit-list") return json({ revision: 0, paths: [], message: "" });
    if (pathname === "/api/commit-list/message-buffers") return json([]);
    if (pathname === "/api/log") return json({ entries: [] });
    if (pathname === "/api/file-icons") return json({ icons: {} });
    if (pathname === "/api/conflicts") {
      return json({ generatedAt: "2026-09-01T00:00:00.000Z", state: "complete", conflicts: [], issues: [] });
    }
    throw new Error(`Unexpected application request: ${pathname}`);
  });
  return { network, requests };
}

describe("first status read of a working copy", () => {
  it("opens the window before the status read finishes and fills the change list in afterwards", async () => {
    writeSessionToken("initial-status-pending-token");
    const pending = deferred<void>();
    const { network, requests } = workingCopyNetwork({ current: async () => { await pending.promise; return json(snapshot); } });
    renderWorkbench(() => <App />, { api: {}, session: {}, network });

    expect(await screen.findByText("正在读取工作副本状态…")).toBeTruthy();
    expect(screen.getByRole("button", { name: "本地变更" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByText("SealSVN 无法打开")).toBeNull();
    // The conflict inventory starts alongside the status read instead of after it.
    await waitFor(() => expect(requests).toContain("/api/conflicts"));

    pending.resolve();
    expect(await screen.findByText("工作副本变更")).toBeTruthy();
    expect(screen.queryByText("正在读取工作副本状态…")).toBeNull();
  });

  it("shows a failed status read in place and reads again on request", async () => {
    const user = userEvent.setup();
    writeSessionToken("initial-status-failed-token");
    const statusResponse = {
      current: async () => new Response(JSON.stringify({ error: "SVN command timed out after 900000 ms." }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    };
    const { network } = workingCopyNetwork(statusResponse);
    renderWorkbench(() => <App />, { api: {}, session: {}, network });

    expect(await screen.findByText("无法读取工作副本状态。")).toBeTruthy();
    expect(screen.queryByText("SealSVN 无法打开")).toBeNull();
    statusResponse.current = async () => json(snapshot);
    await user.click(screen.getByRole("button", { name: "重试" }));
    expect(await screen.findByText("工作副本变更")).toBeTruthy();
  });
});
