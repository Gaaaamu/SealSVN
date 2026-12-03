import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { bridgePath, connectSharedRuntime, runtimeEndpoint, SharedRuntimeClient } from "../../server/src/runtime-client.js";
import { RUNTIME_PROTOCOL, RUNTIME_VERSION } from "../../server/src/runtime-protocol.js";
import { createIsolatedSvnFixture } from "../support/isolated-svn-fixture.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const runFile = promisify(execFile);
const root = path.resolve(".");
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function data<T>(result: CallToolResult): T {
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  return result.structuredContent?.data as T;
}
async function mcp(): Promise<Client> {
  const client = new Client({ name: "shared-runtime-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve("server/dist/mcp.mjs")], cwd: root,
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}
async function gui(scope: string): Promise<{ child: ChildProcessWithoutNullStreams; url: URL; token: string }> {
  const child = spawn(process.execPath, [path.resolve("server/dist/standalone.mjs"), "--standalone", scope, "--parent-stdio"], {
    env: process.env, shell: false, windowsHide: true, stdio: "pipe",
  });
  const url = await new Promise<URL>((resolveUrl, reject) => {
    const lines = createInterface({ input: child.stdout });
    let diagnostic = "";
    child.stderr.on("data", (chunk) => { diagnostic += String(chunk); });
    const timer = setTimeout(() => reject(new Error(`GUI adapter startup timed out: ${diagnostic}`)), 20_000);
    lines.on("line", (line) => {
      if (line.startsWith("WORKBENCH_URL=")) { clearTimeout(timer); resolveUrl(new URL(line.slice(14))); }
    });
    child.once("exit", () => { clearTimeout(timer); lines.close(); reject(new Error(`GUI adapter exited: ${diagnostic}`)); });
  });
  return { child, url, token: new URLSearchParams(url.hash.slice(1)).get("token")! };
}
async function cli(args: string[]) {
  const result = await runFile(process.execPath, [path.resolve("server/dist/cli.mjs"), ...args], {
    env: process.env, shell: false, windowsHide: true, timeout: 20_000,
  });
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as { ok: boolean; runtime: { pid: number; generation: string }; result: Record<string, unknown> };
}

describe.skipIf(!areSvnToolsAvailable([svn, svnadmin]))("shared runtime process boundary", () => {
  it("joins two real MCP adapters, the GUI adapter and CLI, retaining the human draft and read-only isolation", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-shared-runtime-", seedFiles: { "one.txt": "before\n" } });
    await writeFile(path.join(fixture.workingCopy, "one.txt"), "after\n");
    const [first, second, desktop] = await Promise.all([mcp(), mcp(), gui(fixture.workingCopy)]);
    let backendPid = 0;
    const lease = new AbortController();
    try {
      const [firstCaps, secondCaps, cliState] = await Promise.all([
        first.callTool({ name: "capabilities", arguments: {} }), second.callTool({ name: "capabilities", arguments: {} }), cli(["runtime"]),
      ]);
      const firstRuntime = data<{ architecture: { runtime: { pid: number; generation: string } } }>(firstCaps as CallToolResult).architecture.runtime;
      const secondRuntime = data<{ architecture: { runtime: { pid: number; generation: string } } }>(secondCaps as CallToolResult).architecture.runtime;
      backendPid = firstRuntime.pid;
      expect(secondRuntime).toMatchObject(firstRuntime);
      expect(cliState.runtime).toMatchObject(firstRuntime);
      expect(cliState.result.clients).toBe(4);
      const headers = { Authorization: `Bearer ${desktop.token}`, Origin: desktop.url.origin, "Content-Type": "application/json" };
      expect((await (await fetch(`${desktop.url.origin}/api/session`, { headers })).json()).readOnly).toBe(false);
      const empty = data<{ revision: number }>(await first.callTool({ name: "commit_list", arguments: { path: fixture.workingCopy } }) as CallToolResult);
      const saved = await (await fetch(`${desktop.url.origin}/api/commit-list/message`, {
        method: "POST", headers, body: JSON.stringify({ expectedRevision: empty.revision, message: "人工说明\n保留" }),
      })).json() as { revision: number };
      const staged = data<{ revision: number; message: string; paths: string[] }>(await second.callTool({
        name: "commit_list_add", arguments: { path: fixture.workingCopy, paths: ["one.txt"] },
      }) as CallToolResult);
      expect(staged).toMatchObject({ message: "人工说明\n保留", paths: ["one.txt"] });
      expect(staged.revision).toBeGreaterThan(saved.revision);
      const conflict = data<{ conflict: boolean; message: string }>(await first.callTool({
        name: "commit_message_set", arguments: { path: fixture.workingCopy, expectedRevision: saved.revision, message: "stale" },
      }) as CallToolResult);
      expect(conflict).toMatchObject({ conflict: true, message: "人工说明\n保留" });
      const browser = data<{ url: string; readOnly: boolean }>(await first.callTool({
        name: "open_workbench", arguments: { path: fixture.workingCopy, readOnly: false },
      }) as CallToolResult);
      expect(browser.readOnly).toBe(true);
      const browserUrl = new URL(browser.url);
      expect(browserUrl.origin).toBe(desktop.url.origin);
      const browserHeaders = { ...headers, Authorization: `Bearer ${new URLSearchParams(browserUrl.hash.slice(1)).get("token")}` };
      const holding = await fetch(`${browserUrl.origin}/api/runtime/lease`, { headers: browserHeaders, signal: lease.signal });
      expect(holding.ok).toBe(true);
      const denied = await fetch(`${browserUrl.origin}/api/commit-list/message`, {
        method: "POST", headers: browserHeaders, body: JSON.stringify({ expectedRevision: staged.revision, message: "forbidden" }),
      });
      expect(denied.ok).toBe(false);
      const readOnly = await connectSharedRuntime({ readOnly: true });
      try {
        await expect(readOnly.request("tools/call", { name: "commit_list_add", arguments: { path: fixture.workingCopy, paths: ["one.txt"] } }))
          .rejects.toMatchObject({ code: "READ_ONLY" });
        await expect(readOnly.request("gui/open", { mode: "open", path: fixture.workingCopy, readOnly: false }))
          .rejects.toMatchObject({ code: "CAPABILITY_DENIED" });
      } finally { await readOnly.close(); }
      const desktopClosed = once(desktop.child, "exit");
      desktop.child.stdin.end();
      expect((await desktopClosed)[0]).toBe(0);
      await first.close();
      expect(data<{ paths: string[] }>(await second.callTool({ name: "commit_list", arguments: { path: fixture.workingCopy } }) as CallToolResult).paths).toEqual(["one.txt"]);
      expect(alive(backendPid)).toBe(true);
      // A connected browser also keeps the backend alive after both MCP hosts leave.
      await second.close();
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_800));
      expect(alive(backendPid)).toBe(true);
      lease.abort();
      await vi.waitFor(() => expect(alive(backendPid)).toBe(false), { timeout: 8_000, interval: 100 });
      await expect(fetch(`${desktop.url.origin}/healthz`)).rejects.toThrow();
    } finally {
      lease.abort();
      desktop.child.stdin.end();
      await Promise.all([first.close(), second.close()]);
      if (backendPid) await vi.waitFor(() => expect(alive(backendPid)).toBe(false), { timeout: 35_000, interval: 100 });
      await fixture.cleanup();
    }
  }, 90_000);

  it("rejects incompatible versions and policy changes without starting a second backend, then restarts cleanly after exit", async () => {
    const owner = await connectSharedRuntime();
    const original = owner.identity;
    const endpoint = await runtimeEndpoint();
    try {
      for (const params of [
        { protocol: RUNTIME_PROTOCOL + 1, version: RUNTIME_VERSION, policy: endpoint.policy },
        { protocol: RUNTIME_PROTOCOL, version: "incompatible", policy: endpoint.policy },
        { protocol: RUNTIME_PROTOCOL, version: RUNTIME_VERSION, policy: "different" },
      ]) {
        const bridge = spawn(bridgePath, ["--client", endpoint.name], { shell: false, windowsHide: true, stdio: "pipe" });
        const client = new SharedRuntimeClient(bridge);
        try { await expect(client.request("hello", { ...params, kind: "agent", readOnly: false })).rejects.toMatchObject({ code: "RUNTIME_INCOMPATIBLE" }); }
        finally { await client.close(); }
        expect((await owner.request<{ pid: number }>("runtime/info")).pid).toBe(original.pid);
      }
    } finally { await owner.close(); }
    await vi.waitFor(() => expect(alive(original.pid)).toBe(false), { timeout: 8_000 });
    const fresh = await connectSharedRuntime();
    expect(fresh.identity.generation).not.toBe(original.generation);
    const nextPid = fresh.identity.pid;
    await fresh.close();
    await vi.waitFor(() => expect(alive(nextPid)).toBe(false), { timeout: 8_000 });
  }, 45_000);

  it("keeps an already confirmed SVN commit running after its only GUI adapter crashes", async () => {
    const fixture = await createIsolatedSvnFixture({ prefix: "sealsvn-runtime-job-", seedFiles: { "one.txt": "before\n" } });
    await writeFile(path.join(fixture.workingCopy, "one.txt"), "committed after GUI exit\n");
    await writeFile(path.join(fixture.repositoryPath, "hooks/pre-commit.bat"),
      '@echo off\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 4"\r\nexit /b 0\r\n');
    const desktop = await gui(fixture.workingCopy);
    const observer = await connectSharedRuntime();
    const pid = observer.identity.pid;
    try {
      const headers = { Authorization: `Bearer ${desktop.token}`, Origin: desktop.url.origin, "Content-Type": "application/json" };
      const post = async (route: string, body: unknown) => {
        const response = await fetch(`${desktop.url.origin}/api/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
        const result = await response.json() as Record<string, unknown>;
        expect(response.ok, JSON.stringify(result)).toBe(true);
        return result;
      };
      await post("commit-list/change", { mode: "add", paths: ["one.txt"] });
      const preview = await post("commit/preview", { paths: ["one.txt"], message: "Confirmed runtime lifetime test" });
      await post("commit/execute", { previewId: preview.previewId });
      await observer.close();
      const desktopClosed = once(desktop.child, "exit");
      desktop.child.kill(); // Fault injection targets only this test's disposable GUI adapter.
      await desktopClosed;
      await new Promise((resolveWait) => setTimeout(resolveWait, 2_000));
      expect(alive(pid)).toBe(true);
      await vi.waitFor(async () => expect((await fixture.remoteCat("one.txt")).toString("utf8")).toBe("committed after GUI exit\n"), { timeout: 12_000, interval: 200 });
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 8_000, interval: 100 });
    } finally {
      desktop.child.stdin.end();
      await observer.close();
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 20_000, interval: 100 });
      await fixture.cleanup();
    }
  }, 60_000);
});
