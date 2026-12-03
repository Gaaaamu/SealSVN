import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertRefreshOverviewXmlWithinLimits,
  assertSingleInfoXmlWithinLimits,
  assertStatusResultWithinLimits,
  assertStatusXmlWithinLimits,
  mapWithConcurrencyLimit,
  MAX_SINGLE_INFO_XML_BYTES,
  MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES,
  MAX_REPOSITORY_EXTERNAL_OWNERS,
  MAX_REFRESH_OVERVIEW_XML_BYTES,
  MAX_STATUS_COMMAND_OUTPUT_BYTES,
  MAX_STATUS_RESULT_ITEMS,
  MAX_STATUS_XML_BYTES,
  MAX_STATUS_XML_ENTRIES,
} from "../../server/src/status-limits.js";
import type {
  RunSvnOptions,
  SvnRunResult,
  SvnRunnerClient,
} from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import {
  parseConflictStatusXml,
  parseExternalPathsXml,
  parseRepositoryStatusXml,
  parseStatusPathKindsXml,
  parseStatusXml,
  statusStructureFingerprint,
} from "../../server/src/xml.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

const info: WorkingCopyInfo = {
  scopePath: path.resolve("status-limit-scope"),
  workingCopyRoot: path.resolve("status-limit-scope"),
  repositoryRoot: "file:///repository",
  repositoryUrl: "file:///repository/trunk",
  repositoryUuid: "test-uuid",
  revision: 1,
};

function xml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function infoXml(scope: string, workingCopyRoot = scope): string {
  return `<info><entry kind="dir" path="${xml(scope)}" revision="1">
    <url>file:///repository/trunk</url>
    <repository><root>file:///repository</root><uuid>test-uuid</uuid></repository>
    <wc-info><wcroot-abspath>${xml(workingCopyRoot)}</wcroot-abspath></wc-info>
  </entry></info>`;
}

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

