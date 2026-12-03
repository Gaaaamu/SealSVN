import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SvnCredentials } from "../../server/src/credentials.js";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function infoXml(scope: string, root: string, repositoryRoot: string, repositoryUrl: string, uuid: string): string {
  return `<info><entry kind="dir" path="${scope}" revision="1">
    <url>${repositoryUrl}</url>
    <repository><root>${repositoryRoot}</root><uuid>${uuid}</uuid></repository>
    <wc-info><wcroot-abspath>${root}</wcroot-abspath></wc-info>
  </entry></info>`;
}

class ExternalScopeRunner extends SvnRunner {
  readonly calls: Array<{ args: string[]; hasCredentials: boolean }> = [];

  constructor(
    private readonly mainRoot: string,
    private readonly externalRoot: string,
  ) {
    super(process.execPath);
  }

  override async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], hasCredentials: Boolean(options.credentials) });
    const target = args.at(-1) ?? "";
    if (args[0] === "info") {
      return target.includes(this.externalRoot)
        ? result(infoXml(this.externalRoot, this.externalRoot, "https://external.example/repo", "https://external.example/repo/trunk", "external-uuid"))
        : result(infoXml(this.mainRoot, this.mainRoot, "https://main.example/repo", "https://main.example/repo/trunk", "main-uuid"));
    }
    if (args[0] === "status" && target.includes(this.externalRoot)) {
      return result(`<status><target path="${this.externalRoot}"><against revision="2" /></target></status>`);
    }
    if (args[0] === "status") {
      return result(`<status><target path="${this.mainRoot}">
        <entry path="${this.externalRoot}"><wc-status item="external" props="none" revision="1" /></entry>
        <against revision="2" />
      </target></status>`);
    }
    throw new Error(`Unexpected SVN test command: ${args.join(" ")}`);
  }
}

class CheckoutExternalRunner extends SvnRunner {
  readonly calls: Array<{ args: string[]; hasCredentials: boolean }> = [];

  constructor(private readonly repositoryUrl: string) {
    super(process.execPath);
  }

  override async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
    this.calls.push({ args: [...args], hasCredentials: Boolean(options.credentials) });
    if (args[0] === "info") {
      return result(`<info><entry kind="dir" path="trunk" revision="7">
        <url>${this.repositoryUrl}</url>
        <repository><root>https://main.example/repo</root><uuid>main-uuid</uuid></repository>
      </entry></info>`);
    }
    if (args[0] === "propget") {
      return result(`<properties><target path="${this.repositoryUrl}">
        <property name="svn:externals">^/deps vendor</property>
      </target></properties>`);
    }
    throw new Error(`Unexpected SVN test command: ${args.join(" ")}`);
  }
}

function credentials(): SvnCredentials {
  return { username: "test-user", password: Buffer.from("test-password") };
}

describe("SVN external credential scope", () => {
  it("discovers externals without recursion and does not forward session credentials across repository identity", async () => {
    const mainRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-credential-scope-"));
    temporaryPaths.push(mainRoot);
    const externalRoot = path.join(mainRoot, "vendor");
    await mkdir(externalRoot);
    const runner = new ExternalScopeRunner(mainRoot, externalRoot);
    const service = new SvnService(runner);

    const snapshot = await service.repositoryStatus(mainRoot, { includeExternals: true }, { credentials: credentials() });

    expect(snapshot.groups.map((group) => group.kind)).toEqual(["working-copy", "external"]);
    const statusCalls = runner.calls.filter((call) => call.args[0] === "status");
    expect(statusCalls).toHaveLength(2);
    expect(statusCalls.every((call) => call.args.includes("--ignore-externals"))).toBe(true);
    expect(statusCalls[0]?.hasCredentials).toBe(true);
    expect(statusCalls[1]?.hasCredentials).toBe(false);
  });

  it("does not contact a checkout URL until final execution and still blocks credentials from configured externals", async () => {
    const basePath = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-credential-"));
    temporaryPaths.push(basePath);
    const repositoryUrl = "https://main.example/repo/trunk";
    const runner = new CheckoutExternalRunner(repositoryUrl);
    const service = new SvnService(runner);

    const preview = await service.previewOperation("session", basePath, undefined, {
      kind: "checkout",
      repositoryUrl,
      destination: path.join(basePath, "working-copy"),
      includeExternals: true,
    }, { credentials: credentials() });

    expect(runner.calls).toEqual([]);
    await expect(service.executeOperation("session", preview.previewId, { credentials: credentials() }))
      .rejects.toThrow(/cannot forward one session credential/i);
    expect(runner.calls.map((call) => call.args[0])).toEqual(["info", "propget"]);
    expect(runner.calls.every((call) => call.hasCredentials)).toBe(true);
  });

  it("does not recursively probe checkout externals without explicit session credentials", async () => {
    const basePath = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-no-credential-"));
    temporaryPaths.push(basePath);
    const repositoryUrl = "https://main.example/repo/trunk";
    const runner = new CheckoutExternalRunner(repositoryUrl);
    const service = new SvnService(runner);

    const preview = await service.previewOperation("session", basePath, undefined, {
      kind: "checkout",
      repositoryUrl,
      destination: path.join(basePath, "working-copy"),
    });

    expect(runner.calls).toEqual([]);
    await expect(service.executeOperation("session", preview.previewId))
      .rejects.toThrow(/unexpected SVN test command: checkout/i);
    expect(runner.calls.map((call) => call.args[0])).toEqual(["info", "checkout"]);
    expect(runner.calls.some((call) => call.args[0] === "propget")).toBe(false);
    expect(runner.calls.every((call) => !call.hasCredentials)).toBe(true);
    expect(runner.calls.at(-1)?.args).not.toContain("--ignore-externals");
  });

  it("does not forward checkout credentials when canonical repository info changes authority", async () => {
    const basePath = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-authority-"));
    temporaryPaths.push(basePath);
    const runner = new CheckoutExternalRunner("https://canonical.example/repo/trunk");
    const service = new SvnService(runner);
    const preview = await service.previewOperation("session", basePath, undefined, {
      kind: "checkout",
      repositoryUrl: "https://approved.example/repo/trunk",
      destination: path.join(basePath, "working-copy"),
      revision: "HEAD",
      depth: "infinity",
      includeExternals: true,
    }, { credentials: credentials() });

    await expect(service.executeOperation("session", preview.previewId, { credentials: credentials() }))
      .rejects.toThrow(/different authority/i);
    expect(runner.calls.map((call) => call.args[0])).toEqual(["info"]);
    expect(runner.calls[0]?.hasCredentials).toBe(true);
  });
});
