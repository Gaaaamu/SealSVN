import { request as httpRequest } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { SvnService } from "../../server/src/svn-service.js";
import { SvnRunner, type RunSvnOptions, type SvnRunResult } from "../../server/src/svn-runner.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("SVN request cancellation", () => {
  it("passes one AbortSignal through info and the expensive diff or revision command", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-cancel-service-"));
    temporaryPaths.push(root);
    const scope = path.join(root, "trunk");
    await mkdir(scope);
    await writeFile(path.join(scope, "file.txt"), "changed", "utf8");
    const normalizedRoot = root.replaceAll("\\", "/");
    const infoXml = `<info><entry kind="dir" path="${scope}" revision="8"><url>file:///repo/trunk</url><repository><root>file:///repo</root><uuid>uuid</uuid></repository><wc-info><wcroot-abspath>${normalizedRoot}</wcroot-abspath></wc-info></entry></info>`;
    const logXml = `<log><logentry revision="8"><author>tester</author><date>2026-07-21T00:00:00Z</date><paths><path action="M" kind="file" text-mods="true" prop-mods="false">/trunk/file.txt</path></paths><msg>Update</msg></logentry></log>`;
    const commands: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    const fakeRunner = {
      executable: "svn-test",
      async run(args: readonly string[], options: RunSvnOptions = {}): Promise<SvnRunResult> {
        commands.push(args[0] ?? "");
        signals.push(options.signal);
        if (args[0] === "info") return { stdout: infoXml, stderr: "", exitCode: 0 };
        if (args[0] === "diff") return { stdout: "", stderr: "", exitCode: 0 };
        if (args[0] === "log") return { stdout: logXml, stderr: "", exitCode: 0 };
        throw new Error(`Unexpected command: ${args[0]}`);
      },
    };
    const service = new SvnService(fakeRunner);
    const controller = new AbortController();

    await service.diff(scope, "file.txt", controller.signal);
    await service.revisionDiff(scope, 8, controller.signal);
    await service.revision(scope, 8, controller.signal);

    expect(commands).toEqual(["info", "diff", "info", "diff", "info", "log"]);
    expect(signals).toHaveLength(commands.length);
    expect(signals.every((signal) => signal === controller.signal)).toBe(true);
  });

  it("does not spawn svn when cancellation already happened", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      new SvnRunner(process.execPath).run(["info"], { signal: controller.signal }),
    ).rejects.toThrow(/cancelled/i);
  });

  it("aborts the server-side task when the HTTP client disconnects", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-cancel-http-"));
    temporaryPaths.push(root);
    const info: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "test-uuid",
      revision: 1,
    };
    let startedResolve!: () => void;
    let abortedResolve!: () => void;
    const started = new Promise<void>((resolve) => { startedResolve = resolve; });
    const aborted = new Promise<void>((resolve) => { abortedResolve = resolve; });
    let observedSignal: AbortSignal | undefined;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      diff: async (_scope: string, _file: string, signal?: AbortSignal) => {
        observedSignal = signal;
        startedResolve();
        return new Promise<never>((_resolve, reject) => {
          const onAbort = () => {
            abortedResolve();
            reject(new Error("cancelled"));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    } as unknown as SvnService;
    const server = new WorkbenchHttpServer(fakeService, root);
    try {
      const opened = await server.open(root);
      const parsed = new URL(opened.url);
      const token = decodeURIComponent(parsed.hash.slice("#token=".length));
      const clientRequest = httpRequest(`${parsed.origin}/api/diff?path=file.txt`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      clientRequest.on("error", () => undefined);
      clientRequest.end();

      await started;
      clientRequest.destroy();
      await aborted;

      expect(observedSignal).toBeInstanceOf(AbortSignal);
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      await server.close();
    }
  });
});
