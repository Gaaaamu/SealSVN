import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { XMLParser } from "fast-xml-parser";
import { svn, svnadmin, svnserve } from "./svn-tools.js";

const execFileAsync = promisify(execFile);

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "",
  textNodeName: "#text",
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: false,
});

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (value && typeof value === "object" && "#text" in value) {
    return String((value as { "#text": unknown })["#text"] ?? "");
  }
  return "";
}

export interface RemoteListEntry {
  path: string;
  kind: string;
}

export interface SvnRunOptions {
  cwd?: string;
}

export interface SvnserveHandle {
  url: string;
  username: string;
  password: string;
  stop(): Promise<void>;
}

export interface IsolatedSvnFixture {
  readonly root: string;
  readonly repositoryPath: string;
  readonly repositoryUrl: string;
  readonly workingCopy: string;
  readonly externalRepositoryPath?: string;
  readonly externalRepositoryUrl?: string;
  readonly externalDirectory?: string;
  svn(args: readonly string[], options?: SvnRunOptions): Promise<string>;
  checkoutSecondWorkingCopy(): Promise<string>;
  commitFiles(files: Record<string, string | Buffer>, message?: string): Promise<number>;
  remoteList(subPath?: string, options?: { recursive?: boolean }): Promise<RemoteListEntry[]>;
  remoteCat(subPath: string): Promise<Buffer>;
  remotePropget(subPath: string): Promise<Record<string, string>>;
  remotePropget(subPath: string, propName: string): Promise<string>;
  remoteHeadRevision(): Promise<number>;
  createTextConflict(relativePath: string, options?: { mine?: string; incoming?: string }): Promise<string>;
  startSvnserve(options?: { username?: string; password?: string }): Promise<SvnserveHandle>;
  cleanup(): Promise<void>;
}

export interface IsolatedSvnFixtureOptions {
  prefix?: string;
  seedFiles?: Record<string, string | Buffer>;
  externals?: {
    name?: string;
    files?: Record<string, string | Buffer>;
  };
}

function withNonInteractive(args: readonly string[]): string[] {
  if (args.includes("--non-interactive")) return [...args];
  const separatorIndex = args.indexOf("--");
  if (separatorIndex === -1) return [...args, "--non-interactive"];
  return [...args.slice(0, separatorIndex), "--non-interactive", ...args.slice(separatorIndex)];
}

async function runTool(command: string, args: readonly string[], options: SvnRunOptions = {}): Promise<Buffer> {
  try {
    const result = await execFileAsync(command, [...args], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      encoding: "buffer",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return result.stdout as Buffer;
  } catch (error) {
    const stderr = (error as { stderr?: unknown })?.stderr;
    const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf8").trim() : "";
    const subcommand = args[0] ?? "";
    throw new Error(
      `${path.basename(command)} ${subcommand} failed${detail ? `: ${detail}` : `: ${(error as Error).message}`}`,
    );
  }
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Unable to reserve a loopback port for the fixture svnserve process."));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function waitForLoopbackServer(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`The fixture svnserve process exited before accepting connections (code ${child.exitCode}).`);
    }
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: "127.0.0.1", port });
      socket.setTimeout(250);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      const fail = () => {
        socket.destroy();
        resolve(false);
      };
      socket.once("error", fail);
      socket.once("timeout", fail);
    });
    if (connected) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`The fixture svnserve process did not accept connections on loopback port ${port}.`);
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
}

async function writeSeedFiles(directory: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(directory, relativePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }
}

function normalizeSubPath(subPath: string): string {
  return subPath.replace(/^\/+|\/+$/gu, "");
}

function parseListXml(xml: string, basePath: string): RemoteListEntry[] {
  const document = xmlParser.parse(xml) as Record<string, any>;
  const list = asArray(document.lists?.list)[0];
  return asArray(list?.entry).map((entry) => {
    const name = textValue(entry?.name);
    return {
      path: basePath ? `${basePath}/${name}` : name,
      kind: String(entry?.kind ?? "unknown"),
    };
  });
}

