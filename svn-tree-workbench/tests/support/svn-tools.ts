import { spawnSync } from "node:child_process";
import path from "node:path";
import { findSvnExecutable } from "../../server/src/svn-runner.js";

export function companionSvnExecutable(
  svnCommand: string,
  name: "svnadmin" | "svnserve",
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(svnCommand)) return name;
  const suffix = platform === "win32" ? ".exe" : "";
  return pathApi.join(pathApi.dirname(svnCommand), `${name}${suffix}`);
}

export const svn = findSvnExecutable();
export const svnadmin = companionSvnExecutable(svn, "svnadmin");
export const svnserve = companionSvnExecutable(svn, "svnserve");

export interface ToolProbeOptions {
  shell: false;
  stdio: "ignore";
  timeout: number;
  windowsHide: true;
}

export interface ToolProbeResult {
  error?: Error;
  status: number | null;
}

export type ToolProbe = (
  command: string,
  args: readonly string[],
  options: ToolProbeOptions,
) => ToolProbeResult;

const defaultToolProbe: ToolProbe = (command, args, options) =>
  spawnSync(command, [...args], options);

export function isSvnToolAvailable(command: string, probe: ToolProbe = defaultToolProbe): boolean {
  try {
    const result = probe(command, ["--version", "--quiet"], {
      shell: false,
      stdio: "ignore",
      timeout: 5_000,
      windowsHide: true,
    });
    return result.error === undefined && result.status === 0;
  } catch {
    return false;
  }
}

export function areSvnToolsAvailable(
  commands: readonly string[],
  probe: ToolProbe = defaultToolProbe,
): boolean {
  return commands.every((command) => isSvnToolAvailable(command, probe));
}
