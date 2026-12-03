import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner, type RunSvnOptions } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin, svnserve } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin, svnserve]);

class RecordingRunner extends SvnRunner {
  readonly calls: string[][] = [];
  readonly callOptions: Array<{ hasCredentials: boolean }> = [];

  override run(args: readonly string[], options: RunSvnOptions = {}) {
    this.calls.push([...args]);
    this.callOptions.push({ hasCredentials: Boolean(options.credentials) });
    return super.run(args, options);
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
        reject(new Error("Unable to reserve a loopback port."));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function waitForServer(child: ChildProcess, port: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`svnserve exited with code ${child.exitCode}.`);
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
  throw new Error("svnserve did not accept loopback connections.");
}

async function stopServer(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill();
  await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
}

describe.skipIf(!toolsAvailable)("SVN switch and relocate in isolated repositories", () => {
  let temporaryRoot = "";
  let fileRepositoryRoot = "";
  let svnRepositoryRoot = "";
  let mismatchRepositoryRoot = "";
  let workingCopy = "";
  let targetUsername = "";
  let targetPassword = "";
  let serverProcess: ChildProcess | undefined;
  let runner: RecordingRunner;
  let service: SvnService;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-switch-relocate-"));
    const repositoryName = "repository";
    const repositoryPath = path.join(temporaryRoot, repositoryName);
    const mismatchRepositoryPath = path.join(temporaryRoot, "mismatch-repository");
    const seed = path.join(temporaryRoot, "seed");
    const administration = path.join(temporaryRoot, "administration");
    workingCopy = path.join(temporaryRoot, "working-copy");

    await mkdir(path.join(seed, "trunk"), { recursive: true });
    await mkdir(path.join(seed, "branches"), { recursive: true });
    await mkdir(path.join(seed, "deps"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "current.txt"), "trunk content\n", "utf8");
    await writeFile(path.join(seed, "deps", "dependency.txt"), "dependency\n", "utf8");

    await run(svnadmin, ["create", repositoryPath]);
    await run(svnadmin, ["create", mismatchRepositoryPath]);
    targetUsername = "relocate-target-user";
    targetPassword = `relocate-${randomUUID().slice(0, 12)}`;
    await writeFile(
      path.join(repositoryPath, "conf", "svnserve.conf"),
      [
        "[general]",
        "anon-access = none",
        "auth-access = write",
        "password-db = passwd",
        "realm = svn-tree-relocate-auth-test",
        "",
        "[sasl]",
        "use-sasl = false",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(repositoryPath, "conf", "passwd"),
      `[users]\n${targetUsername} = ${targetPassword}\n`,
      "utf8",
    );
    fileRepositoryRoot = pathToFileURL(repositoryPath).href;
    mismatchRepositoryRoot = pathToFileURL(mismatchRepositoryPath).href;
    await run(svn, ["import", seed, fileRepositoryRoot, "-m", "Seed switch fixtures", "--non-interactive"]);
    await run(svn, ["copy", `${fileRepositoryRoot}/trunk`, `${fileRepositoryRoot}/branches/feature`, "-m", "Create feature branch", "--non-interactive"]);
    await run(svn, ["copy", `${fileRepositoryRoot}/trunk`, `${fileRepositoryRoot}/branches/with-external`, "-m", "Create external branch", "--non-interactive"]);
    await run(svn, ["mkdir", `${mismatchRepositoryRoot}/trunk`, "-m", "Seed mismatch", "--non-interactive"]);
    await run(svn, ["checkout", fileRepositoryRoot, administration, "--non-interactive"]);
    await writeFile(path.join(administration, "branches", "feature", "current.txt"), "feature content\n", "utf8");
    await writeFile(path.join(administration, "branches", "with-external", "current.txt"), "external branch\n", "utf8");
    await run(
      svn,
      ["propset", "svn:externals", "^/deps vendor", path.join(administration, "branches", "with-external")],
      administration,
    );
    await run(
      svn,
      ["propset", "svn:externals", "^/deps vendor", path.join(administration, "branches", "feature")],
      administration,
    );
    await run(
      svn,
      [
        "commit",
        path.join(administration, "branches", "feature"),
        path.join(administration, "branches", "with-external"),
        "-m",
        "Configure switch branches",
        "--non-interactive",
      ],
      administration,
    );
    await run(svn, ["checkout", `${fileRepositoryRoot}/trunk`, workingCopy, "--non-interactive"]);
    await run(svn, ["checkout", `${fileRepositoryRoot}/deps`, path.join(workingCopy, "nested-wc"), "--non-interactive"]);

    const port = await reserveLoopbackPort();
    svnRepositoryRoot = `svn://127.0.0.1:${port}/${repositoryName}`;
    serverProcess = spawn(
      svnserve,
      ["--daemon", "--foreground", "--listen-host", "127.0.0.1", "--listen-port", String(port), "--root", temporaryRoot],
      { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
    );
    await waitForServer(serverProcess, port);

    runner = new RecordingRunner(svn);
    service = new SvnService(runner);
  }, 60_000);

  afterAll(async () => {
    await stopServer(serverProcess);
    targetPassword = "";
    targetUsername = "";
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("validates switch identity, node kind, nested working copies, no-op, and credential external safety", async () => {
    await expect(service.previewOperation("switch-noop", temporaryRoot, workingCopy, {
      kind: "switch",
      repositoryUrl: `${fileRepositoryRoot}/trunk`,
    })).rejects.toThrow(/already using/i);
    const historicalPreview = await service.previewOperation("switch-same-url-historical", temporaryRoot, workingCopy, {
      kind: "switch",
      repositoryUrl: `${fileRepositoryRoot}/trunk`,
      revision: "1",
      includeExternals: false,
    });
    expect(historicalPreview.details).toContainEqual(expect.objectContaining({ id: "revision", label: "Revision", value: "r1" }));
    await expect(service.previewOperation("switch-kind", temporaryRoot, workingCopy, {
      kind: "switch",
      repositoryUrl: `${fileRepositoryRoot}/branches/feature/current.txt`,
    })).rejects.toThrow(/node kind/i);
    await expect(service.previewOperation("switch-external-wc", temporaryRoot, workingCopy, {
      kind: "switch",
      path: "nested-wc",
      repositoryUrl: `${fileRepositoryRoot}/branches/feature`,
    })).rejects.toThrow(/different working copy|SVN external/i);

    const credentials = { username: "test-user", password: Buffer.from("test-password") };
    try {
      const callsStart = runner.calls.length;
      await expect(service.previewOperation("switch-other-repository", temporaryRoot, workingCopy, {
        kind: "switch",
        repositoryUrl: `${mismatchRepositoryRoot}/trunk`,
      }, { credentials })).rejects.toThrow(/inside the active repository root/i);
      const targetCalls = runner.calls.slice(callsStart).map((args, index) => ({
        args,
        hasCredentials: runner.callOptions[callsStart + index]?.hasCredentials ?? false,
      }));
      expect(targetCalls.some((call) =>
        call.hasCredentials && call.args.some((argument) => argument.includes(mismatchRepositoryRoot)))).toBe(false);

      const encodedEscape = `${fileRepositoryRoot}/%2F..%2Fmismatch-repository/trunk`;
      const encodedCallsStart = runner.calls.length;
      await expect(service.previewOperation("switch-encoded-repository-escape", temporaryRoot, workingCopy, {
        kind: "switch",
        repositoryUrl: encodedEscape,
      }, { credentials })).rejects.toThrow(/unsafe percent-encoded path/i);
      const encodedTargetCalls = runner.calls.slice(encodedCallsStart).map((args, index) => ({
        args,
        hasCredentials: runner.callOptions[encodedCallsStart + index]?.hasCredentials ?? false,
      }));
      expect(encodedTargetCalls.some((call) =>
        call.hasCredentials && call.args.some((argument) => argument.includes(encodedEscape)))).toBe(false);

      for (const [sessionId, request] of [
        [
          "switch-double-encoded-repository-escape",
          {
            kind: "switch" as const,
            repositoryUrl: `${fileRepositoryRoot}/%252e%252e/trunk`,
          },
        ],
        [
          "relocate-encoded-repository-escape",
          {
            kind: "relocate" as const,
            fromRepositoryRoot: fileRepositoryRoot,
            toRepositoryRoot: `${svnRepositoryRoot}/%2fescape`,
          },
        ],
      ] as const) {
        const unsafeCallsStart = runner.calls.length;
        await expect(
          service.previewOperation(sessionId, temporaryRoot, workingCopy, request, { credentials }),
        ).rejects.toThrow(/unsafe percent-encoded path/i);
        expect(runner.calls.slice(unsafeCallsStart).some((args) =>
          args.some((argument) => /%(?:25|2f)/iu.test(argument)))).toBe(false);
      }

      const siblingPrefixEscape = `${fileRepositoryRoot}-evil/trunk`;
      await expect(service.previewOperation("switch-sibling-prefix-escape", temporaryRoot, workingCopy, {
        kind: "switch",
        repositoryUrl: siblingPrefixEscape,
      }, { credentials })).rejects.toThrow(/inside the active repository root/i);

      await expect(service.previewOperation("switch-credential-external", temporaryRoot, workingCopy, {
        kind: "switch",
        repositoryUrl: `${fileRepositoryRoot}/branches/with-external`,
      }, { credentials })).rejects.toThrow(/switch revision contains SVN externals/i);

      await run(
        svn,
        ["propset", "svn:externals", "^/deps local-vendor", workingCopy, "--non-interactive"],
        workingCopy,
      );
      const localExternalCallsStart = runner.calls.length;
      await expect(service.previewOperation("switch-local-credential-external", temporaryRoot, workingCopy, {
        kind: "switch",
        repositoryUrl: `${fileRepositoryRoot}/branches/feature`,
      }, { credentials })).rejects.toThrow(/local Switch path contains SVN externals/i);
      const localExternalCalls = runner.calls.slice(localExternalCallsStart).map((args, index) => ({
        args,
        hasCredentials: runner.callOptions[localExternalCallsStart + index]?.hasCredentials ?? false,
      }));
      const localPropertyCalls = localExternalCalls.filter((call) =>
        call.args[0] === "propget" && call.args.some((argument) => argument.includes(workingCopy)));
      expect(localPropertyCalls.length).toBeGreaterThan(0);
      expect(localPropertyCalls.every((call) => !call.hasCredentials)).toBe(true);
      await run(svn, ["revert", "--non-interactive", "--", workingCopy], workingCopy);
    } finally {
      credentials.password.fill(0);
    }
  }, 60_000);

  it("switches to a fixed numeric revision with postponed conflicts and returns refreshed info", async () => {
    const callsStart = runner.calls.length;
    const preview = await service.previewOperation("switch-feature", temporaryRoot, workingCopy, {
      kind: "switch",
      repositoryUrl: `${fileRepositoryRoot}/branches/feature`,
      revision: "HEAD",
      depth: "working",
      includeExternals: false,
    });
    expect(preview.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "to", label: "To", value: `${fileRepositoryRoot}/branches/feature` }),
      expect.objectContaining({ id: "externals", label: "Externals", value: "Ignored" }),
    ]));

    const result = await service.executeOperation("switch-feature", preview.previewId);
    expect(result).toMatchObject({ kind: "switch", info: { repositoryUrl: `${fileRepositoryRoot}/branches/feature` } });
    expect(await readFile(path.join(workingCopy, "current.txt"), "utf8")).toBe("feature content\n");
    const switchCall = runner.calls.slice(callsStart).find((args) => args[0] === "switch");
    expect(switchCall).toEqual(expect.arrayContaining(["--revision", expect.stringMatching(/^\d+$/), "--accept", "postpone", "--ignore-externals"]));
    expect(switchCall).not.toContain("HEAD");
  }, 60_000);

