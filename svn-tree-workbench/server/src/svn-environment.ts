import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import type { SvnRunnerClient } from "./svn-runner.js";

export type SvnEnvironmentStatus = "ready" | "missing" | "unusable";
export type SvnClientKind = "tortoise-svn" | "sliksvn" | "visualsvn" | "smartsvn";
export type WindowsPackageManager = "winget" | "scoop" | "chocolatey";

export interface DetectedSvnClient {
  kind: SvnClientKind;
  name: string;
  installPath: string;
  cliAvailable: boolean;
}

export interface SvnEnvironment {
  status: SvnEnvironmentStatus;
  checkedAt: string;
  svnExecutable?: string;
  svnVersion?: string;
  failureMessage?: string;
  clients: DetectedSvnClient[];
  packageManagers: WindowsPackageManager[];
}

interface SvnEnvironmentOptions {
  platform?: NodeJS.Platform;
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
}

interface ClientFolderRule {
  kind: SvnClientKind;
  name: string;
  matches(folderName: string): boolean;
  evidenceRelativePaths: readonly string[];
  cliRelativePaths: readonly string[];
}

const CLIENT_FOLDER_RULES: readonly ClientFolderRule[] = [
  {
    kind: "tortoise-svn",
    name: "TortoiseSVN",
    matches: (folderName) => folderName.toLocaleLowerCase("en-US") === "tortoisesvn",
    evidenceRelativePaths: ["bin\\TortoiseProc.exe", "bin\\svn.exe"],
    cliRelativePaths: ["bin\\svn.exe"],
  },
  {
    kind: "sliksvn",
    name: "SlikSVN",
    matches: (folderName) => folderName.toLocaleLowerCase("en-US") === "sliksvn",
    evidenceRelativePaths: ["bin\\svn.exe"],
    cliRelativePaths: ["bin\\svn.exe"],
  },
  {
    kind: "visualsvn",
    name: "VisualSVN",
    matches: (folderName) => folderName.toLocaleLowerCase("en-US").startsWith("visualsvn"),
    evidenceRelativePaths: ["bin\\VisualSVNServer.exe", "bin\\svn.exe"],
    cliRelativePaths: ["bin\\svn.exe"],
  },
  {
    kind: "smartsvn",
    name: "SmartSVN",
    matches: (folderName) => folderName.toLocaleLowerCase("en-US").startsWith("smartsvn"),
    evidenceRelativePaths: ["bin\\smartsvn.exe", "bin\\smartsvn64.exe", "bin\\svn.exe"],
    cliRelativePaths: ["bin\\svn.exe"],
  },
];

async function isFile(candidate: string): Promise<boolean> {
  return stat(candidate).then((details) => details.isFile()).catch(() => false);
}

function uniqueWindowsDirectories(values: readonly (string | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => (
    Boolean(value) && path.win32.isAbsolute(value!)
  )))];
}

async function detectClients(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<DetectedSvnClient[]> {
  const roots = uniqueWindowsDirectories([
    environment.ProgramFiles,
    environment["ProgramFiles(x86)"],
    environment.LOCALAPPDATA ? path.win32.join(environment.LOCALAPPDATA, "Programs") : undefined,
  ]);
  const detected = new Map<string, DetectedSvnClient>();
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const rule = CLIENT_FOLDER_RULES.find((candidate) => candidate.matches(entry.name));
      if (!rule) continue;
      const installPath = path.win32.join(root, entry.name);
      const key = `${rule.kind}:${installPath.toLocaleLowerCase("en-US")}`;
      if (detected.has(key)) continue;
      const clientAvailable = (await Promise.all(
        rule.evidenceRelativePaths.map((relativePath) => isFile(path.win32.join(installPath, relativePath))),
      )).some(Boolean);
      if (!clientAvailable) continue;
      const cliAvailable = (await Promise.all(
        rule.cliRelativePaths.map((relativePath) => isFile(path.win32.join(installPath, relativePath))),
      )).some(Boolean);
      detected.set(key, {
        kind: rule.kind,
        name: rule.name,
        installPath,
        cliAvailable,
      });
    }
  }
  return [...detected.values()].sort((left, right) => (
    left.name.localeCompare(right.name, "en-US")
    || left.installPath.localeCompare(right.installPath, "en-US")
  ));
}

async function detectPackageManagers(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<WindowsPackageManager[]> {
  const pathEntries = uniqueWindowsDirectories(
    (environment.Path ?? environment.PATH ?? "").split(";").map((entry) => {
      const trimmed = entry.trim();
      return trimmed.startsWith("\"") && trimmed.endsWith("\"") ? trimmed.slice(1, -1) : trimmed;
    }),
  );
  const candidates: Readonly<Record<WindowsPackageManager, readonly string[]>> = {
    winget: ["winget.exe"],
    scoop: ["scoop.exe", "scoop.cmd", "scoop.ps1"],
    chocolatey: ["choco.exe"],
  };
  const detected: WindowsPackageManager[] = [];
  for (const manager of ["winget", "scoop", "chocolatey"] as const) {
    const available = (await Promise.all(pathEntries.flatMap((entry) => (
      candidates[manager].map((executable) => isFile(path.win32.join(entry, executable)))
    )))).some(Boolean);
    if (available) detected.push(manager);
  }
  return detected;
}

export async function detectSvnEnvironment(
  runner: SvnRunnerClient,
  options: SvnEnvironmentOptions = {},
): Promise<SvnEnvironment> {
  const platform = options.platform ?? process.platform;
  const environment = options.environment ?? process.env;
  let clients: DetectedSvnClient[] = [];
  let packageManagers: WindowsPackageManager[] = [];
  if (platform === "win32") {
    [clients, packageManagers] = await Promise.all([
      detectClients(environment),
      detectPackageManagers(environment),
    ]);
  }
  const checkedAt = () => (options.now ?? (() => new Date()))().toISOString();
  try {
    const result = await runner.run(["--version", "--quiet"], {
      timeoutMs: 10_000,
      maxOutputBytes: 1024 * 1024,
    });
    const svnVersion = result.stdout.trim();
    if (!svnVersion) throw new Error("svn.exe returned an empty version.");
    return {
      status: "ready",
      checkedAt: checkedAt(),
      svnExecutable: runner.executable,
      svnVersion,
      clients,
      packageManagers,
    };
  } catch (error) {
    const executableExists = platform === "win32" && path.win32.isAbsolute(runner.executable)
      ? await isFile(runner.executable)
      : false;
    return {
      status: executableExists ? "unusable" : "missing",
      checkedAt: checkedAt(),
      ...(executableExists ? { svnExecutable: runner.executable } : {}),
      failureMessage: error instanceof Error ? error.message : String(error),
      clients,
      packageManagers,
    };
  }
}
