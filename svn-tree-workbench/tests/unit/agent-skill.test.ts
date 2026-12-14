import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agentSkillOffer,
  agentSkillStatus,
  dismissAgentSkillOffer,
  installAgentSkill,
  refreshInstalledAgentSkill,
  removeAgentSkill,
  renderAgentSkill,
  shouldOfferAgentSkill,
  type AgentSkillPaths,
} from "../../server/src/agent-skill.js";
import { createAgentCatalog } from "../../server/src/agent-tools.js";
import { parseCliArguments } from "../../server/src/cli.js";
import { createWorkbenchRuntime } from "../../server/src/workbench-bootstrap.js";

const command = ["C:\\Programs\\SealSVN\\sealsvn.com"];
const temporaryRoots: string[] = [];

async function isolatedPaths(): Promise<AgentSkillPaths & { root: string }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-agent-skill-"));
  temporaryRoots.push(root);
  return { root, skillsRoot: path.join(root, ".agents", "skills"), recordFile: path.join(root, "state", "agent-skill.json") };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SealSVN Agent skill", () => {
  it("names this computer's CLI and every Agent tool", () => {
    const text = renderAgentSkill(command, "1.2.3");
    expect(text).toMatch(/^---\nname: sealsvn\ndescription: .+\nmetadata:\n {2}generator: SealSVN\n {2}version: 1\.2\.3\n---\n/u);
    expect(text).toContain('& "C:\\Programs\\SealSVN\\sealsvn.com" status');
    expect(text).toContain('"C:/Programs/SealSVN/sealsvn.com" status');
    for (const name of createAgentCatalog(createWorkbenchRuntime()).tools.keys()) expect(text).toContain(`\`${name}\``);
  });

  it("installs to the shared folder, links other Agents' folders and is idempotent", async () => {
    const paths = await isolatedPaths();
    const claudeSkills = path.join(paths.root, ".claude", "skills");
    expect(shouldOfferAgentSkill(await agentSkillStatus(paths, command))).toBe(true);

    const installed = await installAgentSkill({ paths, command, links: [claudeSkills, paths.skillsRoot] });
    const link = path.join(claudeSkills, "sealsvn");
    expect(installed).toMatchObject({ installed: true, current: true, links: [link], dismissed: false });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(link, "SKILL.md"), "utf8")).toBe(renderAgentSkill(command));
    expect(shouldOfferAgentSkill(installed)).toBe(false);

    const again = await installAgentSkill({ paths, command, links: [claudeSkills] });
    expect(again.links).toEqual([link]);
  });

  it("replaces an earlier copy of itself with the link but refuses anything else", async () => {
    const paths = await isolatedPaths();
    const copied = path.join(paths.root, "copied", "sealsvn");
    await mkdir(copied, { recursive: true });
    await writeFile(path.join(copied, "SKILL.md"), renderAgentSkill(command, "0.0.1"));
    const status = await installAgentSkill({ paths, command, links: [path.dirname(copied)] });
    expect(status.links).toEqual([copied]);
    expect((await lstat(copied)).isSymbolicLink()).toBe(true);

    const foreign = path.join(paths.root, "foreign", "sealsvn");
    await mkdir(foreign, { recursive: true });
    await writeFile(path.join(foreign, "SKILL.md"), "---\nname: sealsvn\n---\nsomeone else's\n");
    await expect(installAgentSkill({ paths, command, links: [path.dirname(foreign)] })).rejects.toMatchObject({ code: "SKILL_LINK_TAKEN" });
    expect(await readFile(path.join(foreign, "SKILL.md"), "utf8")).toContain("someone else's");

    const other = await isolatedPaths();
    await mkdir(path.join(other.skillsRoot, "sealsvn"), { recursive: true });
    await writeFile(path.join(other.skillsRoot, "sealsvn", "SKILL.md"), "not ours\n");
    await expect(installAgentSkill({ paths: other, command })).rejects.toMatchObject({ code: "SKILL_TAKEN" });
  });

  it("refreshes only its own installed skill", async () => {
    const paths = await isolatedPaths();
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(false);
    expect(existsSync(path.join(paths.skillsRoot, "sealsvn"))).toBe(false);

    // An in-place upgrade: the same program, an older text.
    await installAgentSkill({ paths, command });
    const skillFile = path.join(paths.skillsRoot, "sealsvn", "SKILL.md");
    await writeFile(skillFile, renderAgentSkill(command, "0.0.1"));
    expect((await agentSkillStatus(paths, command)).current).toBe(false);
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(true);
    expect((await agentSkillStatus(paths, command)).current).toBe(true);
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(false);

    // Another SealSVN that still exists keeps its skill; one that is gone hands it over.
    const otherProgram = path.join(paths.root, "other", "sealsvn.com");
    await mkdir(path.dirname(otherProgram), { recursive: true });
    await writeFile(otherProgram, "");
    await writeFile(skillFile, renderAgentSkill([otherProgram]));
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(false);
    await rm(otherProgram);
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(true);
    expect((await agentSkillStatus(paths, command)).current).toBe(true);

    await writeFile(path.join(paths.skillsRoot, "sealsvn", "SKILL.md"), "edited by hand\n");
    expect(await refreshInstalledAgentSkill(paths, command)).toBe(false);
    expect(await readFile(path.join(paths.skillsRoot, "sealsvn", "SKILL.md"), "utf8")).toBe("edited by hand\n");
  });

  it("removes its links and file, keeps what others put there, and remembers a declined offer", async () => {
    const paths = await isolatedPaths();
    const agentSkills = path.join(paths.root, "agent", "skills");
    await installAgentSkill({ paths, command, links: [agentSkills] });
    await writeFile(path.join(paths.skillsRoot, "sealsvn", "notes.txt"), "user notes\n");

    const removed = await removeAgentSkill({ paths, command });
    expect(removed).toMatchObject({ installed: false, links: [] });
    expect(existsSync(path.join(agentSkills, "sealsvn"))).toBe(false);
    expect(existsSync(path.join(paths.skillsRoot, "sealsvn", "SKILL.md"))).toBe(false);
    expect(await readFile(path.join(paths.skillsRoot, "sealsvn", "notes.txt"), "utf8")).toBe("user notes\n");
    expect(existsSync(paths.recordFile)).toBe(false);

    const dismissed = await dismissAgentSkillOffer({ paths, command });
    expect(dismissed.dismissed).toBe(true);
    expect(shouldOfferAgentSkill(dismissed)).toBe(false);
  });

  it("tells a connecting Agent to ask first and how to install, link or decline", () => {
    const offer = agentSkillOffer(command);
    expect(offer).toContain("Ask the user");
    expect(offer).toContain('& "C:\\Programs\\SealSVN\\sealsvn.com" skill install');
    expect(offer).toContain("--link");
    expect(offer).toContain("skill dismiss");
  });

  it("parses the skill commands", () => {
    expect(parseCliArguments(["skill"])).toEqual({ kind: "skill", skillAction: "status", readOnly: false });
    expect(parseCliArguments(["skill", "install", "--link", "C:\\a b", "--link", "D:\\c"]))
      .toEqual({ kind: "skill", skillAction: "install", links: ["C:\\a b", "D:\\c"], readOnly: false });
    for (const action of ["remove", "dismiss", "print"] as const) {
      expect(parseCliArguments(["skill", action])).toEqual({ kind: "skill", skillAction: action, readOnly: false });
    }
    for (const args of [["skill", "install", "--link"], ["skill", "install", "C:\\x"], ["skill", "remove", "x"], ["skill", "bogus"]]) {
      expect(() => parseCliArguments(args)).toThrow();
    }
  });
});