  it("keeps the original service scope when only a child path is switched", async () => {
    const preview = await service.previewOperation("switch-child", temporaryRoot, workingCopy, {
      kind: "switch",
      path: "current.txt",
      repositoryUrl: `${fileRepositoryRoot}/trunk/current.txt`,
      includeExternals: false,
    });
    const result = await service.executeOperation("switch-child", preview.previewId);
    expect(result).toMatchObject({
      kind: "switch",
      info: {
        scopePath: workingCopy,
        repositoryUrl: `${fileRepositoryRoot}/branches/feature`,
      },
    });
    expect(await readFile(path.join(workingCopy, "current.txt"), "utf8")).toBe("trunk content\n");
  }, 60_000);

  it("invalidates switch and relocate previews when local content changes", async () => {
    const switchPreview = await service.previewOperation("switch-stale", temporaryRoot, workingCopy, {
      kind: "switch",
      repositoryUrl: `${fileRepositoryRoot}/trunk`,
      includeExternals: false,
    });
    await writeFile(path.join(workingCopy, "current.txt"), "changed after switch preview\n", "utf8");
    await expect(service.executeOperation("switch-stale", switchPreview.previewId)).rejects.toThrow(/changed after preview/i);
    await run(svn, ["revert", "--non-interactive", "--", path.join(workingCopy, "current.txt")], workingCopy);

    const targetPasswordBytes = Buffer.from(targetPassword, "utf8");
    const targetCredentials = {
      username: targetUsername,
      password: targetPasswordBytes,
      repositoryRoot: svnRepositoryRoot,
    };
    try {
      const relocatePreview = await service.previewOperation("relocate-stale", temporaryRoot, workingCopy, {
        kind: "relocate",
        fromRepositoryRoot: fileRepositoryRoot,
        toRepositoryRoot: svnRepositoryRoot,
      }, { credentials: targetCredentials });
      await writeFile(path.join(workingCopy, "current.txt"), "changed after relocate preview\n", "utf8");
      await expect(service.executeOperation(
        "relocate-stale",
        relocatePreview.previewId,
        { credentials: targetCredentials },
      )).rejects.toThrow(/changed after preview/i);
      await run(svn, ["revert", "--non-interactive", "--", path.join(workingCopy, "current.txt")], workingCopy);
    } finally {
      targetPasswordBytes.fill(0);
    }
  }, 60_000);

