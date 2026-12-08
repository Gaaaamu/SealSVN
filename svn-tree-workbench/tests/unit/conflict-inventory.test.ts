import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import { SvnCommandError, SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import { parseConflictStatusXml, parseExternalPathsXml } from "../../server/src/xml.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function xml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function infoXml(scopePath: string, workingCopyRoot: string, repositoryUrl: string, repositoryUuid: string): string {
  return `<info><entry kind="dir" path="${xml(scopePath)}" revision="4">
    <url>${repositoryUrl}</url>
    <repository><root>${repositoryUrl.replace(/\/trunk(?:\/.*)?$/u, "")}</root><uuid>${repositoryUuid}</uuid></repository>
    <wc-info><wcroot-abspath>${xml(workingCopyRoot)}</wcroot-abspath></wc-info>
  </entry></info>`;
}

class ConflictInventoryRunner extends SvnRunner {
  readonly calls: Array<{ args: string[]; hasCredentials: boolean }> = [];

  constructor(
    private readonly mainRoot: string,
    private readonly externalRoot: string,
    private readonly nestedRoot: string,
    private readonly failExternalStatus = false,
  ) {
    super(process.execPath);
  }

  override async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], hasCredentials: Boolean(options.credentials) });
    const target = (args.at(-1) ?? "").replace(/@$/u, "");
    if (args[0] === "info") {
      if (path.resolve(target) === path.resolve(this.nestedRoot)) {
        return result(infoXml(this.nestedRoot, this.nestedRoot, "file:///nested/trunk", "nested-uuid"));
      }
      if (path.resolve(target) === path.resolve(this.externalRoot)) {
        return result(infoXml(this.externalRoot, this.externalRoot, "file:///external/trunk", "external-uuid"));
      }
      return result(infoXml(this.mainRoot, this.mainRoot, "file:///main/trunk", "main-uuid"));
    }
    if (args[0] !== "status") throw new Error(`Unexpected SVN command: ${args.join(" ")}`);
    if (path.resolve(target) === path.resolve(this.externalRoot) && this.failExternalStatus) {
      throw new SvnCommandError("External working copy is unavailable.", 1, "unavailable");
    }
    if (path.resolve(target) === path.resolve(this.nestedRoot)) {
      return result(`<status><target path="${xml(this.nestedRoot)}">
        <entry path="${xml(path.join(this.nestedRoot, "tree.txt"))}">
          <wc-status item="normal" props="none" revision="4" tree-conflicted="true"/>
        </entry>
      </target></status>`);
    }
    if (path.resolve(target) === path.resolve(this.externalRoot)) {
      return result(`<status><target path="${xml(this.externalRoot)}">
        <entry path="${xml(path.join(this.externalRoot, "property.txt"))}">
          <wc-status item="normal" props="conflicted" revision="4"/>
        </entry>
        <entry path="${xml(this.nestedRoot)}"><wc-status item="external" props="none" revision="4"/></entry>
      </target></status>`);
    }
    return result(`<status><target path="${xml(this.mainRoot)}">
      <entry path="${xml(path.join(this.mainRoot, "main.txt"))}">
        <wc-status item="conflicted" props="none" revision="4"/>
      </entry>
      <entry path="${xml(this.externalRoot)}"><wc-status item="external" props="none" revision="4"/></entry>
    </target></status>`);
  }
}

async function fixture() {
  const mainRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-conflict-inventory-"));
  temporaryRoots.push(mainRoot);
  const externalRoot = path.join(mainRoot, "vendor");
  const nestedRoot = path.join(externalRoot, "nested");
  await mkdir(nestedRoot, { recursive: true });
  await Promise.all([
    writeFile(path.join(mainRoot, "main.txt"), "main", "utf8"),
    writeFile(path.join(externalRoot, "property.txt"), "property", "utf8"),
    writeFile(path.join(nestedRoot, "tree.txt"), "tree", "utf8"),
  ]);
  return { mainRoot, externalRoot, nestedRoot };
}

