import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

class UnexpectedRemoteRunner extends SvnRunner {
  readonly calls: string[][] = [];

  constructor() {
    super(process.execPath);
  }

  override async run(args: readonly string[], _options: RunSvnOptions = {}): Promise<SvnRunResult> {
    this.calls.push([...args]);
    throw new Error(`Checkout path validation unexpectedly contacted SVN: ${args.join(" ")}`);
  }
}

class DestinationMutationRunner extends SvnRunner {
  readonly calls: string[][] = [];

  constructor(private readonly destination: string) {
    super(process.execPath);
  }

  override async run(args: readonly string[], _options: RunSvnOptions = {}): Promise<SvnRunResult> {
    this.calls.push([...args]);
    if (args[0] !== "info") {
      throw new Error(`Checkout ran after its destination changed: ${args.join(" ")}`);
    }
    await mkdir(this.destination);
    await writeFile(path.join(this.destination, "occupied.txt"), "changed during remote validation", "utf8");
    return {
      stdout: `<info><entry kind="dir" path="trunk" revision="7">
        <url>https://example.invalid/repository/trunk</url>
        <repository><root>https://example.invalid/repository</root><uuid>test-uuid</uuid></repository>
      </entry></info>`,
      stderr: "",
      exitCode: 0,
    };
  }
}

function checkoutRequest(destination: string) {
  return {
    kind: "checkout" as const,
    repositoryUrl: "https://example.invalid/repository/trunk",
    destination,
    revision: "HEAD",
    depth: "infinity",
    includeExternals: false,
  };
}

describe("checkout filesystem boundaries", () => {
  it("rejects ambiguous write URL escapes before any SVN command can run", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-url-"));
    temporaryPaths.push(root);
    const base = path.join(root, "allowed");
    await mkdir(base);
    const runner = new UnexpectedRemoteRunner();
    const service = new SvnService(runner);

    for (const unsafeEscape of ["%2e", "%2F", "%5c", "%00", "%252e"]) {
      await expect(service.previewOperation(
        `checkout-url-${unsafeEscape}`,
        base,
        undefined,
        {
          ...checkoutRequest(path.join(base, `working-copy-${unsafeEscape.replace("%", "")}`)),
          repositoryUrl: `https://example.invalid/repository/${unsafeEscape}/trunk`,
        },
      ), unsafeEscape).rejects.toThrow(/unsafe percent-encoded path/i);
    }
    expect(runner.calls).toEqual([]);
  });

  it("rejects invalid real destinations before any SVN command can run", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-boundary-"));
    temporaryPaths.push(root);
    const base = path.join(root, "allowed");
    const prefixCollision = path.join(root, "allowed-other");
    const outside = path.join(root, "outside");
    await Promise.all([
      mkdir(base),
      mkdir(prefixCollision),
      mkdir(outside),
    ]);
    const existingFile = path.join(base, "existing-file");
    const nonemptyDirectory = path.join(base, "nonempty");
    await writeFile(existingFile, "occupied", "utf8");
    await mkdir(nonemptyDirectory);
    await writeFile(path.join(nonemptyDirectory, "child.txt"), "occupied", "utf8");
    const escapedParent = path.join(base, "escaped-parent");
    await symlink(outside, escapedParent, process.platform === "win32" ? "junction" : "dir");

    const runner = new UnexpectedRemoteRunner();
    const service = new SvnService(runner);
    const preview = (destination: string) =>
      service.previewOperation("checkout-boundary", base, undefined, checkoutRequest(destination));

    await expect(preview("relative-working-copy")).rejects.toThrow(/absolute path/i);
    await expect(preview(base)).rejects.toThrow(/child of the displayed checkout base/i);
    await expect(preview(path.join(prefixCollision, "working-copy"))).rejects.toThrow(/child of the displayed checkout base/i);
    await expect(preview(path.join(base, "missing-parent", "working-copy")))
      .rejects.toThrow(/parent must be an existing directory/i);
    await expect(preview(existingFile)).rejects.toThrow(/not a directory/i);
    await expect(preview(nonemptyDirectory)).rejects.toThrow(/empty directory/i);
    await expect(preview(path.join(escapedParent, "working-copy"))).rejects.toThrow(/resolves outside/i);
    expect(runner.calls).toEqual([]);
  });

  it("accepts a missing target or existing empty directory without probing the repository", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-valid-"));
    temporaryPaths.push(root);
    const base = path.join(root, "allowed");
    const existingEmpty = path.join(base, "existing-empty");
    await mkdir(existingEmpty, { recursive: true });
    const runner = new UnexpectedRemoteRunner();
    const service = new SvnService(runner);

    const missing = await service.previewOperation(
      "checkout-missing",
      base,
      undefined,
      checkoutRequest(path.join(base, "new-working-copy")),
    );
    const empty = await service.previewOperation(
      "checkout-empty",
      base,
      undefined,
      checkoutRequest(existingEmpty),
    );

    expect(missing.paths).toEqual([path.join(base, "new-working-copy")]);
    expect(empty.paths).toEqual([existingEmpty]);
    expect(runner.calls).toEqual([]);
  });

  it("revalidates a previewed parent before contacting the repository", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-revalidate-"));
    temporaryPaths.push(root);
    const base = path.join(root, "allowed");
    const parent = path.join(base, "parent");
    const outside = path.join(root, "outside");
    await Promise.all([
      mkdir(parent, { recursive: true }),
      mkdir(outside),
    ]);
    const destination = path.join(parent, "working-copy");
    const runner = new UnexpectedRemoteRunner();
    const service = new SvnService(runner);
    const preview = await service.previewOperation(
      "checkout-revalidate",
      base,
      undefined,
      checkoutRequest(destination),
    );

    await rm(parent, { recursive: true, force: true });
    await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");

    await expect(service.executeOperation("checkout-revalidate", preview.previewId))
      .rejects.toThrow(/outside|changed/i);
    expect(runner.calls).toEqual([]);
  });

  it("revalidates the destination again after remote identity resolution and before checkout", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-checkout-remote-revalidate-"));
    temporaryPaths.push(root);
    const base = path.join(root, "allowed");
    await mkdir(base);
    const destination = path.join(base, "working-copy");
    const runner = new DestinationMutationRunner(destination);
    const service = new SvnService(runner);
    const preview = await service.previewOperation(
      "checkout-remote-revalidate",
      base,
      undefined,
      checkoutRequest(destination),
    );

    await expect(service.executeOperation("checkout-remote-revalidate", preview.previewId))
      .rejects.toThrow(/empty directory|changed during repository validation/i);
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.[0]).toBe("info");
  });
});
