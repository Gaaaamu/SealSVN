import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  agentSkillOffer, agentSkillStatus, cliInvocation, dismissAgentSkillOffer, installAgentSkill,
  removeAgentSkill, renderAgentSkill, shouldOfferAgentSkill,
} from "./agent-skill.js";
import { connectSharedRuntime, TOOL_CALL_DEADLINE_MS, type SharedRuntimeClient } from "./runtime-client.js";
import { RUNTIME_PROTOCOL, RUNTIME_VERSION, RuntimeError } from "./runtime-protocol.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { cliGuideText, PORTABLE_CLI_FILENAME, type GuideLocale } from "../../shared/cli-guide.js";

const HELP = `SealSVN ${RUNTIME_VERSION}

Usage:
  sealsvn.com --help | --version
  sealsvn.com guide [--locale zh-CN|en-US]
  sealsvn.com tools | runtime
  sealsvn.com mcp-config [--read-only]
  sealsvn.com skill [install [--link <folder>]... | remove | dismiss | print]
  sealsvn.com [call] <tool> [--json <object> | --input <file|->] [--read-only]
  sealsvn.com mcp [--read-only]

${PORTABLE_CLI_FILENAME} takes the same commands; without arguments it opens the GUI.
sealsvn.com lives in the program folder the portable extracts to.
tools lists every tool with its JSON Schema; runtime shows the shared backend;
mcp-config prints the MCP server entry for this computer; guide walks through
the Agent workflow; skill installs the Agent skill to ~/.agents/skills/sealsvn,
and --link links it into another Agent's skills folder.
--input reads a UTF-8 JSON file, or stdin when given -.
Every command except --help, --version, guide and skill print prints one JSON envelope on
stdout; diagnostics go to stderr.
Exit codes: 0 success, 1 operation/connection failure, 2 invalid arguments.
Agents can read, edit the commit draft and run a non-recursive Add. Commit,
Revert, Delete and every other SVN write are reviewed and executed in the GUI.
`;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

export interface CliCommand {
  kind: "help" | "version" | "guide" | "tools" | "runtime" | "mcp-config" | "skill" | "call";
  skillAction?: "status" | "install" | "remove" | "dismiss" | "print";
  links?: string[];
  locale?: GuideLocale;
  tool?: string;
  json?: string;
  input?: string;
  readOnly: boolean;
}

export function parseCliArguments(argv: readonly string[]): CliCommand {
  if (argv.length === 0 || (argv.length === 1 && ["--help", "help", "-h"].includes(argv[0]!))) return { kind: "help", readOnly: false };
  if (argv.length === 1 && argv[0] === "--version") return { kind: "version", readOnly: false };
  if (argv[0] === "guide") {
    if (argv.length === 1) return { kind: "guide", locale: "zh-CN", readOnly: false };
    if (argv.length === 3 && argv[1] === "--locale" && (argv[2] === "zh-CN" || argv[2] === "en-US")) {
      return { kind: "guide", locale: argv[2], readOnly: false };
    }
    throw new RuntimeError("CLI_ARGUMENTS", "Use guide [--locale zh-CN|en-US].");
  }
  if (argv[0] === "skill") {
    const action = argv[1] ?? "status";
    if (action === "install") {
      const links: string[] = [];
      for (let index = 2; index < argv.length; index += 2) {
        if (argv[index] !== "--link" || !argv[index + 1]) throw new RuntimeError("CLI_ARGUMENTS", "Use skill install [--link <folder>]...");
        links.push(argv[index + 1]!);
      }
      return { kind: "skill", skillAction: "install", links, readOnly: false };
    }
    if (argv.length <= 2 && (action === "status" || action === "remove" || action === "dismiss" || action === "print")) {
      return { kind: "skill", skillAction: action, readOnly: false };
    }
    throw new RuntimeError("CLI_ARGUMENTS", "Use skill [install [--link <folder>]... | remove | dismiss | print].");
  }
  const args = [...argv];
  let readOnly = false;
  const readOnlyIndex = args.indexOf("--read-only");
  if (readOnlyIndex >= 0) { args.splice(readOnlyIndex, 1); readOnly = true; }
  const command = args.shift();
  if (command === "tools" || command === "runtime" || command === "mcp-config") {
    if (args.length) throw new RuntimeError("CLI_ARGUMENTS", `Unexpected arguments for ${command}.`);
    return { kind: command, readOnly };
  }
  const tool = command === "call" ? args.shift() : command;
  if (!tool || !/^[a-z][a-z0-9_]*$/u.test(tool)) throw new RuntimeError("CLI_ARGUMENTS", "Use call <tool> with a tool name from sealsvn.com tools.");
  const result: CliCommand = { kind: "call", tool, readOnly };
  if (args.length) {
    const option = args.shift();
    const value = args.shift();
    if (value === undefined || args.length || (option !== "--json" && option !== "--input")) {
      throw new RuntimeError("CLI_ARGUMENTS", "Provide exactly one --json <object> or --input <file|-> option.");
    }
    if (option === "--json") result.json = value;
    else result.input = value;
  }
  return result;
}

