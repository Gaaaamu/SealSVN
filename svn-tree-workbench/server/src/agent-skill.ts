import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_VERSION, RuntimeError } from "./runtime-protocol.js";

/**
 * The SealSVN Agent skill: one SKILL.md with the CLI path of this computer and
 * the common workflows, so an Agent does not rediscover the CLI, its help and
 * its schemas in every conversation.
 *
 * It is written to the shared location `~/.agents/skills/sealsvn`. An Agent
 * that reads skills from its own folder gets a directory junction there
 * (`--link`), so one copy serves every Agent and an upgrade refreshes all of
 * them. A record in the state directory lists the links SealSVN made, so
 * Remove and the uninstaller take back exactly those and nothing else.
 */

export const AGENT_SKILL_NAME = "sealsvn";
const SKILL_FILE = "SKILL.md";
const GENERATOR_LINE = /^ {2}generator: SealSVN$/mu;

export interface AgentSkillPaths {
  /** The shared skills folder; the skill lives in its `sealsvn` subfolder. */
  skillsRoot: string;
  /** SealSVN's record of the install: links it made and a declined offer. */
  recordFile: string;
}

interface AgentSkillRecord {
  skillDirectory?: string;
  links: string[];
  dismissed?: boolean;
}

export interface AgentSkillStatus {
  name: string;
  directory: string;
  installed: boolean;
  /** The installed file matches this version and this computer's CLI path. */
  current: boolean;
  version?: string;
  links: string[];
  /** The user declined the offer; Agents should not ask again. */
  dismissed: boolean;
}

export function defaultAgentSkillPaths(): AgentSkillPaths {
  const stateOverride = process.env.SVN_TREE_WORKBENCH_STATE_DIR;
  const state = stateOverride
    ? path.resolve(stateOverride)
    : path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"), "SVN Tree Workbench");
  return {
    skillsRoot: path.join(os.homedir(), ".agents", "skills"),
    recordFile: path.join(state, "agent-skill.json"),
  };
}

/**
 * How an Agent starts this CLI: the program folder's sealsvn.com, or Node with
 * the bundled cli.mjs from a source build. `packaged` is false for the latter.
 */
export function cliInvocation(executable = process.execPath, moduleUrl = import.meta.url) {
  const consoleEntry = path.join(path.dirname(executable), "sealsvn.com");
  if (existsSync(consoleEntry)) return { packaged: true, command: [consoleEntry] };
  return { packaged: false, command: [executable, path.join(path.dirname(fileURLToPath(moduleUrl)), "cli.mjs")] };
}

function powershellCommand(command: readonly string[]): string {
  return `& ${command.map((part) => `"${part}"`).join(" ")}`;
}

function bashCommand(command: readonly string[]): string {
  return command.map((part) => `"${part.replaceAll("\\", "/")}"`).join(" ");
}

export function renderAgentSkill(command: readonly string[], version = RUNTIME_VERSION): string {
  return `---
name: ${AGENT_SKILL_NAME}
description: Work with SVN working copies on this computer through SealSVN - local changes, diffs, history, blame, conflicts, and preparing a commit (commit list, message, exact Add) for the user to review in the SealSVN window. Use it for any SVN task here, such as 看 SVN 改动、查冲突、写提交说明、准备提交.
metadata:
  generator: SealSVN
  version: ${version}
---

# SealSVN

SealSVN reads SVN working copies and prepares commits. The user reviews and runs every SVN write (commit, update, revert, delete, resolve and the rest) in the SealSVN window; you cannot. When one is needed, tell the user what to do there instead of running svn.exe yourself.

## Calling it

If a \`sealsvn\` MCP server is connected, call its tools by the names below. Otherwise use the CLI:

    PowerShell:  ${powershellCommand(command)} status --json '{"path":"C:/repo"}'
    Bash:        ${bashCommand(command)} status --json '{"path":"C:/repo"}'

- Every command prints one JSON object: \`ok: true\` with \`result\`, or \`ok: false\` with \`error.code\` and \`error.message\`.
- Use forward slashes in JSON paths to avoid escaping. In Windows PowerShell 5.1, or for text that is not plain ASCII, write the JSON to a UTF-8 file and pass \`--input <file>\`; \`--input -\` reads stdin.
- Add \`--read-only\` when you only read.
- The workflows below need no \`tools\`, \`guide\` or \`--help\`. If a call rejects its arguments, \`tools\` prints every JSON Schema.
- The first scan of a large working copy can take minutes while Windows reads it from disk; later scans take seconds. Give the command a long timeout, and do not start a second call on the same working copy meanwhile.

## Tools

Every tool except health and capabilities takes \`path\`, a folder inside the working copy; file paths are relative to it.

Read:
- \`status\` {under?, statuses?, offset?, limit?}: counts, changed folders and one page of items. Pass \`"statuses":["modified","added","deleted","missing","replaced","conflicted"]\` to skip unversioned files; narrow with \`under\`; page with \`offset\` until \`nextOffset\` is absent.
- \`diff\` {filePath}, \`log\` {limit?}, \`blame\` {filePath, endRevision, startRevision?}, \`properties\` {targetPath?}
- \`remote_status\` {includeExternals?}: changes waiting on the server.
- \`conflict_list\`, then \`conflict_inspect\` {filePath} for each conflict.
- \`repository_list\` {repositoryPath?, revision?, pegRevision?}, \`repository_file\` {repositoryPath, revision?, pegRevision?}
- \`patch_export\` {paths}
- \`health\` checks svn.exe; \`capabilities\` lists what SealSVN does.

Prepare a commit (the same draft the SealSVN window shows):
- \`commit_list\`, \`commit_summary\`: selected paths, message and the draft \`revision\`; the summary also lists issues to fix first.
- \`commit_list_add\`, \`commit_list_remove\` {paths}
- \`commit_message_set\` {expectedRevision, message}: pass the \`revision\` you just read. \`conflict: true\` means the draft changed and nothing was saved; read it again and ask the user.
- \`commit_diff\` {expectedRevision, paths}
- \`svn_add_exact\` {paths, includeInCommitList?}: non-recursive Add of exactly these paths; list new parent folders too.
- \`open_workbench\` gives a read-only browser link; \`open_checkout\` {basePath} a read-only checkout page.

## Common tasks

- What changed: \`status\` with the statuses filter above, then \`diff\` for the files that matter.
- Prepare a commit: \`commit_summary\`, \`svn_add_exact\` for new files, \`commit_list_add\`, \`commit_message_set\`, then ask the user to review and commit in SealSVN.
- Conflicts: \`conflict_list\` and \`conflict_inspect\`; explain the choice and let the user resolve it in SealSVN.
- Files deleted on disk show as \`missing\`; the user schedules their deletion with Delete in SealSVN.
- After a timeout or a lost reply, read \`status\` and the draft before retrying: the call may have run.
`;
}

