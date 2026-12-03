import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { detectSvnEnvironment } from "../../server/src/svn-environment.js";
import type { SvnRunnerClient } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";

const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-environment-"));
  temporaryRoots.push(root);
  return root;
}

function runner(executable: string, version?: string): SvnRunnerClient {
  return {
    executable,
    run: async () => {
      if (!version) throw new Error("Unable to start svn.exe.");
      return { stdout: `${version}\n`, stderr: "", exitCode: 0 };
    },
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SVN environment detection", () => {
  it("reports the resolved executable, version, client distribution, and available package managers", async () => {
    const root = await temporaryRoot();
    const cli = path.join(root, "SlikSvn", "bin", "svn.exe");
    const tools = path.join(root, "tools");
    await mkdir(path.dirname(cli), { recursive: true });
    await mkdir(tools);
    await Promise.all([
      writeFile(cli, ""),
      writeFile(path.join(tools, "scoop.cmd"), ""),
      writeFile(path.join(tools, "choco.exe"), ""),
    ]);

    const environment = await detectSvnEnvironment(runner(cli, "1.14.5"), {
      platform: "win32",
      environment: { ProgramFiles: root, Path: tools },
      now: () => new Date("2026-07-30T00:00:00.000Z"),
    });

    expect(environment).toMatchObject({
      status: "ready",
      checkedAt: "2026-07-30T00:00:00.000Z",
      svnExecutable: cli,
      svnVersion: "1.14.5",
      clients: [{ kind: "sliksvn", name: "SlikSVN", cliAvailable: true }],
      packageManagers: ["scoop", "chocolatey"],
    });
  });

  it("distinguishes a TortoiseSVN GUI-only install from a missing standalone CLI", async () => {
    const root = await temporaryRoot();
    const tools = path.join(root, "tools");
    await mkdir(path.join(root, "TortoiseSVN", "bin"), { recursive: true });
    await mkdir(tools);
    await Promise.all([
      writeFile(path.join(root, "TortoiseSVN", "bin", "TortoiseProc.exe"), ""),
      writeFile(path.join(tools, "winget.exe"), ""),
    ]);

    const environment = await detectSvnEnvironment(
      runner(path.join(root, "TortoiseSVN", "bin", "svn.exe")),
      {
        platform: "win32",
        environment: { ProgramFiles: root, Path: tools },
      },
    );

    expect(environment.status).toBe("missing");
    expect(environment.svnExecutable).toBeUndefined();
    expect(environment.clients).toEqual([{
      kind: "tortoise-svn",
      name: "TortoiseSVN",
      installPath: path.join(root, "TortoiseSVN"),
      cliAvailable: false,
    }]);
    expect(environment.packageManagers).toEqual(["winget"]);
  });

  it("exposes the authenticated environment probe through the launcher session", async () => {
    const root = await temporaryRoot();
    const cli = path.join(root, "svn.exe");
    await writeFile(cli, "");
    const service = new SvnService(runner(cli, "1.14.5"));
    const server = new WorkbenchHttpServer(service, root);
    try {
      const opened = await server.openLauncher(root);
      const url = new URL(opened.url);
      const token = url.hash.slice("#token=".length);
      const response = await fetch(`${url.origin}/api/svn-environment`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "ready",
        svnExecutable: cli,
        svnVersion: "1.14.5",
      });
    } finally {
      await server.close();
    }
  });
});
