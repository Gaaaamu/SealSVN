import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SvnRunner, type RunSvnOptions } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);

class RecordingRunner extends SvnRunner {
  readonly calls: string[][] = [];
  readonly callOptions: Array<{ hasCredentials: boolean }> = [];

  override run(args: readonly string[], options: RunSvnOptions = {}) {
    this.calls.push([...args]);
    this.callOptions.push({ hasCredentials: Boolean(options.credentials) });
    return super.run(args, options);
  }
}

describe.skipIf(!toolsAvailable)("repository status and update in an isolated repository", () => {
  let temporaryRoot = "";
  let trunkUrl = "";
  let workingCopy = "";
  let checkoutWithoutExternals = "";
  let checkoutBeforeExternals = "";
  let administrationCopy = "";
  let crossExternalAdministration = "";
  let crossExternalUrl = "";
  let service: SvnService;
  let runner: RecordingRunner;

  const run = (command: string, args: string[], cwd?: string) =>
    execFileAsync(command, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 30_000 });

  beforeAll(async () => {
    temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-repository-update-"));
    const repository = path.join(temporaryRoot, "repository");
    const seed = path.join(temporaryRoot, "seed");
    const crossExternalSeed = path.join(temporaryRoot, "cross-external-seed");
    const crossExternalRepository = path.join(temporaryRoot, "cross-external-repository");
    administrationCopy = path.join(temporaryRoot, "administration");
    crossExternalAdministration = path.join(temporaryRoot, "cross-external-administration");
    workingCopy = path.join(temporaryRoot, "working-copy");
    checkoutWithoutExternals = path.join(temporaryRoot, "without-externals");
    checkoutBeforeExternals = path.join(temporaryRoot, "before-externals");

    await mkdir(path.join(seed, "trunk"), { recursive: true });
    await mkdir(path.join(seed, "external"), { recursive: true });
    await writeFile(path.join(seed, "trunk", "main.txt"), "main r1\n", "utf8");
    await writeFile(path.join(seed, "trunk", "obsolete.txt"), "obsolete r1\n", "utf8");
    await writeFile(path.join(seed, "external", "dependency.txt"), "external r1\n", "utf8");
    await mkdir(path.join(crossExternalSeed, "trunk"), { recursive: true });
    await writeFile(path.join(crossExternalSeed, "trunk", "cross-dependency.txt"), "cross external r1\n", "utf8");

    await run(svnadmin, ["create", repository]);
    await run(svnadmin, ["create", crossExternalRepository]);
    const repositoryUrl = pathToFileURL(repository).href;
    const crossExternalRepositoryUrl = pathToFileURL(crossExternalRepository).href;
    trunkUrl = `${repositoryUrl}/trunk`;
    crossExternalUrl = `${crossExternalRepositoryUrl}/trunk`;
    await run(svn, ["import", seed, repositoryUrl, "-m", "Seed update fixtures", "--non-interactive"]);
    await run(svn, ["import", crossExternalSeed, crossExternalRepositoryUrl, "-m", "Seed cross-repository external", "--non-interactive"]);
    await run(svn, ["checkout", repositoryUrl, administrationCopy, "--non-interactive"]);
    await run(svn, ["checkout", crossExternalUrl, crossExternalAdministration, "--non-interactive"]);
    await run(
      svn,
      [
        "propset",
        "svn:externals",
        `^/external external-dir\n-r1 ^/external@1 operative-external\n^/external@1 peg-external\n${crossExternalUrl} cross-external`,
        path.join(administrationCopy, "trunk"),
      ],
      administrationCopy,
    );
    await run(svn, ["commit", path.join(administrationCopy, "trunk"), "-m", "Configure external", "--non-interactive"], administrationCopy);
    await run(
      svn,
      ["checkout", "--revision", "1", "--ignore-externals", "--non-interactive", "--", `${trunkUrl}@1`, checkoutBeforeExternals],
    );

    runner = new RecordingRunner(svn);
    service = new SvnService(runner);
  }, 60_000);

  afterAll(async () => {
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  });

  it("includes externals by default during checkout and can explicitly ignore them", async () => {
    const included = await service.previewOperation("checkout-included", temporaryRoot, undefined, {
      kind: "checkout",
      repositoryUrl: trunkUrl,
      destination: workingCopy,
      revision: "HEAD",
      depth: "infinity",
    });
    expect(included.details).toContainEqual(expect.objectContaining({ id: "externals", label: "Externals", value: "Included" }));
    await service.executeOperation("checkout-included", included.previewId);
    expect(await readFile(path.join(workingCopy, "external-dir", "dependency.txt"), "utf8")).toBe("external r1\n");
    expect(await readFile(path.join(workingCopy, "operative-external", "dependency.txt"), "utf8")).toBe("external r1\n");
    expect(await readFile(path.join(workingCopy, "peg-external", "dependency.txt"), "utf8")).toBe("external r1\n");
    expect(await readFile(path.join(workingCopy, "cross-external", "cross-dependency.txt"), "utf8")).toBe("cross external r1\n");
    const includedCommand = [...runner.calls].reverse().find((args) => args[0] === "checkout");
    expect(includedCommand).not.toContain("--ignore-externals");

    const ignored = await service.previewOperation("checkout-ignored", temporaryRoot, undefined, {
      kind: "checkout",
      repositoryUrl: trunkUrl,
      destination: checkoutWithoutExternals,
      revision: "HEAD",
      depth: "infinity",
      includeExternals: false,
    });
    expect(ignored.details).toContainEqual(expect.objectContaining({ id: "externals", label: "Externals", value: "Ignored" }));
    await service.executeOperation("checkout-ignored", ignored.previewId);
    await expect(readFile(path.join(checkoutWithoutExternals, "external-dir", "dependency.txt"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(checkoutWithoutExternals, "cross-external", "cross-dependency.txt"), "utf8"))
      .rejects.toMatchObject({ code: "ENOENT" });
    const ignoredCommand = [...runner.calls].reverse().find((args) => args[0] === "checkout");
    expect(ignoredCommand).toContain("--ignore-externals");
  }, 60_000);

  it("reports remote changes separately for the main working copy and its external", async () => {
    await writeFile(path.join(administrationCopy, "trunk", "main.txt"), "main r3\n", "utf8");
    await writeFile(path.join(administrationCopy, "external", "dependency.txt"), "external r3\n", "utf8");
    await run(
      svn,
      [
        "commit",
        path.join(administrationCopy, "trunk", "main.txt"),
        path.join(administrationCopy, "external", "dependency.txt"),
        "-m",
        "Change main and external",
        "--non-interactive",
      ],
      administrationCopy,
    );
    const crossExternalPath = path.join(crossExternalAdministration, "cross-dependency.txt");
    await writeFile(crossExternalPath, "cross external r2\n", "utf8");
    await run(svn, ["commit", crossExternalPath, "-m", "Change cross-repository external", "--non-interactive"], crossExternalAdministration);

    const localCallsStart = runner.calls.length;
    await service.status(workingCopy);
    const localStatusCall = runner.calls.slice(localCallsStart).find((args) => args[0] === "status");
    expect(localStatusCall).toContain("--ignore-externals");
    expect(localStatusCall).not.toContain("--show-updates");

    const mainOnly = await service.repositoryStatus(workingCopy, { includeExternals: false });
    expect(mainOnly.groups).toHaveLength(1);
    expect(mainOnly.groups[0]?.kind).toBe("working-copy");
    expect(mainOnly.groups[0]?.target).toMatchObject({ repositoryUrl: trunkUrl, repositoryUuid: expect.any(String) });
    expect(mainOnly.groups[0]?.items.find((item) => item.path === "main.txt")).toMatchObject({
      repositoryItemStatus: "modified",
      outOfDate: true,
    });

    const withExternals = await service.repositoryStatus(workingCopy, { includeExternals: true });
    expect(withExternals.hasRemoteChanges).toBe(true);
    const externalGroups = withExternals.groups.filter((group) => group.kind === "external");
    expect(externalGroups).toHaveLength(4);
    const externalGroup = externalGroups.find((group) => group.path === "external-dir");
    expect(externalGroup?.path).toBe("external-dir");
    expect(externalGroup?.target.repositoryUrl).toMatch(/\/external$/);
    expect(externalGroup?.target.repositoryUuid).toBe(withExternals.info.repositoryUuid);
    expect(externalGroup?.items.find((item) => item.path === "external-dir/dependency.txt")).toMatchObject({
      repositoryItemStatus: "modified",
      outOfDate: true,
    });
    const crossExternalGroup = externalGroups.find((group) => group.path === "cross-external");
    expect(crossExternalGroup?.target.repositoryUrl).toBe(crossExternalUrl);
    expect(crossExternalGroup?.target.repositoryUuid).not.toBe(withExternals.info.repositoryUuid);
    expect(crossExternalGroup?.items.find((item) => item.path === "cross-external/cross-dependency.txt")).toMatchObject({
      repositoryItemStatus: "modified",
      outOfDate: true,
    });

    const controller = new AbortController();
    controller.abort();
    await expect(service.repositoryStatus(workingCopy, {}, controller.signal)).rejects.toThrow(/cancelled/i);
  }, 60_000);

  it("pins HEAD to a numeric revision, omits working depth, and conditionally updates externals", async () => {
    const mainOnly = await service.previewOperation("update-main", temporaryRoot, workingCopy, {
      kind: "update",
      paths: ["main.txt"],
      revision: "HEAD",
      depth: "working",
      includeExternals: false,
    });
    expect(mainOnly.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "revision", label: "Revision", value: "r3" }),
      expect.objectContaining({ id: "depth", label: "Depth", value: "working" }),
      expect.objectContaining({ id: "externals", label: "Externals", value: "Ignored" }),
    ]));
    expect(mainOnly.paths).toEqual(["main.txt"]);
    await service.executeOperation("update-main", mainOnly.previewId);
    expect(await readFile(path.join(workingCopy, "main.txt"), "utf8")).toBe("main r3\n");
    expect(await readFile(path.join(workingCopy, "external-dir", "dependency.txt"), "utf8")).toBe("external r1\n");
    const mainUpdateCommand = [...runner.calls].reverse().find((args) => args[0] === "update");
    expect(mainUpdateCommand).toEqual(expect.arrayContaining(["--revision", "3", "--accept", "postpone", "--ignore-externals"]));
    expect(mainUpdateCommand).not.toContain("--depth");

    const externalUpdateCallsStart = runner.calls.length;
    const withExternal = await service.previewOperation("update-external", temporaryRoot, workingCopy, {
      kind: "update",
      revision: "HEAD",
      depth: "working",
      includeExternals: true,
    });
    expect(withExternal.paths).toEqual(["."]);
    await service.executeOperation("update-external", withExternal.previewId);
    expect(await readFile(path.join(workingCopy, "external-dir", "dependency.txt"), "utf8")).toBe("external r3\n");
    expect(await readFile(path.join(workingCopy, "operative-external", "dependency.txt"), "utf8")).toBe("external r1\n");
    expect(await readFile(path.join(workingCopy, "peg-external", "dependency.txt"), "utf8")).toBe("external r1\n");
    expect(await readFile(path.join(workingCopy, "cross-external", "cross-dependency.txt"), "utf8")).toBe("cross external r2\n");
    const externalUpdateCommands = runner.calls.slice(externalUpdateCallsStart).filter((args) => args[0] === "update");
    expect(externalUpdateCommands).toHaveLength(1);
    expect(externalUpdateCommands[0]).toEqual(expect.arrayContaining(["--revision", "3", "--accept", "postpone"]));
    expect(externalUpdateCommands[0]).not.toContain("--ignore-externals");
    expect(externalUpdateCommands[0]).not.toContain("--depth");

    const incomingPath = path.join(administrationCopy, "trunk", "incoming.txt");
    const obsoletePath = path.join(administrationCopy, "trunk", "obsolete.txt");
    const externalPath = path.join(administrationCopy, "external", "dependency.txt");
    const crossExternalPath = path.join(crossExternalAdministration, "cross-dependency.txt");
    await writeFile(incomingPath, "incoming r4\n", "utf8");
    await run(svn, ["add", "--non-interactive", "--", incomingPath], administrationCopy);
    await run(svn, ["delete", "--non-interactive", "--", obsoletePath], administrationCopy);
    await writeFile(externalPath, "external r4\n", "utf8");
    await writeFile(crossExternalPath, "cross external r3\n", "utf8");
    await run(
      svn,
      ["commit", incomingPath, obsoletePath, externalPath, "-m", "Add, delete, and change an external target", "--non-interactive"],
      administrationCopy,
    );
    await run(svn, ["commit", crossExternalPath, "-m", "Change cross-repository external again", "--non-interactive"], crossExternalAdministration);

    const selectedIncoming = await service.previewOperation("update-selected-incoming", temporaryRoot, workingCopy, {
      kind: "update",
      paths: ["incoming.txt", "obsolete.txt", "external-dir/dependency.txt", "cross-external/cross-dependency.txt"],
      revision: "HEAD",
      depth: "working",
      includeExternals: false,
    });
    expect(selectedIncoming.paths).toEqual(["cross-external/cross-dependency.txt", "external-dir/dependency.txt", "incoming.txt", "obsolete.txt"]);
    expect(selectedIncoming.details.find((detail) => detail.label === "Revision")?.value).toContain(crossExternalUrl);
    await service.executeOperation("update-selected-incoming", selectedIncoming.previewId);
    expect(await readFile(path.join(workingCopy, "incoming.txt"), "utf8")).toBe("incoming r4\n");
    await expect(readFile(path.join(workingCopy, "obsolete.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(workingCopy, "external-dir", "dependency.txt"), "utf8")).toBe("external r4\n");
    expect(await readFile(path.join(workingCopy, "cross-external", "cross-dependency.txt"), "utf8")).toBe("cross external r3\n");
  }, 60_000);

  it("lets svn merge a local edit made after preview instead of cancelling the update", async () => {
    const preview = await service.previewOperation("update-local-edit", temporaryRoot, workingCopy, {
      kind: "update",
      revision: "HEAD",
      depth: "working",
    });
    await writeFile(path.join(workingCopy, "main.txt"), "unreviewed local change\n", "utf8");
    await expect(service.executeOperation("update-local-edit", preview.previewId))
      .resolves.toMatchObject({ kind: "update" });
    expect(await readFile(path.join(workingCopy, "main.txt"), "utf8")).toBe("unreviewed local change\n");
  }, 60_000);

  it("never reads local file content to plan or revalidate an update", async () => {
    const callsStart = runner.calls.length;
    const preview = await service.previewOperation("update-no-scan", temporaryRoot, workingCopy, {
      kind: "update",
      revision: "HEAD",
      depth: "working",
      includeExternals: false,
    });
    await service.executeOperation("update-no-scan", preview.previewId);
    const subcommands = runner.calls.slice(callsStart).map((args) => args[0]);
    expect(subcommands).not.toContain("diff");
    expect(subcommands).not.toContain("status");
  }, 60_000);

  it("checks the pinned target revision for incoming external definitions before preview and execute", async () => {
    const callsStart = runner.calls.length;
    const previewCredentials = { username: "test-user", password: Buffer.from("preview-password") };
    const executeCredentials = { username: "test-user", password: Buffer.from("execute-password") };
    try {
      await expect(service.previewOperation("incoming-external-credential", temporaryRoot, checkoutBeforeExternals, {
        kind: "update",
        revision: "HEAD",
        includeExternals: true,
      }, { credentials: previewCredentials })).rejects.toThrow(/approved update revision contains SVN externals/i);

      const previewWithoutCredentials = await service.previewOperation(
        "incoming-external-late-credential",
        temporaryRoot,
        checkoutBeforeExternals,
        { kind: "update", revision: "HEAD", includeExternals: true },
      );
      await expect(service.executeOperation(
        "incoming-external-late-credential",
        previewWithoutCredentials.previewId,
        { credentials: executeCredentials },
      )).rejects.toThrow(/approved update revision contains SVN externals/i);

      const calls = runner.calls.slice(callsStart).map((args, index) => ({
        args,
        hasCredentials: runner.callOptions[callsStart + index]?.hasCredentials ?? false,
      }));
      const remoteExternalChecks = calls.filter((call) =>
        call.args[0] === "propget" && call.args.includes("svn:externals") && call.hasCredentials);
      expect(remoteExternalChecks).toHaveLength(2);
      expect(remoteExternalChecks.every((call) => call.args.includes("--depth") && call.args.includes("infinity"))).toBe(true);
      expect(calls.some((call) => call.args[0] === "update")).toBe(false);
      expect((await service.info(checkoutBeforeExternals)).revision).toBe(1);
    } finally {
      previewCredentials.password.fill(0);
      executeCredentials.password.fill(0);
    }
  }, 60_000);

  it("fails update closed without forwarding session credentials to a cross-repository external", async () => {
    const callsStart = runner.calls.length;
    const credentials = { username: "test-user", password: Buffer.from("test-password") };
    try {
      await expect(service.previewOperation("update-cross-credential", temporaryRoot, workingCopy, {
        kind: "update",
        revision: "HEAD",
        includeExternals: true,
      }, { credentials })).rejects.toThrow(/different repository or host/i);

      const calls = runner.calls.slice(callsStart).map((args, index) => ({
        args,
        hasCredentials: runner.callOptions[callsStart + index]?.hasCredentials ?? false,
      }));
      const crossExternalCalls = calls.filter((call) =>
        call.args.some((argument) => argument.includes(path.join(workingCopy, "cross-external")) || argument.includes(crossExternalUrl)));
      expect(crossExternalCalls.length).toBeGreaterThan(0);
      expect(crossExternalCalls.every((call) => !call.hasCredentials)).toBe(true);
      expect(calls.some((call) => call.args[0] === "update")).toBe(false);
    } finally {
      credentials.password.fill(0);
    }
  }, 60_000);
});
