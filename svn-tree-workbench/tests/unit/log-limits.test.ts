import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import {
  LOG_STDERR_HEADROOM_BYTES,
  MAX_LOG_CHANGED_PATHS,
  MAX_LOG_COMMAND_OUTPUT_BYTES,
  MAX_LOG_ENTRIES,
  MAX_LOG_MESSAGE_CHARACTERS,
  MAX_LOG_MESSAGE_UTF8_BYTES,
  MAX_LOG_XML_BYTES,
} from "../../server/src/log-limits.js";
import { SvnService } from "../../server/src/svn-service.js";
import type {
  RunSvnOptions,
  SvnRunResult,
} from "../../server/src/svn-runner.js";
import type {
  LogEntry,
  WorkingCopyInfo,
} from "../../server/src/types.js";
import { parseLogXml } from "../../server/src/xml.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function logEntryXml(message: string, paths = "", revision = 7): string {
  return `<logentry revision="${revision}"><author>tester</author><date>2026-07-28T00:00:00Z</date><paths>${paths}</paths><msg>${message}</msg></logentry>`;
}

function logXml(message: string, paths = ""): string {
  return `<log>${logEntryXml(message, paths)}</log>`;
}

function infoXml(scope: string, workingCopyRoot: string): string {
  const xmlPath = (value: string) => value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return `<info><entry kind="dir" path="${xmlPath(scope)}" revision="7">
    <url>file:///repository/trunk</url>
    <repository><root>file:///repository</root><uuid>test-uuid</uuid></repository>
    <wc-info><wcroot-abspath>${xmlPath(workingCopyRoot)}</wcroot-abspath></wc-info>
  </entry></info>`;
}

function result(stdout: string): SvnRunResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

describe("SVN log parser resource limits", () => {
  it("pins the shared page and detail budgets including stderr headroom", () => {
    expect(MAX_LOG_XML_BYTES).toBe(16 * 1024 * 1024);
    expect(LOG_STDERR_HEADROOM_BYTES).toBe(64 * 1024);
    expect(MAX_LOG_COMMAND_OUTPUT_BYTES).toBe(MAX_LOG_XML_BYTES + LOG_STDERR_HEADROOM_BYTES);
    expect(MAX_LOG_ENTRIES).toBe(200);
    expect(MAX_LOG_CHANGED_PATHS).toBe(20_000);
    expect(MAX_LOG_MESSAGE_UTF8_BYTES).toBe(128 * 1024);
    expect(MAX_LOG_MESSAGE_CHARACTERS).toBe(100_000);
  });

  it("accepts the exact raw UTF-8 byte boundary and rejects one multibyte character over it before XML parsing", () => {
    const maxXmlBytes = 64;
    const framingBytes = Buffer.byteLength("<log></log>", "utf8");
    const contentBytes = maxXmlBytes - framingBytes;
    const multibyteCharacters = Math.floor(contentBytes / 3);
    const exactXml = `<log>${"界".repeat(multibyteCharacters)}${" ".repeat(contentBytes - multibyteCharacters * 3)}</log>`;

    expect(Buffer.byteLength(exactXml, "utf8")).toBe(maxXmlBytes);
    expect(parseLogXml(exactXml, { maxXmlBytes })).toEqual([]);

    const overLimitXml = `<log>${"界".repeat(multibyteCharacters + 1)}</log>`;
    expect(overLimitXml.length).toBeLessThan(maxXmlBytes);
    expect(Buffer.byteLength(overLimitXml, "utf8")).toBeGreaterThan(maxXmlBytes);
    expect(() => parseLogXml(overLimitXml, { maxXmlBytes }))
      .toThrow(`SVN log XML exceeded the safety limit (${maxXmlBytes} UTF-8 bytes).`);
  });

  it("bounds aggregate changed paths before creating returned LogEntry objects", () => {
    const changedPaths = [0, 1, 2]
      .map((index) => `<path action="M" kind="file">/trunk/file-${index}.txt</path>`);
    const paths = changedPaths.join("");

    expect(parseLogXml(logXml("Within limit", paths), { maxChangedPaths: 3 })[0]?.changedPaths)
      .toHaveLength(3);
    expect(() => parseLogXml(logXml("Over limit", paths), { maxChangedPaths: 2 }))
      .toThrow("SVN log changed-path count exceeded the safety limit (2 paths).");

    const aggregateAcrossEntries = `<log>${logEntryXml(
      "First",
      changedPaths.slice(0, 2).join(""),
      8,
    )}${logEntryXml("Second", changedPaths[2]!, 7)}</log>`;
    expect(() => parseLogXml(aggregateAcrossEntries, { maxChangedPaths: 2 }))
      .toThrow("SVN log changed-path count exceeded the safety limit (2 paths).");

    const defaultLimitOverflow = "<path action=\"M\" kind=\"file\">/trunk/file.txt</path>"
      .repeat(MAX_LOG_CHANGED_PATHS + 1);
    expect(() => parseLogXml(logXml("Default limit", defaultLimitOverflow)))
      .toThrow(`SVN log changed-path count exceeded the safety limit (${MAX_LOG_CHANGED_PATHS} paths).`);
  });

  it("accepts the exact entry boundary and rejects one additional entry", () => {
    const twoEntries = `<log>${logEntryXml("Second", "", 2)}${logEntryXml("First", "", 1)}</log>`;
    const threeEntries = `<log>${logEntryXml("Third", "", 3)}${logEntryXml("Second", "", 2)}${logEntryXml("First", "", 1)}</log>`;

    expect(parseLogXml(twoEntries, { maxEntries: 2 })).toHaveLength(2);
    expect(() => parseLogXml(threeEntries, { maxEntries: 2 }))
      .toThrow("SVN log entry count exceeded the safety limit (2 entries).");
  });

  it("enforces both UTF-8 byte and Unicode character boundaries for each message", () => {
    expect(parseLogXml(logXml("界界"), {
      maxMessageUtf8Bytes: 6,
      maxMessageCharacters: 2,
    })[0]?.message).toBe("界界");
    expect(() => parseLogXml(logXml("界界界"), {
      maxMessageUtf8Bytes: 8,
      maxMessageCharacters: 10,
    })).toThrow("SVN log message UTF-8 size exceeded the safety limit (8 bytes).");
    expect(parseLogXml(logXml("😀😀"), {
      maxMessageUtf8Bytes: 16,
      maxMessageCharacters: 2,
    })[0]?.message).toBe("😀😀");
    expect(() => parseLogXml(logXml("😀😀😀"), {
      maxMessageUtf8Bytes: 16,
      maxMessageCharacters: 2,
    })).toThrow("SVN log message character count exceeded the safety limit (2 Unicode characters).");
  });
});

