import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, Tool, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import packageMetadata from "../../package.json" with { type: "json" };
import { DEFAULT_AGENT_STATUS_LIMIT, MAX_AGENT_STATUS_LIMIT, summarizeStatusForAgent } from "./agent-status.js";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";
import { createWorkbenchRuntime } from "./workbench-bootstrap.js";

function toolResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    structuredContent: { data },
  };
}

interface AgentTool {
  definition: Tool & { title: string; description: string; annotations: ToolAnnotations };
  schema: z.ZodType;
  call(input: unknown, signal: AbortSignal): Promise<CallToolResult>;
}

export function createAgentCatalog(runtime: ReturnType<typeof createWorkbenchRuntime>, identity?: Record<string, unknown>) {
  const { service, httpServer } = runtime;
  const commitPreparation = httpServer.commitPreparation;
  const tools = new Map<string, AgentTool>();
  function registerTool<Shape extends z.ZodRawShape = Record<string, never>>(
    name: string,
    config: { title: string; description: string; inputSchema?: Shape; annotations: ToolAnnotations },
    callback: (input: z.output<z.ZodObject<Shape>>, context: { signal: AbortSignal }) => Promise<CallToolResult>,
  ): void {
    const schema = z.object(config.inputSchema ?? {} as Shape);
    const inputSchema = z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"];
    tools.set(name, {
      definition: { name, title: config.title, description: config.description, annotations: config.annotations, inputSchema },
      schema,
      call: async (input, signal) => callback(await schema.parseAsync(input ?? {}), { signal }),
    });
  }
  const scopePath = z.string().min(1).describe("Path within an SVN working copy.");

  registerTool(
    "open_workbench",
    {
      title: "Open SealSVN",
      description: "Return a read-only loopback browser URL for an SVN scope. Execution sessions are only issued to the GUI launcher.",
      inputSchema: {
        path: scopePath,
        readOnly: z.boolean().default(false).describe("Compatibility flag. Agent-opened browser sessions are always read-only."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path }) => {
      const opened = await httpServer.open(path, true);
      const info = opened.session.info;
      if (!info) throw new Error("Working-copy session did not return SVN info.");
      return toolResult({
        url: opened.url,
        scopePath: info.scopePath,
        workingCopyRoot: info.workingCopyRoot,
        readOnly: opened.session.readOnly,
        instruction: "This URL is read-only. Open the desktop App to review and execute SVN writes.",
      });
    },
  );

  registerTool(
    "capabilities",
    {
      title: "Describe SealSVN Capabilities",
      description: "Describe the host-neutral SVN service, Agent-readable tools, and browser-confirmed write operations.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => toolResult({
      architecture: {
        core: "Host-neutral local SVN service",
        currentHosts: ["desktop GUI", "standalone local browser", "CLI", "STDIO MCP"],
        ...(identity ? { runtime: identity } : {}),
        extensionBoundary: "Additional hosts can call the same session HTTP API or wrap the service layer.",
      },
      agentTools: [
        "capabilities",
        "health",
        "status",
        "remote_status",
        "log",
        "diff",
        "conflict_list",
        "conflict_inspect",
        "repository_list",
        "repository_file",
        "blame",
        "properties",
        "patch_export",
        "commit_list",
        "commit_list_add",
        "commit_list_remove",
        "commit_message_set",
        "commit_summary",
        "commit_diff",
        "svn_add_exact",
        "open_workbench",
        "open_checkout",
      ],
      browserConfirmedWrites: [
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
      ],
    }),
  );

  registerTool(
    "open_checkout",
    {
      title: "Open SVN Checkout",
      description: "Open a loopback-only checkout launcher rooted at an existing local base directory. The Agent cannot execute checkout.",
      inputSchema: { basePath: z.string().min(1).describe("Existing local directory that will contain the new working copy.") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ basePath }) => {
      const opened = await httpServer.openLauncher(basePath, true);
      return toolResult({
        url: opened.url,
        basePath: opened.session.basePath,
        readOnly: true,
        instruction: "This launcher is read-only. Open the desktop App to review and execute checkout.",
      });
    },
  );

  registerTool(
    "health",
    {
      title: "Check SealSVN",
      description: "Check the local svn.exe command-line client used by SealSVN.",
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => toolResult(await service.health()),
  );

  registerTool(
    "status",
    {
      title: "Read SVN Status",
      description: "Read local working-copy changes as a compact summary: counts by status, changed folders one level below `under` with their change counts, and one page of items in path order. Narrow with under (a folder or file, relative to path) and statuses; page with offset/limit until nextOffset is absent. Recheck hash between pages: a different hash means the status changed.",
      inputSchema: {
        path: scopePath,
        under: z.string().default("").describe("Only items at or below this folder or file, relative to path (absolute paths inside path also work). Empty means all of path."),
        statuses: z.array(z.string().min(1)).max(20).optional().describe("Only items with one of these statuses, e.g. modified, added, deleted, unversioned, missing, conflicted."),
        offset: z.number().int().min(0).default(0).describe("Index of the first item to return among the matching items."),
        limit: z.number().int().min(0).max(MAX_AGENT_STATUS_LIMIT).default(DEFAULT_AGENT_STATUS_LIMIT).describe("Items per page. 0 returns only the summary."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, ...options }, { signal }) => toolResult(summarizeStatusForAgent(await service.status(path, { signal }), options)),
  );

  registerTool(
    "remote_status",
    {
      title: "Read SVN Repository Status",
      description: "Contact the repository and report incoming changes separately for the primary working copy and configured externals.",
      inputSchema: {
        path: scopePath,
        includeExternals: z.boolean().default(false).describe("Also query checked-out SVN externals nested inside the active working copy."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ path, includeExternals }) => toolResult(await service.repositoryStatus(path, { includeExternals })),
  );

  registerTool(
    "log",
    {
      title: "Read SVN Log",
      description: "Read recent linear SVN revision history with changed paths.",
      inputSchema: { path: scopePath, limit: z.number().int().min(1).max(200).default(100) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, limit }) => toolResult(await service.log(path, limit)),
  );

  registerTool(
    "diff",
    {
      title: "Read SVN Diff",
      description: "Read a text or binary-aware SVN diff for one path inside the active scope.",
      inputSchema: { path: scopePath, filePath: z.string().min(1) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, filePath }) => toolResult(await service.diff(path, filePath)),
  );

  registerTool(
    "conflict_list",
    {
      title: "List SVN Conflicts",
      description: "List conflicts across the active working-copy scope and each checked-out SVN external, including incomplete scan issues. This tool cannot write or resolve conflicts.",
      inputSchema: { path: scopePath },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path }) => toolResult(await service.conflicts(path)),
  );

  registerTool(
    "conflict_inspect",
    {
      title: "Inspect SVN Conflict",
      description: "Read exact SVN conflict metadata and bounded text artifacts for one conflicted working-copy path. This tool cannot save or resolve the conflict.",
      inputSchema: { path: scopePath, filePath: z.string().min(1) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, filePath }) => toolResult(await service.conflict(path, filePath)),
  );

  registerTool(
    "repository_list",
    {
      title: "Browse SVN Repository Directory",
      description: "List one repository-root-relative directory at an explicit operative and peg revision.",
      inputSchema: {
        path: scopePath,
        repositoryPath: z.string().default("/"),
        revision: z.string().default("HEAD"),
        pegRevision: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ path, repositoryPath, revision, pegRevision }) => toolResult(await service.repositoryList(path, {
      path: repositoryPath,
      revision,
      ...(pegRevision ? { pegRevision } : {}),
    })),
  );

  registerTool(
    "repository_file",
    {
      title: "Preview SVN Repository File",
      description: "Read a bounded text preview or binary/large-file metadata for one repository-root-relative file at explicit operative and peg revisions.",
      inputSchema: {
        path: scopePath,
        repositoryPath: z.string().min(1),
        revision: z.string().default("HEAD"),
        pegRevision: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ path, repositoryPath, revision, pegRevision }) => toolResult(await service.repositoryFile(path, {
      path: repositoryPath,
      revision,
      ...(pegRevision ? { pegRevision } : {}),
    })),
  );

  registerTool(
    "blame",
    {
      title: "Read SVN Blame",
      description: "Read bounded line-by-line SVN authorship for one versioned text file and an explicit revision range.",
      inputSchema: {
        path: scopePath,
        filePath: z.string().min(1),
        startRevision: z.number().int().min(0).default(1),
        endRevision: z.number().int().min(0),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ path, filePath, startRevision, endRevision }) =>
      toolResult(await service.blame(path, filePath, { startRevision, endRevision })),
  );

  registerTool(
    "properties",
    {
      title: "Read SVN Properties",
      description: "Read explicit SVN properties and bounded text/base64 values for one exact versioned path.",
      inputSchema: { path: scopePath, targetPath: z.string().min(1).default(".") },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, targetPath }) => toolResult(await service.properties(path, targetPath)),
  );

  registerTool(
    "patch_export",
    {
      title: "Export SVN Patch",
      description: "Export a bounded scope-relative SVN patch for exact working-copy paths. This tool does not apply a patch.",
      inputSchema: {
        path: scopePath,
        paths: z.array(z.string().min(1)).min(1).max(1000),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, paths }) => toolResult(await service.exportPatch(path, paths)),
  );

  registerTool(
    "commit_list",
    {
      title: "Read Commit List",
      description: "Read the shared commit draft: exact paths, message, and revision. Use this revision for commit_message_set or commit_diff. This does not commit.",
      inputSchema: { path: scopePath },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path }) => toolResult(await commitPreparation.list(await commitPreparation.info(path))),
  );

  registerTool(
    "commit_list_add",
    {
      title: "Add Paths to Commit List",
      description: "Append exact changed paths to the shared commit list, preserving paths already selected by a person. This does not run svn add or commit.",
      inputSchema: { path: scopePath, paths: z.array(z.string().min(1)).min(1).max(1_000) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, paths }) => toolResult(await commitPreparation.change(await commitPreparation.info(path), "add", paths)),
  );

  registerTool(
    "commit_list_remove",
    {
      title: "Remove Paths from Commit List",
      description: "Remove exact paths from the shared commit list without changing file contents, SVN state, or other selected paths.",
      inputSchema: { path: scopePath, paths: z.array(z.string().min(1)).min(1).max(1_000) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, paths }) => toolResult(await commitPreparation.change(await commitPreparation.info(path), "remove", paths)),
  );

  registerTool(
    "commit_message_set",
    {
      title: "Set Commit Draft Message",
      description: "Save the shared commit message only at the expected draft revision. On conflict, returns conflict=true with the current draft and makes no change; read and reconcile before trying again. This never commits.",
      inputSchema: { path: scopePath, expectedRevision: z.number().int().nonnegative(), message: z.string().max(1_048_576) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, expectedRevision, message }) => toolResult(await commitPreparation.updateMessage(await commitPreparation.info(path), expectedRevision, message)),
  );

  registerTool(
    "commit_summary",
    {
      title: "Summarize Current Commit Draft",
      description: "Read selected paths, message, draft revision, fresh SVN statuses, file/directory/status counts, required ancestors and actionable issues together. Readiness means ready for browser review, never execution approval. Use commit_diff for line changes.",
      inputSchema: { path: scopePath },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path }) => toolResult(await commitPreparation.summary(await commitPreparation.info(path))),
  );

  registerTool(
    "commit_diff",
    {
      title: "Read Commit Draft Diffs",
      description: "Read differences for 1–50 explicitly selected draft paths at expectedRevision. Directories use depth empty. Results include per-path line counts or a specific unavailable reason; bounded to 256 KiB per path and 1 MiB total. Split larger selections into batches; no paths are silently omitted.",
      inputSchema: { path: scopePath, expectedRevision: z.number().int().nonnegative(), paths: z.array(z.string().min(1)).min(1).max(50) },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, expectedRevision, paths }, extra) => toolResult(await commitPreparation.diffs(await commitPreparation.info(path), expectedRevision, paths, extra.signal)),
  );

  registerTool(
    "svn_add_exact",
    {
      title: "Add Exact Paths to SVN",
      description: "Schedule only explicitly listed unversioned paths for SVN add with depth empty. Optionally append them to the shared commit list. This never commits and never expands a directory to its children.",
      inputSchema: {
        path: scopePath,
        paths: z.array(z.string().min(1)).min(1).max(1_000),
        includeInCommitList: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ path, paths, includeInCommitList }) => toolResult(await commitPreparation.addExact(await commitPreparation.info(path), paths, includeInCommitList)),
  );
  return {
    tools,
    list: () => ({ tools: [...tools.values()].map((tool) => tool.definition) }),
    async call(name: string, input: unknown, signal: AbortSignal): Promise<CallToolResult> {
      const tool = tools.get(name);
      if (!tool) return { isError: true, content: [{ type: "text", text: `Tool ${name} not found.` }] };
      try { return await tool.call(input, signal); }
      catch (error) { return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] }; }
    },
  };
}

