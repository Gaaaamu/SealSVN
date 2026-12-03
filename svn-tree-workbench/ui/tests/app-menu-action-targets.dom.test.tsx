import { screen, waitFor, within } from "@testing-library/preact";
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

function workingCopyNetwork(onPreview?: (request: unknown, attempt: number) => Response, onExecute?: () => Response) {
  const requests: string[] = [];
  const previewRequests: unknown[] = [];
  const network = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(typeof input === "string" ? input : input.toString(), window.location.origin).pathname;
    requests.push(pathname);
    if (pathname === "/api/operation/execute" && onExecute) return onExecute();
    if (pathname === "/api/refresh-overview") return json({
      local: { state: "complete", snapshot },
      repository: { state: "complete", snapshot: { info: snapshot.info, generatedAt: snapshot.generatedAt, includeExternals: false, hasRemoteChanges: false, groups: [] }, issues: [] },
      conflicts: { state: "complete", generatedAt: snapshot.generatedAt, conflicts: [], issues: [] },
    });
    if (pathname === "/api/operation/preview") {
      previewRequests.push(JSON.parse(String(init?.body ?? "{}")));
      if (onPreview) return onPreview(previewRequests.at(-1), previewRequests.length);
      return json({
        previewId: "rename-preview",
        kind: "rename",
        expiresAt: "2026-09-01T01:00:00.000Z",
        title: "重命名版本控制路径",
        description: "在当前父目录中重命名一个版本控制路径。",
        paths: ["Src/report.final.txt"],
        details: [],
        warnings: [],
      });
    }
    if (pathname === "/api/session") {
      return json({
        sessionId: "menu-target-session",
        workingCopyId: "menu-target-working-copy",
        mode: "working-copy",
        basePath: "D:\\fixture",
        readOnly: false,
        info: snapshot.info,
        createdAt: "2026-09-01T00:00:00.000Z",
      });
    }
    if (pathname === "/api/svn-environment") {
      return json({
        status: "ready",
        checkedAt: "2026-09-01T00:00:00.000Z",
        svnExecutable: "C:\\Tools\\svn.exe",
        svnVersion: "1.14.5",
        clients: [],
        packageManagers: ["winget"],
      });
    }
    if (pathname === "/api/preferences") return json({});
    if (pathname === "/api/credentials") return json({ configured: false });
    if (pathname === "/api/jobs/active") return json([]);
    if (pathname === "/api/working-copies") return json({ entries: [] });
    if (pathname === "/api/automation") return json({ profiles: [] });
    if (pathname === "/api/status") return json(snapshot);
    if (pathname === "/api/commit-list") return json({ revision: 0, paths: [], message: "" });
    if (pathname === "/api/commit-list/message-buffers") return json([]);
    if (pathname === "/api/log") return json({ entries: [] });
    if (pathname === "/api/file-icons") return json({ icons: {} });
    if (pathname === "/api/conflicts") {
      return json({
        generatedAt: "2026-09-01T00:00:00.000Z",
        state: "complete",
        conflicts: [],
        issues: [],
      });
    }
    throw new Error(`Unexpected application request: ${pathname}`);
  });
  return { network, requests, previewRequests };
}

async function renderApp(onPreview?: (request: unknown, attempt: number) => Response, onExecute?: () => Response) {
  const user = userEvent.setup();
  writeSessionToken("menu-target-token");
  const { network, previewRequests, requests } = workingCopyNetwork(onPreview, onExecute);
  renderWorkbench(() => <App />, { api: {}, session: {}, network });
  await screen.findByText("工作副本变更");
  const restArea = screen.getByTestId("changes-rest-area");
  return { user, restArea, previewRequests, requests };
}