describe("status XML resource limits", () => {
  it("checks UTF-8 bytes before parsing status and single-target info XML", () => {
    expect(() => assertStatusXmlWithinLimits("界".repeat(Math.floor(MAX_STATUS_XML_BYTES / 3)))).not.toThrow();
    expect(() => assertStatusXmlWithinLimits(`界${"x".repeat(MAX_STATUS_XML_BYTES - 2)}`))
      .toThrow(/exceeded the safety limit/);
    expect(() => assertSingleInfoXmlWithinLimits("x".repeat(MAX_SINGLE_INFO_XML_BYTES))).not.toThrow();
    expect(() => assertSingleInfoXmlWithinLimits(`界${"x".repeat(MAX_SINGLE_INFO_XML_BYTES - 2)}`))
      .toThrow(/exceeded the safety limit/);
  });

  it("rejects raw entry and returned-item counts above their independent budgets", () => {
    const tooManyEntries = `<status><target>${"<entry/>".repeat(MAX_STATUS_XML_ENTRIES + 1)}</target></status>`;
    expect(() => assertStatusXmlWithinLimits(tooManyEntries)).toThrow(/exceeded the safety limit/);
    expect(() => assertStatusResultWithinLimits(MAX_STATUS_RESULT_ITEMS)).not.toThrow();
    expect(() => assertStatusResultWithinLimits(MAX_STATUS_RESULT_ITEMS + 1))
      .toThrow(/exceeded the safety limit/);
  });

  it("uses one bounded XML budget across a refresh overview", () => {
    expect(() => assertRefreshOverviewXmlWithinLimits(MAX_REFRESH_OVERVIEW_XML_BYTES)).not.toThrow();
    expect(() => assertRefreshOverviewXmlWithinLimits(MAX_REFRESH_OVERVIEW_XML_BYTES + 1))
      .toThrow(/aggregate XML exceeded the safety limit/);
  });

  it("accepts exactly 512 external paths and rejects a 513th before publication", () => {
    const externalXml = (count: number) => `<status><target>${Array.from(
      { length: count },
      (_, index) => `<entry path="external-${index}"><wc-status item="external" props="none"/></entry>`,
    ).join("")}</target></status>`;
    expect(parseExternalPathsXml(externalXml(MAX_REPOSITORY_EXTERNAL_OWNERS), info, MAX_REPOSITORY_EXTERNAL_OWNERS))
      .toHaveLength(MAX_REPOSITORY_EXTERNAL_OWNERS);
    expect(() => parseExternalPathsXml(
      externalXml(MAX_REPOSITORY_EXTERNAL_OWNERS + 1),
      info,
      MAX_REPOSITORY_EXTERNAL_OWNERS,
    )).toThrow(/exceeded the safety limit/);
  });

  it("applies the raw entry budget to every status-family parser before XML parsing", async () => {
    const xml = `<status><target>${"<entry/>".repeat(MAX_STATUS_XML_ENTRIES + 1)}</target></status>`;
    const calls: Array<() => unknown> = [
      () => parseStatusPathKindsXml(xml, info),
      () => statusStructureFingerprint(xml, info),
      () => parseStatusXml(xml, info),
      () => parseConflictStatusXml(xml, info),
      () => parseRepositoryStatusXml(xml, info, true),
      () => parseExternalPathsXml(xml, info),
    ];
    for (const call of calls) {
      await expect(Promise.resolve().then(() => call())).rejects.toThrow(/exceeded the safety limit/);
    }
  });

  it("rejects more relevant status items before any filesystem inspection", async () => {
    const entries = Array.from(
      { length: MAX_STATUS_RESULT_ITEMS + 1 },
      (_, index) => `<entry path="missing-${index}"><wc-status item="modified" props="none"/></entry>`,
    ).join("");
    await expect(parseStatusXml(`<status><target>${entries}</target></status>`, info))
      .rejects.toThrow(/exceeded the safety limit/);
    await expect(parseRepositoryStatusXml(`<status><target>${entries}</target></status>`, info, true))
      .rejects.toThrow(/exceeded the safety limit/);
  });

  it("plans all repository targets before starting any bounded filesystem inspection", async () => {
    const firstTarget = Array.from(
      { length: Math.floor(MAX_STATUS_RESULT_ITEMS / 2) + 1 },
      (_, index) => `<entry path="first-missing-${index}"><wc-status item="modified" props="none"/></entry>`,
    ).join("");
    const secondTarget = Array.from(
      { length: Math.ceil(MAX_STATUS_RESULT_ITEMS / 2) },
      (_, index) => `<entry path="second-missing-${index}"><wc-status item="modified" props="none"/></entry>`,
    ).join("");
    let inspectionCount = 0;
    await expect(parseRepositoryStatusXml(
      `<status><target path="first">${firstTarget}</target><target path="second">${secondTarget}</target></status>`,
      info,
      true,
      info,
      {
        inspect: async () => {
          inspectionCount += 1;
          return { isDirectory: false };
        },
      },
    )).rejects.toThrow(/exceeded the safety limit/);
    expect(inspectionCount).toBe(0);
  });

  it("limits concurrent work, preserves order, and drains active workers after the first failure", async () => {
    let active = 0;
    let peak = 0;
    let completed = 0;
    const failure = new Error("mapper failed");
    const values = Array.from({ length: 100 }, (_, index) => index);
    await expect(mapWithConcurrencyLimit(values, 8, async (value) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active -= 1;
      completed += 1;
      if (value === 3) throw failure;
      return value * 2;
    })).rejects.toBe(failure);
    expect(peak).toBe(8);
    expect(active).toBe(0);
    expect(completed).toBeLessThan(values.length);

    await expect(mapWithConcurrencyLimit([3, 1, 2], 2, async (value) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return value * 2;
    })).resolves.toEqual([6, 2, 4]);
  });

  it("sets runner headroom on status XML and a separate cap on single-target info", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-runner-limit-"));
    temporaryPaths.push(root);
    const missingDirectory = path.join(root, "missing-directory");
    const calls: Array<{ args: string[]; options: RunSvnOptions }> = [];
    const runner: SvnRunnerClient = {
      executable: "svn-test",
      async run(args, options = {}) {
        calls.push({ args: [...args], options });
        if (args[0] === "info" && args.includes("--depth")) {
          return result(`<info><entry kind="dir" path="${xml(missingDirectory)}" revision="1"/></info>`);
        }
        if (args[0] === "info") return result(infoXml(root));
        if (args[0] === "status") {
          return result(`<status><target path="${xml(root)}">
            <entry path="${xml(missingDirectory)}"><wc-status item="missing" props="none" revision="1"/></entry>
          </target></status>`);
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(runner);

    await service.status(root);
    await service.repositoryStatus(root);

    const singleInfoCalls = calls.filter((call) => call.args[0] === "info" && !call.args.includes("--depth"));
    const multiInfoCall = calls.find((call) => call.args[0] === "info" && call.args.includes("--depth"));
    const statusCalls = calls.filter((call) => call.args[0] === "status");
    expect(singleInfoCalls).toHaveLength(2);
    expect(singleInfoCalls.every((call) =>
      call.options.maxOutputBytes === MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES)).toBe(true);
    expect(multiInfoCall?.options.maxOutputBytes).toBe(MAX_STATUS_COMMAND_OUTPUT_BYTES);
    expect(statusCalls).toHaveLength(2);
    expect(statusCalls.every((call) =>
      call.options.maxOutputBytes === MAX_STATUS_COMMAND_OUTPUT_BYTES)).toBe(true);
  });

  it("enforces one returned-item budget across primary and external repository XML", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-status-aggregate-limit-"));
    temporaryPaths.push(root);
    const external = path.join(root, "external");
    await mkdir(external);
    const primaryEntries = Array.from(
      { length: MAX_STATUS_RESULT_ITEMS },
      () => `<entry path="${xml(path.join(root, "missing.txt"))}"><wc-status item="modified" props="none"/></entry>`,
    ).join("");
    const runner: SvnRunnerClient = {
      executable: "svn-test",
      async run(args) {
        const target = args.at(-1) ?? "";
        if (args[0] === "info") return result(infoXml(target.includes(external) ? external : root));
        if (args[0] === "status" && target.includes(external)) {
          return result(`<status><target path="${xml(external)}">
            <entry path="${xml(path.join(external, "missing.txt"))}"><wc-status item="modified" props="none"/></entry>
          </target></status>`);
        }
        if (args[0] === "status") {
          return result(`<status><target path="${xml(root)}">${primaryEntries}
            <entry path="${xml(external)}"><wc-status item="external" props="none"/></entry>
          </target></status>`);
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };

    await expect(new SvnService(runner).repositoryStatus(root, { includeExternals: true }))
      .rejects.toThrow(/aggregate result exceeded the safety limit/);
  });

  it("caps update-safety external discovery before its owner queue can grow without bound", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-external-owner-limit-"));
    temporaryPaths.push(root);
    const externalPaths = Array.from(
      { length: MAX_REPOSITORY_EXTERNAL_OWNERS + 1 },
      (_, index) => path.join(root, `external-${index}`),
    );
    await Promise.all(externalPaths.map((externalPath) => mkdir(externalPath)));
    const externalEntries = externalPaths
      .map((externalPath) =>
        `<entry path="${xml(externalPath)}"><wc-status item="external" props="none"/></entry>`)
      .join("");
    let externalInfoCalls = 0;
    const runner: SvnRunnerClient = {
      executable: "svn-test",
      async run(args) {
        const target = path.resolve(args.at(-1) ?? root);
        if (args[0] === "info") {
          externalInfoCalls += 1;
          return result(infoXml(target));
        }
        if (args[0] === "status") {
          return result(`<status><target path="${xml(root)}">${externalEntries}</target></status>`);
        }
        if (args[0] === "propget") return result("<properties/>");
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(runner);
    const discover = (
      service as unknown as {
        discoverCheckedOutExternals(
          primary: WorkingCopyInfo,
          execution: Record<string, never>,
        ): Promise<unknown>;
      }
    ).discoverCheckedOutExternals.bind(service);

    await expect(discover({
      ...info,
      scopePath: root,
      workingCopyRoot: root,
    }, {})).rejects.toThrow(/exceeded the safety limit/);
    expect(externalInfoCalls).toBe(0);
  });

  it("rejects 513 external paths from primary repository XML before querying any external", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-primary-external-limit-"));
    temporaryPaths.push(root);
    const entries = Array.from(
      { length: MAX_REPOSITORY_EXTERNAL_OWNERS + 1 },
      (_, index) =>
        `<entry path="${xml(path.join(root, `external-${index}`))}"><wc-status item="external" props="none"/></entry>`,
    ).join("");
    let infoCalls = 0;
    let statusCalls = 0;
    const runner: SvnRunnerClient = {
      executable: "svn-test",
      async run(args) {
        if (args[0] === "info") {
          infoCalls += 1;
          return result(infoXml(root));
        }
        if (args[0] === "status") {
          statusCalls += 1;
          return result(`<status><target path="${xml(root)}">${entries}</target></status>`);
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };

    await expect(new SvnService(runner).repositoryStatus(root, { includeExternals: true }))
      .rejects.toThrow(/external status result exceeded the safety limit/);
    expect(infoCalls).toBe(1);
    expect(statusCalls).toBe(1);
  });

  it("rejects a 513th nested repository external before adding it to the global queue", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-nested-external-limit-"));
    temporaryPaths.push(root);
    const externalPaths = Array.from(
      { length: MAX_REPOSITORY_EXTERNAL_OWNERS + 1 },
      (_, index) => path.join(root, `external-${index}`),
    );
    await Promise.all(externalPaths.map((externalPath) => mkdir(externalPath)));
    let infoCalls = 0;
    let statusCalls = 0;
    const runner: SvnRunnerClient = {
      executable: "svn-test",
      async run(args) {
        const target = path.resolve(args.at(-1) ?? root);
        if (args[0] === "info") {
          infoCalls += 1;
          return result(infoXml(target));
        }
        if (args[0] === "status") {
          statusCalls += 1;
          const currentIndex = externalPaths.findIndex((externalPath) =>
            path.resolve(externalPath) === target);
          const nextPath = currentIndex < 0 ? externalPaths[0] : externalPaths[currentIndex + 1];
          return result(`<status><target path="${xml(target)}">${
            nextPath
              ? `<entry path="${xml(nextPath)}"><wc-status item="external" props="none"/></entry>`
              : ""
          }</target></status>`);
        }
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };

    await expect(new SvnService(runner).repositoryStatus(root, { includeExternals: true }))
      .rejects.toThrow(/external owners exceeded the safety limit/);
    expect(infoCalls).toBe(1 + MAX_REPOSITORY_EXTERNAL_OWNERS);
    expect(statusCalls).toBe(1 + MAX_REPOSITORY_EXTERNAL_OWNERS);
  });
});
