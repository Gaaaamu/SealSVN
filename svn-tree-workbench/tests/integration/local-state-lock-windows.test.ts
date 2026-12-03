import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const namespace = "svn-tree-workbench-registry";
let temporaryRoot = "";
let childEntry = "";

interface ChildRun {
  child: ChildProcess;
  stdout: string;
  stderr: string;
  acquired: Promise<void>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function launch(identityPath: string, endpoint = namespace, holdMs = 0, timeoutMs = 1_000): ChildRun {
  const child = spawn(process.execPath, [childEntry, identityPath, endpoint, String(holdMs), String(timeoutMs)], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  let stdout = "";
  let stderr = "";
  let acquiredResolve!: () => void;
  let acquiredReject!: (reason: Error) => void;
  const acquired = new Promise<void>((resolve, reject) => {
    acquiredResolve = resolve;
    acquiredReject = reject;
  });
  void acquired.catch(() => undefined);
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += Buffer.from(chunk).toString("utf8");
    if (stdout.includes("LOCK_ACQUIRED\n")) acquiredResolve();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += Buffer.from(chunk).toString("utf8");
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("error", (error) => {
      acquiredReject(error);
      resolve({ code: 1, signal: null });
    });
    child.once("exit", (code, signal) => {
      if (!stdout.includes("LOCK_ACQUIRED\n")) {
        acquiredReject(new Error(`Lock child exited before acquisition: ${stderr || code || signal || "unknown"}`));
      }
      resolve({ code, signal });
    });
  });
  return {
    child,
    get stdout() { return stdout; },
    get stderr() { return stderr; },
    acquired,
    exited,
  };
}

describe.runIf(process.platform === "win32")("Windows named-pipe state lock across processes", () => {
  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-state-lock-child-"));
    childEntry = path.join(temporaryRoot, "lock-child.mjs");
    await build({
      entryPoints: [path.join(root, "tests", "support", "local-state-lock-child.ts")],
      outfile: childEntry,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      legalComments: "none",
    });
  });

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("reports Busy to a competing process and permits acquisition after owner exit", async () => {
    const identity = `C:\\state\\cross-process-${process.pid}-${Date.now()}`;
    const owner = launch(identity, namespace, 5_000, 1_000);
    await owner.acquired;
    const contender = launch(identity, namespace, 0, 500);
    const contenderResult = await contender.exited;
    expect(contenderResult.code).toBe(1);
    expect(contender.stderr).toContain("LOCK_BUSY");
    owner.child.kill();
    await owner.exited;

    const successor = launch(identity, namespace, 0, 1_000);
    await successor.acquired;
    expect((await successor.exited).code).toBe(0);
  }, 30_000);

  it("allows independent identities and namespaces while another owner is active", async () => {
    const owner = launch(`C:\\state\\owner-${process.pid}-${Date.now()}`, namespace, 300, 1_000);
    await owner.acquired;
    const independent = launch(
      `C:\\state\\independent-${process.pid}-${Date.now()}`,
      "svn-tree-workbench-automation-profile",
      0,
      1_000,
    );
    await independent.acquired;
    expect((await independent.exited).code).toBe(0);
    expect((await owner.exited).code).toBe(0);
  }, 30_000);

  it("releases the named pipe after normal owner completion", async () => {
    const identity = `C:\\state\\normal-${process.pid}-${Date.now()}`;
    const owner = launch(identity, namespace, 300, 1_000);
    await owner.acquired;
    expect((await owner.exited).code).toBe(0);

    const successor = launch(identity, namespace, 0, 1_000);
    await successor.acquired;
    expect((await successor.exited).code).toBe(0);
  }, 30_000);
});
