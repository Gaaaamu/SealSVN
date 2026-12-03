import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import packageLock from "../../package-lock.json" with { type: "json" };
import packageMetadata from "../../package.json" with { type: "json" };
import { createMcpServer, createMcpShutdown, registerMcpShutdownHandlers } from "../../server/src/mcp.js";
import { SvnService } from "../../server/src/svn-service.js";
import { createAgentCatalog, MCP_INSTRUCTIONS } from "../../server/src/agent-tools.js";
import { createWorkbenchRuntime } from "../../server/src/workbench-bootstrap.js";
import { CommitPreparationService } from "../../server/src/commit-preparation.js";
import uiPackageLock from "../../ui/package-lock.json" with { type: "json" };
import uiPackageMetadata from "../../ui/package.json" with { type: "json" };

const openConnections: Array<{ client: Client; closeServer: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(openConnections.splice(0).map(async ({ client, closeServer }) => {
    await client.close();
    await closeServer();
  }));
});

const AGENT_TOOL_ALLOWLIST = [
  "blame",
  "capabilities",
  "commit_diff",
  "commit_list",
  "commit_list_add",
  "commit_list_remove",
  "commit_message_set",
  "commit_summary",
  "conflict_inspect",
  "conflict_list",
  "diff",
  "health",
  "log",
  "open_checkout",
  "open_workbench",
  "patch_export",
  "properties",
  "remote_status",
  "repository_file",
  "repository_list",
  "status",
  "svn_add_exact",
] as const;

const BROWSER_WRITE_NAMES = [
  "checkout",
  "update",
  "switch",
  "relocate",
  "add",
  "delete",
  "move",
  "rename",
  "commit",
  "lock",
  "unlock",
  "cleanup",
  "conflict-edit",
  "resolve",
  "revert",
  "ignore",
  "branch",
  "tag",
  "merge",
  "property-set",
  "property-delete",
  "patch-apply",
] as const;

const LOCAL_SIDE_EFFECT_TOOLS = new Set(["open_checkout", "open_workbench", "commit_list_add", "commit_list_remove", "commit_message_set", "svn_add_exact"]);

async function connectedClient(): Promise<Client> {
  const server = createMcpServer();
  const client = new Client({ name: "svn-tree-workbench-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  openConnections.push({ client, closeServer: () => server.close() });
  return client;
}

describe("MCP preparation and execution boundary", () => {
  it("keeps every published product version aligned with the root package", async () => {
    expect(packageLock.version).toBe(packageMetadata.version);
    expect(packageLock.packages[""].version).toBe(packageMetadata.version);

    const client = await connectedClient();
    expect(client.getServerVersion()).toEqual({
      name: packageMetadata.name,
      version: packageMetadata.version,
    });
    expect(client.getInstructions()).toBe(MCP_INSTRUCTIONS);

    expect(uiPackageMetadata).toMatchObject({
      private: true,
      version: "0.0.0",
    });
    expect(uiPackageLock.version).toBe("0.0.0");
    expect(uiPackageLock.packages[""].version).toBe("0.0.0");
  });

  it("publishes the exact Agent allowlist with truthful local-side-effect annotations", async () => {
    const client = await connectedClient();
    const listed = await client.listTools();
    const toolNames = listed.tools.map((tool) => tool.name).sort();

    expect(toolNames).toEqual([...AGENT_TOOL_ALLOWLIST]);
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!LOCAL_SIDE_EFFECT_TOOLS.has(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
    expect(toolNames.filter((name) => BROWSER_WRITE_NAMES.includes(name as typeof BROWSER_WRITE_NAMES[number])))
      .toEqual([]);
  });

  it("keeps the capabilities response aligned with the protocol-level registration", async () => {
    const client = await connectedClient();
    const listed = await client.listTools();
    const result = await client.callTool({ name: "capabilities", arguments: {} });
    const structured = result.structuredContent as {
      data?: {
        agentTools?: string[];
        browserConfirmedWrites?: string[];
      };
    } | undefined;

    expect([...(structured?.data?.agentTools ?? [])].sort()).toEqual(
      listed.tools.map((tool) => tool.name).sort(),
    );
    expect(structured?.data?.browserConfirmedWrites).toEqual([...BROWSER_WRITE_NAMES]);
    const writeAttempt = await client.callTool({ name: "commit", arguments: {} });
    expect(writeAttempt).toMatchObject({
      isError: true,
      content: [expect.objectContaining({ type: "text", text: expect.stringMatching(/not found/i) })],
    });
  });

  it("propagates fail-closed diff resource errors through the MCP tool result", async () => {
    const diff = vi.spyOn(SvnService.prototype, "diff")
      .mockRejectedValueOnce(new Error("SVN diff output exceeded the safety limit."));
    try {
      const client = await connectedClient();
      const result = await client.callTool({
        name: "diff",
        arguments: { path: "C:\\isolated-wc", filePath: "large.txt" },
      });

      expect(result).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            type: "text",
            text: expect.stringMatching(/SVN diff output exceeded the safety limit/u),
          }),
        ],
      });
    } finally {
      diff.mockRestore();
    }
  });

  it("propagates fail-closed log resource errors through the MCP tool result", async () => {
    const log = vi.spyOn(SvnService.prototype, "log")
      .mockRejectedValueOnce(new Error("SVN log changed-path count exceeded the safety limit (20000 paths)."));
    try {
      const client = await connectedClient();
      const result = await client.callTool({
        name: "log",
        arguments: { path: "C:\\isolated-wc", limit: 100 },
      });

      expect(result).toMatchObject({
        isError: true,
        content: [
          expect.objectContaining({
            type: "text",
            text: expect.stringMatching(/SVN log changed-path count exceeded the safety limit/u),
          }),
        ],
      });
    } finally {
      log.mockRestore();
    }
  });

  it("returns a compact, filterable status instead of the full list and tree", async () => {
    const statusItem = (path: string, itemStatus: string) => ({
      path, absolutePath: `C:\\isolated-wc\\${path}`, name: path, itemStatus, propertyStatus: "none",
      isVersioned: itemStatus !== "unversioned", isDirectory: false, treeConflicted: false,
    });
    const status = vi.spyOn(SvnService.prototype, "status").mockResolvedValue({
      info: { scopePath: "C:\\isolated-wc", workingCopyRoot: "C:\\isolated-wc", repositoryRoot: "svn://r", repositoryUrl: "svn://r", repositoryUuid: "u", revision: 1 },
      generatedAt: "2026-12-03T00:00:00.000Z",
      hash: "h",
      items: [
        ...Array.from({ length: 500 }, (_, index) => statusItem(`Assets/a${String(index).padStart(3, "0")}.png`, "unversioned")),
        statusItem("Source/main.cs", "modified"),
      ],
    });
    try {
      const client = await connectedClient();
      const listed = await client.listTools();
      expect(Object.keys(listed.tools.find((tool) => tool.name === "status")?.inputSchema.properties ?? {}).sort())
        .toEqual(["limit", "offset", "path", "statuses", "under"]);

      const summary = (await client.callTool({ name: "status", arguments: { path: "C:\\isolated-wc" } })).structuredContent as { data: Record<string, unknown> };
      expect(summary.data).toMatchObject({ totalCount: 501, counts: { unversioned: 500, modified: 1 }, nextOffset: 100 });
      expect(summary.data.items).toHaveLength(100);
      expect(summary.data).not.toHaveProperty("tree");

      const filtered = (await client.callTool({ name: "status", arguments: { path: "C:\\isolated-wc", under: "Source" } })).structuredContent as { data: Record<string, unknown> };
      expect(filtered.data).toMatchObject({ matchedCount: 1, items: [{ path: "Source/main.cs", status: "modified" }] });
      expect(filtered.data).not.toHaveProperty("nextOffset");
    } finally {
      status.mockRestore();
    }
  });
});

