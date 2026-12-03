import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnCommandError, SvnRunner } from "../../server/src/svn-runner.js";
import { areSvnToolsAvailable, svn, svnadmin, svnserve } from "../support/svn-tools.js";

const toolsAvailable = areSvnToolsAvailable([svn, svnadmin, svnserve]);

function runProcess(command: string, args: string[], cwd?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const stderr: Buffer[] = [];
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (exitCode) => {
      if (exitCode === 0) resolve();
      else reject(new Error(`${path.basename(command)} exited with code ${exitCode}: ${Buffer.concat(stderr).toString("utf8").trim()}`));
    });
  });
}

async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Unable to reserve a loopback port for the test svnserve process."));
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
      throw new Error(`The test svnserve process exited before accepting connections (code ${child.exitCode}).`);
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
  throw new Error(`The test svnserve process did not accept connections on loopback port ${port}.`);
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
}

describe.skipIf(!toolsAvailable)("SvnRunner authenticated svnserve flow", () => {
  let temporaryRoot = "";
  let repositoryUrl = "";
  let checkoutPath = "";
  let username = "";
  let password = "";
  let serverProcess: ChildProcess | undefined;
  let serverStderr = "";
  const runner = new SvnRunner(svn);

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-runner-auth-"));
    const repositoryName = "fixture-repository";
    const repositoryPath = path.join(temporaryRoot, repositoryName);
    checkoutPath = path.join(temporaryRoot, "authenticated-checkout");
    username = "runner-test-user";
    password = `test-${randomUUID().slice(0, 8)}`;

    await runProcess(svnadmin, ["create", repositoryPath]);
    await writeFile(
      path.join(repositoryPath, "conf", "svnserve.conf"),
      [
        "[general]",
        "anon-access = none",
        "auth-access = write",
        "password-db = passwd",
        "realm = svn-runner-authentication-test",
        "",
        "[sasl]",
        "use-sasl = false",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(path.join(repositoryPath, "conf", "passwd"), `[users]\n${username} = ${password}\n`, "utf8");

    const port = await reserveLoopbackPort();
    repositoryUrl = `svn://127.0.0.1:${port}/${repositoryName}`;
    serverProcess = spawn(
      svnserve,
      ["--daemon", "--foreground", "--listen-host", "127.0.0.1", "--listen-port", String(port), "--root", temporaryRoot],
      { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
    );
    serverProcess.stderr?.on("data", (chunk: Buffer) => {
      serverStderr += chunk.toString("utf8");
    });
    await waitForLoopbackServer(serverProcess, port);
  }, 30_000);

  afterAll(async () => {
    await stopProcess(serverProcess);
    password = "";
    username = "";
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("provides credentials through stdin for authenticated mkdir, info, and checkout", async () => {
    const passwordBytes = Buffer.from(password, "utf8");
    const credentials = { username, password: passwordBytes };
    try {
      await runner.run(
        ["mkdir", `${repositoryUrl}/trunk`, "--message", "Create authenticated fixture", "--non-interactive"],
        { credentials },
      );

      const info = await runner.run(["info", `${repositoryUrl}/trunk`, "--xml", "--non-interactive"], { credentials });
      expect(info.stdout).toContain("<info>");
      expect(info.stdout).toContain(`${repositoryUrl}/trunk`);

      const checkout = await runner.run(
        ["checkout", `${repositoryUrl}/trunk`, checkoutPath, "--non-interactive"],
        { credentials },
      );
      expect(checkout.stdout).toMatch(/Checked out revision 1/i);
      expect((await stat(path.join(checkoutPath, ".svn"))).isDirectory()).toBe(true);
      expect(serverStderr).toBe("");
    } finally {
      passwordBytes.fill(0);
    }
  }, 30_000);

  it("rejects an incorrect password without echoing it", async () => {
    const incorrectPassword = `incorrect-${randomUUID()}`;
    const incorrectPasswordBytes = Buffer.from(incorrectPassword, "utf8");
    let failure: unknown;
    try {
      await runner.run(["info", `${repositoryUrl}/trunk`, "--xml", "--non-interactive"], {
        credentials: { username, password: incorrectPasswordBytes },
      });
    } catch (error) {
      failure = error;
    } finally {
      incorrectPasswordBytes.fill(0);
    }

    expect(failure).toBeInstanceOf(SvnCommandError);
    const svnFailure = failure as SvnCommandError;
    expect(`${svnFailure.message}\n${svnFailure.stderr}`).toMatch(/authentication|authorization|password|E170001/i);
    expect(`${svnFailure.message}\n${svnFailure.stderr}`).not.toContain(incorrectPassword);
  });
});