// The App runs this CLI on the program folder's SealSVN.exe, so sealsvn.com
// sits beside it and stays put across in-place updates. From a source build
// the entry is Node plus the bundled mcp.mjs next to this file.
export function mcpServerConfig(readOnly: boolean, executable = process.execPath, moduleUrl = import.meta.url) {
  const flags = readOnly ? ["--read-only"] : [];
  const consoleEntry = join(dirname(executable), "sealsvn.com");
  if (existsSync(consoleEntry)) return { name: "sealsvn", command: consoleEntry, args: ["mcp", ...flags] };
  return { name: "sealsvn", command: executable, args: [join(dirname(fileURLToPath(moduleUrl)), "mcp.mjs"), ...flags] };
}

async function readArguments(command: CliCommand): Promise<Record<string, unknown>> {
  let text = command.json ?? "{}";
  if (command.input === "-") {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_INPUT_BYTES) throw new RuntimeError("CLI_ARGUMENTS", "JSON input exceeds 8 MiB.");
      chunks.push(buffer);
    }
    text = Buffer.concat(chunks).toString("utf8");
  } else if (command.input) {
    if ((await stat(command.input)).size > MAX_INPUT_BYTES) throw new RuntimeError("CLI_ARGUMENTS", "JSON input exceeds 8 MiB.");
    text = await readFile(command.input, "utf8");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) throw new RuntimeError("CLI_ARGUMENTS", "JSON input exceeds 8 MiB.");
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new RuntimeError("CLI_ARGUMENTS", "Input must be a JSON object encoded as UTF-8."); }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let runtime: SharedRuntimeClient | undefined;
  let command: CliCommand | undefined;
  try {
    command = parseCliArguments(argv);
    if (command.kind === "help") {
      process.stdout.write(HELP);
      const invocation = cliInvocation().command;
      if (shouldOfferAgentSkill(await agentSkillStatus(undefined, invocation))) process.stdout.write(`\n${agentSkillOffer(invocation)}\n`);
      return 0;
    }
    if (command.kind === "version") { process.stdout.write(`${RUNTIME_VERSION}\n`); return 0; }
    if (command.kind === "guide") { process.stdout.write(cliGuideText(command.locale ?? "zh-CN")); return 0; }
    if (command.kind === "mcp-config") {
      process.stdout.write(`${JSON.stringify({ schemaVersion: RUNTIME_PROTOCOL, ok: true, command: command.kind, result: mcpServerConfig(command.readOnly) })}\n`);
      return 0;
    }
    if (command.kind === "skill") {
      if (command.skillAction === "print") { process.stdout.write(renderAgentSkill(cliInvocation().command)); return 0; }
      const result = command.skillAction === "install" ? await installAgentSkill({ links: command.links ?? [] })
        : command.skillAction === "remove" ? await removeAgentSkill()
        : command.skillAction === "dismiss" ? await dismissAgentSkillOffer()
        : await agentSkillStatus();
      process.stdout.write(`${JSON.stringify({ schemaVersion: RUNTIME_PROTOCOL, ok: true, command: "skill", result })}\n`);
      return 0;
    }
    const args = command.kind === "call" ? await readArguments(command) : undefined;
    runtime = await connectSharedRuntime({ readOnly: command.readOnly });
    let result: unknown;
    if (command.kind === "runtime") result = await runtime.request("runtime/info");
    else if (command.kind === "tools") result = await runtime.request("tools/list");
    else {
      const toolResult = await runtime.request<CallToolResult>("tools/call", { name: command.tool, arguments: args }, TOOL_CALL_DEADLINE_MS);
      if (toolResult.isError) {
        const message = toolResult.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
        throw new RuntimeError("TOOL_FAILED", message || "The requested tool failed.");
      }
      result = toolResult.structuredContent?.data ?? toolResult;
    }
    process.stdout.write(`${JSON.stringify({ schemaVersion: RUNTIME_PROTOCOL, ok: true, command: command.tool ?? command.kind, runtime: runtime.identity, result })}\n`);
    return 0;
  } catch (error) {
    const code = error instanceof RuntimeError ? error.code : "CLI_FAILED";
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({ schemaVersion: RUNTIME_PROTOCOL, ok: false, error: { code, message } })}\n`);
    process.stderr.write(`${message}\n`);
    return code === "CLI_ARGUMENTS" ? 2 : 1;
  } finally { await runtime?.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli();
}
