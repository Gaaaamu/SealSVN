import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";
import { runStandaloneEntrypoint } from "./standalone.js";
import { agentSkillOffer, agentSkillStatus, cliInvocation, shouldOfferAgentSkill } from "./agent-skill.js";
import { connectSharedRuntime, TOOL_CALL_DEADLINE_MS } from "./runtime-client.js";
import { RUNTIME_VERSION } from "./runtime-protocol.js";
import { MCP_INSTRUCTIONS } from "./agent-tools.js";

export { createMcpServer } from "./agent-tools.js";
export { assertStandalonePlatform } from "./standalone.js";
export function assertMcpPlatform(platform: NodeJS.Platform = process.platform): void {
  assertWindowsWorkbenchPlatform(platform);
}

type OneShotEventSource = {
  once(event: string, listener: () => void): unknown;
};

export function createMcpShutdown(
  closeHttpServer: () => Promise<void>,
  closeServer: () => Promise<void>,
): () => Promise<void> {
  let shutdownPromise: Promise<void> | undefined;
  return () => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        await closeHttpServer();
        await closeServer();
      })();
    }
    return shutdownPromise;
  };
}

export function registerMcpShutdownHandlers(
  stdin: OneShotEventSource,
  lifecycle: OneShotEventSource,
  shutdown: () => Promise<void>,
): void {
  const requestShutdown = () => void shutdown().catch(() => undefined);
  lifecycle.once("SIGINT", requestShutdown);
  lifecycle.once("SIGTERM", requestShutdown);
  stdin.once("end", requestShutdown);
  stdin.once("close", requestShutdown);
}

export async function runMcpEntrypoint(
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  assertMcpPlatform(platform);
  if (argv.includes("--checkout-base") || argv.includes("--standalone")) {
    await runStandaloneEntrypoint(argv, platform);
    return;
  }
  const runtime = await connectSharedRuntime({ readOnly: argv.includes("--read-only") });
  const invocation = cliInvocation().command;
  const skill = await agentSkillStatus(undefined, invocation).catch(() => undefined);
  const instructions = skill && shouldOfferAgentSkill(skill) ? `${MCP_INSTRUCTIONS}\n\n${agentSkillOffer(invocation)}` : MCP_INSTRUCTIONS;
  const server = new Server({ name: "svn-tree-workbench", version: RUNTIME_VERSION }, { capabilities: { tools: {} }, instructions });
  server.setRequestHandler(ListToolsRequestSchema, () => runtime.request("tools/list"));
  server.setRequestHandler(CallToolRequestSchema, (request, context) => runtime.request("tools/call", {
    name: request.params.name, arguments: request.params.arguments,
  }, TOOL_CALL_DEADLINE_MS, context.signal));
  const shutdown = createMcpShutdown(() => runtime.close(), () => server.close());
  registerMcpShutdownHandlers(process.stdin, process, shutdown);
  server.onclose = () => { void shutdown(); };
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runMcpEntrypoint().catch((error: unknown) => {
    process.stderr.write(`SealSVN MCP failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