describe("owner-aware conflict inventory", () => {
  it("shares one local status per owner between Refresh local and conflict components", async () => {
    const paths = await fixture();
    const runner = new ConflictInventoryRunner(paths.mainRoot, paths.externalRoot, paths.nestedRoot);
    const service = new SvnService(runner);

    const overview = await service.refreshOverview(paths.mainRoot, { includeExternals: true }, {
      credentials: { username: "session-user", password: Buffer.from("session-password") },
    });

    expect(overview.local.state).toBe("complete");
    expect(overview.conflicts.state).toBe("complete");
    expect(overview.conflicts.conflicts.map((target) => target.path)).toEqual([
      "main.txt",
      "vendor/nested/tree.txt",
      "vendor/property.txt",
    ]);
    expect(overview.repository.snapshot?.groups.map((group) => group.path)).toEqual([".", "vendor", "vendor/nested"]);
    for (const owner of [paths.mainRoot, paths.externalRoot, paths.nestedRoot]) {
      const ownerCalls = runner.calls.filter((call) => path.resolve((call.args.at(-1) ?? "").replace(/@$/u, "")) === path.resolve(owner));
      expect(ownerCalls.filter((call) => call.args[0] === "info")).toHaveLength(1);
      expect(ownerCalls.filter((call) => call.args[0] === "status")).toHaveLength(2);
    }
    const externalRemoteCalls = runner.calls.filter((call) => (
      call.args[0] === "status"
      && call.args.includes("--show-updates")
      && path.resolve((call.args.at(-1) ?? "").replace(/@$/u, "")) !== path.resolve(paths.mainRoot)
    ));
    expect(externalRemoteCalls.every((call) => !call.hasCredentials)).toBe(true);
  });

  it("keeps conflicts inside externals when Incoming leaves externals out", async () => {
    const paths = await fixture();
    const runner = new ConflictInventoryRunner(paths.mainRoot, paths.externalRoot, paths.nestedRoot);
    const service = new SvnService(runner);

    const overview = await service.refreshOverview(paths.mainRoot, { includeExternals: false });

    // Excluding externals from Incoming must not make their conflicts look resolved.
    expect(overview.conflicts.state).toBe("complete");
    expect(overview.conflicts.conflicts.map((target) => target.path)).toEqual([
      "main.txt",
      "vendor/nested/tree.txt",
      "vendor/property.txt",
    ]);
    expect(overview.repository.snapshot?.groups.map((group) => group.path)).toEqual(["."]);
    expect(runner.calls.filter((call) => call.args[0] === "status" && call.args.includes("--show-updates"))).toHaveLength(1);
  });

  it("returns structured partial components when an external owner cannot be scanned", async () => {
    const paths = await fixture();
    const service = new SvnService(new ConflictInventoryRunner(
      paths.mainRoot,
      paths.externalRoot,
      paths.nestedRoot,
      true,
    ));

    const overview = await service.refreshOverview(paths.mainRoot, { includeExternals: true });

    expect(overview.local.state).toBe("complete");
    expect(overview.conflicts).toMatchObject({
      state: "partial",
      conflicts: [expect.objectContaining({ path: "main.txt" })],
      issues: [expect.objectContaining({ ownerPath: "vendor", stage: "status" })],
    });
    expect(overview.repository).toMatchObject({
      state: "partial",
      snapshot: expect.objectContaining({ groups: [expect.objectContaining({ path: "." })] }),
      issues: [expect.objectContaining({ component: "repository", ownerPath: "vendor", stage: "status" })],
    });
  });

  it("parses text, property, and tree conflicts separately from external placeholders", async () => {
    const paths = await fixture();
    const info = {
      scopePath: paths.mainRoot,
      workingCopyRoot: paths.mainRoot,
      repositoryRoot: "file:///main",
      repositoryUrl: "file:///main/trunk",
      repositoryUuid: "main-uuid",
      revision: 4,
    };
    const statusXml = `<status><target path="${xml(paths.mainRoot)}">
      <entry path="${xml(path.join(paths.mainRoot, "text.txt"))}">
        <wc-status item="conflicted" props="none" revision="4"/>
      </entry>
      <entry path="${xml(path.join(paths.mainRoot, "property.txt"))}">
        <wc-status item="normal" props="conflicted" revision="4"/>
      </entry>
      <entry path="${xml(path.join(paths.mainRoot, "tree.txt"))}">
        <wc-status item="normal" props="none" revision="4" tree-conflicted="true"/>
      </entry>
      <entry path="${xml(path.join(paths.mainRoot, "normal.txt"))}">
        <wc-status item="normal" props="none" revision="4"/>
      </entry>
      <entry path="${xml(paths.externalRoot)}">
        <wc-status item="external" props="none" revision="4"/>
      </entry>
    </target></status>`;

    expect(parseConflictStatusXml(statusXml, info)).toEqual([
      {
        absolutePath: path.join(paths.mainRoot, "text.txt"),
        itemStatus: "conflicted",
        propertyStatus: "none",
        treeConflicted: false,
      },
      {
        absolutePath: path.join(paths.mainRoot, "property.txt"),
        itemStatus: "normal",
        propertyStatus: "conflicted",
        treeConflicted: false,
      },
      {
        absolutePath: path.join(paths.mainRoot, "tree.txt"),
        itemStatus: "normal",
        propertyStatus: "none",
        treeConflicted: true,
      },
    ]);
    expect(parseExternalPathsXml(statusXml, info)).toEqual([paths.externalRoot]);
  });

  it("scans the primary working copy and nested externals separately without forwarding credentials", async () => {
    const paths = await fixture();
    const runner = new ConflictInventoryRunner(paths.mainRoot, paths.externalRoot, paths.nestedRoot);
    const service = new SvnService(runner);
    const credentials: SvnCredentials = { username: "primary-user", password: Buffer.from("secret") };

    const inventory = await service.conflicts(paths.mainRoot, { credentials });

    expect(inventory.state).toBe("complete");
    expect(inventory.issues).toEqual([]);
    expect(inventory.conflicts).toEqual([
      expect.objectContaining({
        path: "main.txt",
        itemStatus: "conflicted",
        owner: expect.objectContaining({ kind: "working-copy", path: "." }),
      }),
      expect.objectContaining({
        path: "vendor/nested/tree.txt",
        treeConflicted: true,
        owner: expect.objectContaining({ kind: "external", path: "vendor/nested", workingCopyRoot: paths.nestedRoot }),
      }),
      expect.objectContaining({
        path: "vendor/property.txt",
        itemStatus: "normal",
        propertyStatus: "conflicted",
        owner: expect.objectContaining({ kind: "external", path: "vendor", workingCopyRoot: paths.externalRoot }),
      }),
    ]);
    const statusCalls = runner.calls.filter(({ args }) => args[0] === "status");
    expect(statusCalls).toHaveLength(3);
    expect(statusCalls.every(({ args }) => args.includes("--ignore-externals"))).toBe(true);
    expect(runner.calls.every(({ hasCredentials }) => !hasCredentials)).toBe(true);
  });

  it("returns a partial inventory instead of reporting clean when one external cannot be scanned", async () => {
    const paths = await fixture();
    const runner = new ConflictInventoryRunner(paths.mainRoot, paths.externalRoot, paths.nestedRoot, true);
    const service = new SvnService(runner);

    const inventory = await service.conflicts(paths.mainRoot);

    expect(inventory.state).toBe("partial");
    expect(inventory.conflicts.map(({ path: conflictPath }) => conflictPath)).toEqual(["main.txt"]);
    expect(inventory.issues).toEqual([
      expect.objectContaining({
        ownerKind: "external",
        ownerPath: "vendor",
        stage: "status",
        message: expect.stringMatching(/unavailable/i),
      }),
    ]);
  });
});