describe("SVN log execution resource limits", () => {
  it("caps page and detail commands with the shared XML budget plus stderr headroom", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-log-runner-limit-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    const calls: Array<{ args: readonly string[]; options?: RunSvnOptions }> = [];
    const runner = {
      executable: "svn-test",
      async run(args: readonly string[], options?: RunSvnOptions): Promise<SvnRunResult> {
        calls.push({ args, ...(options ? { options } : {}) });
        if (args[0] === "info") return result(infoXml(scope, root));
        if (args[0] === "log") return result(logXml("Bounded log"));
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(runner);

    await expect(service.log(scope, 25)).resolves.toMatchObject({
      entries: [expect.objectContaining({ revision: 7 })],
    });
    await expect(service.revision(scope, 7)).resolves.toMatchObject({
      revision: 7,
      tree: [],
    });

    const logCalls = calls.filter(({ args }) => args[0] === "log");
    expect(logCalls).toHaveLength(2);
    expect(logCalls[0]?.options).toMatchObject({
      cwd: scope,
      timeoutMs: 90_000,
      maxOutputBytes: MAX_LOG_COMMAND_OUTPUT_BYTES,
    });
    expect(logCalls[1]?.options).toMatchObject({
      cwd: scope,
      timeoutMs: 60_000,
      maxOutputBytes: MAX_LOG_COMMAND_OUTPUT_BYTES,
    });
  });

  it("rechecks page and detail output when a fake runner ignores maxOutputBytes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-log-parser-limit-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    const oversizedMessage = "界".repeat(Math.floor(MAX_LOG_MESSAGE_UTF8_BYTES / 3) + 1);
    const runner = {
      executable: "svn-test",
      async run(args: readonly string[]): Promise<SvnRunResult> {
        if (args[0] === "info") return result(infoXml(scope, root));
        if (args[0] === "log") return result(logXml(oversizedMessage));
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(runner);

    await expect(service.log(scope, 25))
      .rejects.toThrow(/SVN log message UTF-8 size exceeded the safety limit/u);
    await expect(service.revision(scope, 7))
      .rejects.toThrow(/SVN log message UTF-8 size exceeded the safety limit/u);
  });
});

describe("HTTP log resource limits", () => {
  it("maps page and detail safety-limit failures to 413", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-log-limit-"));
    temporaryPaths.push(root);
    const workingCopy: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "test-uuid",
      revision: 7,
    };
    const errorMessage = `SVN log XML exceeded the safety limit (${MAX_LOG_XML_BYTES} UTF-8 bytes).`;
    const fakeService = {
      info: async () => workingCopy,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      log: async (
        _scope: string,
        _limit: number,
        _startRevision: number | undefined,
        execution?: { signal?: AbortSignal },
      ) => {
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        throw new Error(errorMessage);
      },
      revision: async (
        _scope: string,
        revision: number,
        execution?: { signal?: AbortSignal },
      ): Promise<LogEntry> => {
        expect(revision).toBe(7);
        expect(execution?.signal).toBeInstanceOf(AbortSignal);
        throw new Error(errorMessage);
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);

    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const headers = { Authorization: `Bearer ${tokenFrom(opened.url)}` };

      const pageResponse = await fetch(`${parsed.origin}/api/log`, { headers });
      expect(pageResponse.status).toBe(413);
      expect(await pageResponse.json()).toMatchObject({ error: errorMessage, code: "REQUEST_TOO_LARGE", httpStatus: 413 });

      const detailResponse = await fetch(`${parsed.origin}/api/revision/7`, { headers });
      expect(detailResponse.status).toBe(413);
      expect(await detailResponse.json()).toMatchObject({ error: errorMessage, code: "REQUEST_TOO_LARGE", httpStatus: 413 });
    } finally {
      await server.close();
    }
  });
});