  it("validates relocate UUID/root/read-only policy and relocates the actual working-copy root", async () => {
    const readOnly = new SvnService(new SvnRunner(svn), { readOnlyRoots: [workingCopy] });
    await expect(readOnly.previewOperation("relocate-readonly", temporaryRoot, workingCopy, {
      kind: "relocate",
      fromRepositoryRoot: fileRepositoryRoot,
      toRepositoryRoot: svnRepositoryRoot,
    })).rejects.toThrow(/read-only/i);
    const mismatchCredentials = { username: "must-not-reach-sibling-repository", password: Buffer.from("test-password") };
    const mismatchCallsStart = runner.calls.length;
    try {
      await expect(service.previewOperation("relocate-mismatch", temporaryRoot, workingCopy, {
        kind: "relocate",
        fromRepositoryRoot: fileRepositoryRoot,
        toRepositoryRoot: mismatchRepositoryRoot,
      }, { credentials: mismatchCredentials })).rejects.toThrow(/same SVN repository UUID/i);
    } finally {
      mismatchCredentials.password.fill(0);
    }
    const mismatchCalls = runner.calls.slice(mismatchCallsStart).map((args, index) => ({
      args,
      hasCredentials: runner.callOptions[mismatchCallsStart + index]?.hasCredentials ?? false,
    }));
    const mismatchTargetCalls = mismatchCalls.filter((call) =>
      call.args.some((argument) => argument.includes(mismatchRepositoryRoot)));
    expect(mismatchTargetCalls.length).toBeGreaterThan(0);
    expect(mismatchTargetCalls.every((call) => !call.hasCredentials)).toBe(true);
    const childPasswordBytes = Buffer.from(targetPassword, "utf8");
    try {
      await expect(service.previewOperation("relocate-child", temporaryRoot, workingCopy, {
        kind: "relocate",
        fromRepositoryRoot: fileRepositoryRoot,
        toRepositoryRoot: `${svnRepositoryRoot}/trunk`,
      }, {
        credentials: {
          username: targetUsername,
          password: childPasswordBytes,
          repositoryRoot: `${svnRepositoryRoot}/trunk`,
        },
      })).rejects.toThrow(/repository root/i);
    } finally {
      childPasswordBytes.fill(0);
    }

    await run(svn, ["update", "--non-interactive", "--", workingCopy], workingCopy);
    const externalRootBefore = (await run(
      svn,
      ["info", "--show-item", "repos-root-url", "--non-interactive", "--", path.join(workingCopy, "vendor")],
      workingCopy,
    )).stdout.trim();
    expect(externalRootBefore).toBe(fileRepositoryRoot);

    const callsStart = runner.calls.length;
    const credentials = {
      username: targetUsername,
      password: Buffer.from(targetPassword, "utf8"),
      repositoryRoot: svnRepositoryRoot,
    };
    let result: Awaited<ReturnType<SvnService["executeOperation"]>>;
    try {
      const preview = await service.previewOperation("relocate-success", temporaryRoot, workingCopy, {
        kind: "relocate",
        fromRepositoryRoot: fileRepositoryRoot,
        toRepositoryRoot: svnRepositoryRoot,
      }, { credentials });
      result = await service.executeOperation("relocate-success", preview.previewId, { credentials });
    } finally {
      credentials.password.fill(0);
    }
    expect(result).toMatchObject({
      kind: "relocate",
      info: {
        workingCopyRoot: workingCopy,
        repositoryRoot: svnRepositoryRoot,
        repositoryUrl: `${svnRepositoryRoot}/branches/feature`,
      },
    });
    const recorded = runner.calls.slice(callsStart).map((args, index) => ({
      args,
      hasCredentials: runner.callOptions[callsStart + index]?.hasCredentials ?? false,
    }));
    const relocateCall = recorded.find((call) => call.args[0] === "relocate")?.args;
    expect(relocateCall).toEqual(expect.arrayContaining([fileRepositoryRoot, svnRepositoryRoot, workingCopy]));
    expect(relocateCall).toEqual(expect.arrayContaining(["--ignore-externals", "--non-interactive", "--"]));
    const relocateExecution = recorded.find((call) => call.args[0] === "relocate");
    expect(relocateExecution?.hasCredentials).toBe(true);
    const targetValidationCalls = recorded.filter((call) =>
      call.args[0] === "info" && call.args.some((argument) => argument.includes(svnRepositoryRoot)));
    expect(targetValidationCalls).toHaveLength(2);
    expect(targetValidationCalls.every((call) => call.hasCredentials)).toBe(true);
    const postRelocateLocalInfo = recorded.filter((call) =>
      call.args[0] === "info" &&
      call.args.some((argument) => argument === workingCopy) &&
      call.hasCredentials);
    expect(postRelocateLocalInfo).toHaveLength(1);
    const externalRootAfter = (await run(
      svn,
      ["info", "--show-item", "repos-root-url", "--non-interactive", "--", path.join(workingCopy, "vendor")],
      workingCopy,
    )).stdout.trim();
    expect(externalRootAfter).toBe(fileRepositoryRoot);
  }, 60_000);
});