async function openWorkingCopyMenu(user: ReturnType<typeof userEvent.setup>, item: string, menu = "工作副本") {
  await user.click(screen.getByRole("button", { name: menu }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

function sourceInput(): HTMLInputElement {
  return screen.getByPlaceholderText("relative/path/to/file.ext") as HTMLInputElement;
}

function newNameInput(): HTMLInputElement {
  return screen.getByPlaceholderText("renamed-file.ext") as HTMLInputElement;
}

// UX-12: the application menu acts on the Local Changes selection instead of
// asking for the same targets again, and falls back to the path form only when
// that view has nothing selected.
describe("application menu action targets", () => {
  it("returns an execution-request failure to its form without losing entered parameters", async () => {
    const { user, restArea, previewRequests } = await renderApp(undefined,
      () => new Response(JSON.stringify({ error: "Working copy is busy" }), { status: 409 }));
    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await openWorkingCopyMenu(user, "重命名路径…");
    await waitFor(() => expect(document.activeElement).toBe(newNameInput()));
    await user.clear(newNameInput());
    await user.type(newNameInput(), "kept.txt");
    await user.click(screen.getByRole("button", { name: "下一步" }));
    const confirmation = document.querySelector(".operation-confirm")!;
    await waitFor(() => expect(confirmation).toBeTruthy());
    await user.click(within(confirmation as HTMLElement).getByRole("button", { name: "重命名版本控制路径", exact: true }));
    const form = await screen.findByRole("dialog", { name: "重命名版本控制路径" });
    expect((await within(form).findByRole("alert")).textContent).toContain("Working copy is busy");
    expect(newNameInput().value).toBe("kept.txt");
    expect(document.querySelector(".global-feedback")).toBeNull();
    await user.click(within(form).getByRole("button", { name: "下一步" }));
    await waitFor(() => expect(previewRequests).toHaveLength(2));
    expect(previewRequests[1]).toEqual({ kind: "rename", source: modified.path, name: "kept.txt" });
  });
  it("opens Rename on the selected path", async () => {
    const { user, restArea, previewRequests } = await renderApp();

    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await openWorkingCopyMenu(user, "重命名路径…");

    await waitFor(() => expect(sourceInput().value).toBe("Src/report.final.txt"));
    const field = newNameInput();
    expect(field.value).toBe("report.final.txt");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, "report.final".length]);

    // The reviewed draft carries that exact source to the server request.
    await user.clear(field);
    await user.type(field, "renamed.txt");
    await user.click(screen.getByRole("button", { name: "下一步" }));

    await waitFor(() => expect(previewRequests).toEqual([
      { kind: "rename", source: "Src/report.final.txt", name: "renamed.txt" },
    ]));
    const confirmation = await screen.findByRole("dialog", { name: "重命名版本控制路径" });
    expect(within(confirmation).getByText("Src/report.final.txt")).toBeTruthy();
  });

  it("opens Delete on the selected paths", async () => {
    const { user, restArea } = await renderApp();

    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await openWorkingCopyMenu(user, "删除路径…");

    const dialog = await screen.findByRole("dialog", { name: "从 SVN 删除" });
    expect((within(dialog).getByRole("textbox") as HTMLTextAreaElement).value).toBe("Src/report.final.txt");
  });

  it("keeps the empty target form when nothing is selected", async () => {
    const { user } = await renderApp();

    await openWorkingCopyMenu(user, "删除路径…");

    const dialog = await screen.findByRole("dialog", { name: "从 SVN 删除" });
    expect((within(dialog).getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("ignores the selection once the view is left", async () => {
    const { user, restArea } = await renderApp();

    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await user.click(screen.getByRole("button", { name: "修订日志" }));
    await screen.findByRole("button", { name: /本地变更/ });
    await openWorkingCopyMenu(user, "重命名路径…");

    await screen.findByRole("dialog", { name: "重命名版本控制路径" });
    expect(sourceInput().value).toBe("");
    expect(newNameInput().value).toBe("");
  });

  it("keeps a rejected lock preview and its diagnostic inside the form, then retries the same input", async () => {
    const diagnostic = "Already locked in the repository: Src/report.final.txt (another-user)";
    const { user, restArea, previewRequests, requests } = await renderApp((_request, attempt) => attempt === 1
      ? new Response(JSON.stringify({ error: diagnostic, code: "SVN_LOCK_ALREADY_HELD", args: { owners: "another-user" }, fallback: diagnostic }), { status: 409 })
      : json({ previewId: "lock-preview", kind: "lock", title: "Confirm SVN Lock", description: "", paths: [modified.path], details: [], warnings: [] }));
    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await openWorkingCopyMenu(user, "锁定文件…", "仓库");
    const dialog = await screen.findByRole("dialog", { name: "锁定文件" });
    const message = within(dialog).getByPlaceholderText("说明该文件为何需要独占锁");
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByPlaceholderText("relative/path/to/file.ext")));
    await user.type(message, "准备修改资产");
    expect((message as HTMLTextAreaElement).value).toBe("准备修改资产");
    await user.click(within(dialog).getByRole("button", { name: "下一步" }));
    const failure = await within(dialog).findByRole("alert");
    expect(failure.textContent).toContain(diagnostic);
    expect(failure.textContent).toContain("文件已被 another-user 锁定。");
    expect((message as HTMLTextAreaElement).value).toBe("准备修改资产");
    expect((within(dialog).getByPlaceholderText("relative/path/to/file.ext") as HTMLTextAreaElement).value).toBe(modified.path);
    await user.click(within(dialog).getByRole("button", { name: "下一步" }));
    await waitFor(() => expect(document.querySelector(".operation-confirm")).toBeTruthy());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(previewRequests).toEqual(Array(2).fill({ kind: "lock", paths: [modified.path], message: "准备修改资产" }));
    expect(requests).not.toContain("/api/operation/execute");
  });

  it("clears a failed lock preview when cancelled and does not leak it into another operation", async () => {
    const { user, restArea } = await renderApp(() => new Response(JSON.stringify({ error: "Repository connection failed" }), { status: 500 }));
    await user.click(within(restArea).getByRole("button", { name: "report.final.txt" }));
    await openWorkingCopyMenu(user, "锁定文件…", "仓库");
    const dialog = await screen.findByRole("dialog", { name: "锁定文件" });
    await user.click(within(dialog).getByRole("button", { name: "下一步" }));
    await within(dialog).findByRole("alert");
    await user.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await openWorkingCopyMenu(user, "解锁文件…", "仓库");
    await screen.findByRole("dialog", { name: "解锁文件" });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