describe("MCP stdio lifecycle", () => {
  it("passes cancellation to the actual shared Diff handler and waits for it to settle", async () => {
    const info = vi.spyOn(CommitPreparationService.prototype, "info").mockResolvedValue({
      scopePath: "C:\\isolated", workingCopyRoot: "C:\\isolated", repositoryRoot: "file:///isolated",
      repositoryUrl: "file:///isolated", repositoryUuid: "isolated", revision: 1,
    });
    let received: AbortSignal | undefined;
    const diffs = vi.spyOn(CommitPreparationService.prototype, "diffs").mockImplementation(async (_info, _revision, _paths, signal) => {
      received = signal;
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("Diff cancelled after cleanup")), { once: true }));
    });
    const controller = new AbortController();
    try {
      const catalog = createAgentCatalog(createWorkbenchRuntime());
      const pending = catalog.call("commit_diff", { path: "C:\\isolated", expectedRevision: 1, paths: ["one.txt"] }, controller.signal);
      await vi.waitFor(() => expect(received).toBe(controller.signal));
      controller.abort();
      expect(await pending).toMatchObject({ isError: true, content: [{ text: "Diff cancelled after cleanup" }] });
    } finally { info.mockRestore(); diffs.mockRestore(); }
  });

  it("closes the loopback server once when stdio closes", async () => {
    const registered = new Map<string, () => void>();
    const stdin = { once: vi.fn((event: string, listener: () => void) => registered.set(`stdin:${event}`, listener)) };
    const lifecycle = { once: vi.fn((event: string, listener: () => void) => registered.set(`process:${event}`, listener)) };
    const closeHttpServer = vi.fn(async () => undefined);
    const closeServer = vi.fn(async () => undefined);
    const shutdown = createMcpShutdown(closeHttpServer, closeServer);

    registerMcpShutdownHandlers(stdin, lifecycle, shutdown);
    expect([...registered.keys()].sort()).toEqual(["process:SIGINT", "process:SIGTERM", "stdin:close", "stdin:end"]);

    registered.get("stdin:end")?.();
    registered.get("stdin:close")?.();
    registered.get("process:SIGTERM")?.();
    await shutdown();

    expect(closeHttpServer).toHaveBeenCalledTimes(1);
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(closeHttpServer).toHaveBeenCalledBefore(closeServer);
  });
});