// Sent to MCP hosts on connect; hosts keep it in the agent's context. Tool
// descriptions cover each tool, so this only states the workflow and limits.
export const MCP_INSTRUCTIONS = [
  "SealSVN reads local SVN working copies and lets you prepare a commit for the user; the user reviews and executes every write in the SealSVN window.",
  "- Read with status, commit_summary, diff and log before suggesting changes. Pass exact paths; tools never expand a directory to its children.",
  "- status returns a summary and one page of items. In a large working copy, drill into folders with under and statuses instead of paging through everything.",
  "- Prepare a commit with commit_list_add / commit_list_remove, commit_message_set and svn_add_exact, then ask the user to review and commit in SealSVN. You cannot commit, revert or delete.",
  "- Pass the draft revision you just read as expectedRevision. conflict: true means the draft changed and nothing was saved: read it again and check with the user instead of overwriting.",
  "- After a timeout or lost response, check status and the draft before retrying; the call may have run.",
  "- A read-only connection rejects draft edits and Add. Take arguments from each tool's schema.",
].join("\n");

export function createMcpServer(runtime = createWorkbenchRuntime(), identity?: Record<string, unknown>): McpServer {
  assertWindowsWorkbenchPlatform();
  const server = new McpServer({ name: packageMetadata.name, version: packageMetadata.version }, { instructions: MCP_INSTRUCTIONS });
  for (const [name, tool] of createAgentCatalog(runtime, identity).tools) {
    server.registerTool(name, {
      title: tool.definition.title, description: tool.definition.description,
      annotations: tool.definition.annotations, inputSchema: tool.schema,
    },
      async (input, context) => tool.call(input, context.signal));
  }
  return server;
}