function parsePropertiesXml(xml: string): Record<string, string> {
  const document = xmlParser.parse(xml) as Record<string, any>;
  const properties: Record<string, string> = {};
  for (const target of asArray(document.properties?.target)) {
    for (const property of asArray(target?.property)) {
      properties[textValue(property?.name)] = textValue(property);
    }
  }
  return properties;
}

function parseHeadRevisionXml(xml: string): number {
  const document = xmlParser.parse(xml) as Record<string, any>;
  const entry = asArray(document.info?.entry)[0];
  const revision = Number(entry?.revision);
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error("svn info did not report a usable HEAD revision.");
  }
  return revision;
}

export async function createIsolatedSvnFixture(
  options: IsolatedSvnFixtureOptions = {},
): Promise<IsolatedSvnFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), options.prefix ?? "svn-tree-fixture-"));
  const repositoryPath = path.join(root, "repository");
  const workingCopy = path.join(root, "working-copy");
  const servers = new Set<SvnserveHandle>();
  let cleaned = false;
  let secondCheckoutCount = 0;
  let externalRepositoryPath: string | undefined;
  let externalRepositoryUrl: string | undefined;
  let externalDirectory: string | undefined;

  const runSvnBuffer = (args: readonly string[], runOptions: SvnRunOptions = {}) =>
    runTool(svn, withNonInteractive(args), runOptions);
  const svnRun = async (args: readonly string[], runOptions: SvnRunOptions = {}) =>
    (await runSvnBuffer(args, runOptions)).toString("utf8");

  const repositoryUrl = pathToFileURL(repositoryPath).href;
  const urlFor = (subPath: string): string => {
    const normalized = normalizeSubPath(subPath);
    if (!normalized) return repositoryUrl;
    return `${repositoryUrl}/${normalized.split("/").map(encodeURIComponent).join("/")}`;
  };

  const remoteList = async (
    subPath = "",
    listOptions: { recursive?: boolean } = {},
  ): Promise<RemoteListEntry[]> => {
    const normalized = normalizeSubPath(subPath);
    const args = ["list", "--xml"];
    if (listOptions.recursive) args.push("--recursive");
    args.push("--", urlFor(normalized));
    return parseListXml((await runSvnBuffer(args)).toString("utf8"), normalized);
  };

  const remotePropget = (async (subPath: string, propName?: string) => {
    const url = urlFor(subPath);
    const xml = propName === undefined
      ? (await runSvnBuffer(["proplist", "--verbose", "--xml", "--", url])).toString("utf8")
      : (await runSvnBuffer(["propget", propName, "--xml", "--", url])).toString("utf8");
    const properties = parsePropertiesXml(xml);
    return propName === undefined ? properties : properties[propName] ?? "";
  }) as IsolatedSvnFixture["remotePropget"];

  const checkoutSecondWorkingCopy = async (): Promise<string> => {
    secondCheckoutCount += 1;
    const checkoutPath = path.join(root, `working-copy-second-${secondCheckoutCount}`);
    await runSvnBuffer(["checkout", repositoryUrl, checkoutPath]);
    return checkoutPath;
  };

  const remoteHeadRevision = async (): Promise<number> =>
    parseHeadRevisionXml((await runSvnBuffer(["info", "--xml", "--", repositoryUrl])).toString("utf8"));

  await runTool(svnadmin, ["create", repositoryPath]);
  if (options.seedFiles && Object.keys(options.seedFiles).length > 0) {
    const seedDirectory = path.join(root, "seed");
    await writeSeedFiles(seedDirectory, options.seedFiles);
    await runSvnBuffer(["import", seedDirectory, repositoryUrl, "-m", "Fixture initial import"]);
  }
  await runSvnBuffer(["checkout", repositoryUrl, workingCopy]);

  if (options.externals) {
    externalDirectory = options.externals.name ?? "vendor";
    externalRepositoryPath = path.join(root, "external-repository");
    await runTool(svnadmin, ["create", externalRepositoryPath]);
    externalRepositoryUrl = pathToFileURL(externalRepositoryPath).href;
    if (options.externals.files && Object.keys(options.externals.files).length > 0) {
      const externalSeed = path.join(root, "external-seed");
      await writeSeedFiles(externalSeed, options.externals.files);
      await runSvnBuffer(["import", externalSeed, externalRepositoryUrl, "-m", "Fixture external import"]);
    }
    await runSvnBuffer(["propset", "svn:externals", `${externalRepositoryUrl} ${externalDirectory}`, workingCopy]);
    await runSvnBuffer(["commit", workingCopy, "-m", "Configure fixture external"]);
    await runSvnBuffer(["update", "--", workingCopy]);
  }

  const fixture: IsolatedSvnFixture = {
    root,
    repositoryPath,
    repositoryUrl,
    workingCopy,
    ...(externalRepositoryPath === undefined ? {} : { externalRepositoryPath }),
    ...(externalRepositoryUrl === undefined ? {} : { externalRepositoryUrl }),
    ...(externalDirectory === undefined ? {} : { externalDirectory }),
    svn: svnRun,
    checkoutSecondWorkingCopy,
    async commitFiles(files: Record<string, string | Buffer>, message = "Fixture seed commit"): Promise<number> {
      const entries = Object.entries(files);
      if (entries.length === 0) throw new Error("commitFiles requires at least one file.");
      await writeSeedFiles(workingCopy, files);
      for (const relativePath of Object.keys(files)) {
        const absolutePath = path.join(workingCopy, relativePath);
        try {
          await runSvnBuffer(["add", "--parents", "--", absolutePath], { cwd: workingCopy });
        } catch (error) {
          if (!/E150002|already under version control/u.test(String(error))) throw error;
        }
      }
      await runSvnBuffer(["commit", workingCopy, "-m", message], { cwd: workingCopy });
      return remoteHeadRevision();
    },
    remoteList,
    async remoteCat(subPath: string): Promise<Buffer> {
      return runSvnBuffer(["cat", "--", urlFor(subPath)]);
    },
    remotePropget,
    remoteHeadRevision,
    async createTextConflict(
      relativePath: string,
      conflictOptions: { mine?: string; incoming?: string } = {},
    ): Promise<string> {
      const mine = conflictOptions.mine ?? "local change\n";
      const incoming = conflictOptions.incoming ?? "incoming change\n";
      const second = await checkoutSecondWorkingCopy();
      await writeFile(path.join(second, relativePath), incoming, "utf8");
      await runSvnBuffer(["commit", second, "-m", `Incoming change to ${relativePath}`]);
      const conflictedPath = path.join(workingCopy, relativePath);
      await writeFile(conflictedPath, mine, "utf8");
      await runSvnBuffer(["update", "--accept", "postpone", "--", conflictedPath], { cwd: workingCopy });
      return conflictedPath;
    },
    async startSvnserve(serverOptions: { username?: string; password?: string } = {}): Promise<SvnserveHandle> {
      const username = serverOptions.username ?? `fixture-user-${randomUUID().slice(0, 8)}`;
      const password = serverOptions.password ?? `fixture-${randomUUID().slice(0, 12)}`;
      await writeFile(
        path.join(repositoryPath, "conf", "svnserve.conf"),
        [
          "[general]",
          "anon-access = none",
          "auth-access = write",
          "password-db = passwd",
          `realm = svn-fixture-${randomUUID()}`,
          "",
          "[sasl]",
          "use-sasl = false",
          "",
        ].join("\n"),
        "utf8",
      );
      await writeFile(path.join(repositoryPath, "conf", "passwd"), `[users]\n${username} = ${password}\n`, "utf8");
      const port = await reserveLoopbackPort();
      const child = spawn(
        svnserve,
        ["--daemon", "--foreground", "--listen-host", "127.0.0.1", "--listen-port", String(port), "--root", repositoryPath],
        { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
      );
      let stopped = false;
      const handle: SvnserveHandle = {
        url: `svn://127.0.0.1:${port}`,
        username,
        password,
        async stop(): Promise<void> {
          if (stopped) return;
          stopped = true;
          servers.delete(handle);
          await stopProcess(child);
        },
      };
      servers.add(handle);
      await waitForLoopbackServer(child, port);
      return handle;
    },
    async cleanup(): Promise<void> {
      if (cleaned) return;
      cleaned = true;
      for (const server of [...servers]) await server.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
  return fixture;
}