const pathKey = (value: string) => path.resolve(value).toLocaleLowerCase("en-US");

async function readRecord(recordFile: string): Promise<AgentSkillRecord> {
  try {
    const parsed = JSON.parse(await readFile(recordFile, "utf8")) as Partial<AgentSkillRecord>;
    return {
      ...(typeof parsed.skillDirectory === "string" ? { skillDirectory: parsed.skillDirectory } : {}),
      links: Array.isArray(parsed.links) ? parsed.links.filter((item): item is string => typeof item === "string") : [],
      ...(parsed.dismissed === true ? { dismissed: true } : {}),
    };
  } catch {
    return { links: [] };
  }
}

async function writeAtomically(filePath: string, text: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx" });
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeRecord(recordFile: string, record: AgentSkillRecord): Promise<void> {
  if (!record.links.length && !record.dismissed && !record.skillDirectory) {
    await rm(recordFile, { force: true });
    return;
  }
  await writeAtomically(recordFile, `${JSON.stringify(record)}\n`);
}

/** The skill file's text when SealSVN wrote it; undefined when absent or someone else's. */
async function ownSkillText(directory: string): Promise<string | undefined> {
  const text = await readFile(path.join(directory, SKILL_FILE), "utf8").catch(() => undefined);
  return text !== undefined && GENERATOR_LINE.test(text) ? text : undefined;
}

async function linksTo(link: string, directory: string): Promise<boolean> {
  const details = await lstat(link).catch(() => undefined);
  if (!details?.isSymbolicLink()) return false;
  const target = await readlink(link).catch(() => undefined);
  if (target === undefined) return false;
  const pointsAt = pathKey(path.resolve(path.dirname(link), target));
  return pointsAt === pathKey(directory) || pointsAt === pathKey(await realpath(directory).catch(() => directory));
}

export async function agentSkillStatus(
  paths: AgentSkillPaths = defaultAgentSkillPaths(),
  command: readonly string[] = cliInvocation().command,
): Promise<AgentSkillStatus> {
  const directory = path.join(paths.skillsRoot, AGENT_SKILL_NAME);
  const text = await ownSkillText(directory);
  const record = await readRecord(paths.recordFile);
  const links: string[] = [];
  for (const link of record.links) if (await linksTo(link, directory)) links.push(link);
  const version = text?.match(/^ {2}version: (\S+)$/mu)?.[1];
  return {
    name: AGENT_SKILL_NAME,
    directory,
    installed: text !== undefined,
    current: text === renderAgentSkill(command),
    ...(version ? { version } : {}),
    links,
    dismissed: record.dismissed === true,
  };
}

/** Whether an Agent connecting now should offer to install the skill. */
export function shouldOfferAgentSkill(status: AgentSkillStatus): boolean {
  return !status.installed && !status.dismissed;
}

async function linkSkill(directory: string, skillsFolder: string): Promise<string | undefined> {
  const link = path.join(path.resolve(skillsFolder), AGENT_SKILL_NAME);
  if (pathKey(link) === pathKey(directory)) return undefined;
  if (await linksTo(link, directory)) return link;
  const existing = await lstat(link).catch(() => undefined);
  if (existing) {
    // An earlier copy of this same skill (an Agent copying it its own way)
    // gives way to the link; anything else in that place is not ours.
    const entries = existing.isDirectory() ? await readdir(link).catch(() => []) : [];
    if (!(entries.length === 1 && entries[0] === SKILL_FILE && await ownSkillText(link))) {
      throw new RuntimeError("SKILL_LINK_TAKEN", `${link} already exists and is not SealSVN's skill. Move it away or link a different folder.`);
    }
    await unlink(path.join(link, SKILL_FILE));
    await rmdir(link);
  }
  await mkdir(path.dirname(link), { recursive: true });
  // A junction needs neither administrator rights nor Developer Mode.
  await symlink(directory, link, "junction");
  return link;
}

export async function installAgentSkill(
  options: { links?: readonly string[]; paths?: AgentSkillPaths; command?: readonly string[] } = {},
): Promise<AgentSkillStatus> {
  const paths = options.paths ?? defaultAgentSkillPaths();
  const command = options.command ?? cliInvocation().command;
  const directory = path.join(paths.skillsRoot, AGENT_SKILL_NAME);
  const file = path.join(directory, SKILL_FILE);
  if (existsSync(file) && !await ownSkillText(directory)) {
    throw new RuntimeError("SKILL_TAKEN", `${file} exists and was not written by SealSVN. Move it away before installing.`);
  }
  await writeAtomically(file, renderAgentSkill(command));
  const record = await readRecord(paths.recordFile);
  const links = new Map(record.links.map((link) => [pathKey(link), link]));
  for (const folder of options.links ?? []) {
    const link = await linkSkill(directory, folder);
    if (link) links.set(pathKey(link), link);
  }
  await writeRecord(paths.recordFile, { skillDirectory: directory, links: [...links.values()] });
  return agentSkillStatus(paths, command);
}

/** Takes back the links SealSVN made and its own skill file; nothing else. */
export async function removeAgentSkill(
  options: { paths?: AgentSkillPaths; command?: readonly string[] } = {},
): Promise<AgentSkillStatus> {
  const paths = options.paths ?? defaultAgentSkillPaths();
  const directory = path.join(paths.skillsRoot, AGENT_SKILL_NAME);
  const record = await readRecord(paths.recordFile);
  for (const link of record.links) if (await linksTo(link, directory)) await rmdir(link).catch(() => unlink(link));
  if (await ownSkillText(directory)) {
    await unlink(path.join(directory, SKILL_FILE));
    await rmdir(directory).catch(() => undefined); // only when nothing else was put there
  }
  await writeRecord(paths.recordFile, { links: [], ...(record.dismissed ? { dismissed: true } : {}) });
  return agentSkillStatus(paths, options.command);
}

export async function dismissAgentSkillOffer(
  options: { paths?: AgentSkillPaths; command?: readonly string[] } = {},
): Promise<AgentSkillStatus> {
  const paths = options.paths ?? defaultAgentSkillPaths();
  const record = await readRecord(paths.recordFile);
  await writeRecord(paths.recordFile, { ...record, dismissed: true });
  return agentSkillStatus(paths, options.command);
}

/**
 * After an upgrade, rewrite an installed skill that this version would write
 * differently. Only a skill for this same program (an in-place upgrade) or for
 * one that no longer exists is taken over: another copy of SealSVN started
 * elsewhere, such as a package check, leaves the user's skill alone. A skill
 * that is absent or not SealSVN's is never touched.
 */
export async function refreshInstalledAgentSkill(
  paths: AgentSkillPaths = defaultAgentSkillPaths(),
  command: readonly string[] = cliInvocation().command,
): Promise<boolean> {
  const directory = path.join(paths.skillsRoot, AGENT_SKILL_NAME);
  const text = await ownSkillText(directory);
  const next = renderAgentSkill(command);
  if (text === undefined || text === next) return false;
  const installedFor = text.match(/^ {4}PowerShell: {2}& "([^"]+)"(.*) status --json/mu);
  const sameProgram = installedFor !== null && `& "${installedFor[1]}"${installedFor[2]}` === powershellCommand(command);
  if (!sameProgram && installedFor && existsSync(installedFor[1]!)) return false;
  await writeAtomically(path.join(directory, SKILL_FILE), next);
  return true;
}

/** What an Agent reads on connecting while `shouldOfferAgentSkill` holds. */
export function agentSkillOffer(command: readonly string[]): string {
  const cli = powershellCommand(command);
  return [
    `SealSVN has an Agent skill with the common workflows and this computer's CLI path, and it is not installed. Ask the user once whether to install it.`,
    `If yes, run: ${cli} skill install`,
    `It goes to ~/.agents/skills/sealsvn. If your Agent reads skills from another folder, add --link <that folder> (repeatable) and SealSVN links the skill there.`,
    `If the user declines, run: ${cli} skill dismiss`,
  ].join("\n");
}
