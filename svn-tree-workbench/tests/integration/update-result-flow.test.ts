import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type {
  OperationJobEvent,
  OperationJobEventTranscriptPage,
  OperationJobSnapshot,
} from "../../server/src/operation-jobs.js";
import { SvnRunner } from "../../server/src/svn-runner.js";
import { SvnService } from "../../server/src/svn-service.js";
import type {
  ConflictInventory,
  OperationPreview,
  OperationRequest,
  WriteApprovalRequest,
} from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";
import type { WriteApprovalGate } from "../../server/src/write-approval.js";
import {
  normalizeOperationPath,
  parseOperationOutputEvents,
} from "../../ui/src/lib/operation-output.js";
import { areSvnToolsAvailable, svn, svnadmin } from "../support/svn-tools.js";

const execFileAsync = promisify(execFile);
const toolsAvailable = areSvnToolsAvailable([svn, svnadmin]);
const terminalStates = new Set(["succeeded", "failed", "cancelled"]);

const baseText = [
  "top base",
  "keep 1",
  "keep 2",
  "keep 3",
  "keep 4",
  "conflict base",
  "keep 5",
  "keep 6",
  "keep 7",
  "keep 8",
  "bottom base",
  "",
].join("\n");

function sideText(top: string, conflict: string, bottom: string): string {
  return [
    top,
    "keep 1",
    "keep 2",
    "keep 3",
    "keep 4",
    conflict,
    "keep 5",
    "keep 6",
    "keep 7",
    "keep 8",
    bottom,
    "",
  ].join("\n");
}

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function readHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function writeHeaders(token: string, origin: string): Record<string, string> {
  return {
    ...readHeaders(token),
    "Content-Type": "application/json",
    Origin: origin,
  };
}

async function responseJson<T>(response: Response): Promise<T> {
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}: ${body}`);
  }
  return JSON.parse(body) as T;
}

async function getJob(origin: string, token: string, jobId: string): Promise<OperationJobSnapshot> {
  return responseJson<OperationJobSnapshot>(
    await fetch(`${origin}/api/jobs/${encodeURIComponent(jobId)}`, {
      headers: readHeaders(token),
    }),
  );
}

async function waitForTerminalJob(
  origin: string,
  token: string,
  jobId: string,
  timeoutMs = 60_000,
): Promise<OperationJobSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let job = await getJob(origin, token, jobId);
  while (!terminalStates.has(job.state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    job = await getJob(origin, token, jobId);
  }
  if (!terminalStates.has(job.state)) throw new Error(`SVN job ${jobId} did not finish within ${timeoutMs} ms.`);
  return job;
}

async function readCompleteTranscript(
  origin: string,
  token: string,
  jobId: string,
): Promise<{ events: OperationJobEvent[]; pageCount: number }> {
  const events: OperationJobEvent[] = [];
  let afterSequence = 0;
  let pageCount = 0;
  let hasMore = true;
  while (hasMore) {
    const page = await responseJson<OperationJobEventTranscriptPage>(
      await fetch(
        `${origin}/api/jobs/${encodeURIComponent(jobId)}/events?afterSequence=${afterSequence}&limit=2`,
        { headers: readHeaders(token) },
      ),
    );
    expect(page.truncated).toBe(false);
    expect(page.requestedAfterSequence).toBe(afterSequence);
    for (const event of page.events) expect(event.sequence).toBeGreaterThan(afterSequence);
    events.push(...page.events);
    pageCount += 1;
    hasMore = page.hasMore;
    if (page.events.length > 0) {
      expect(page.nextAfterSequence).toBeGreaterThan(afterSequence);
      afterSequence = page.nextAfterSequence;
    } else {
      expect(page.hasMore).toBe(false);
    }
  }
  return { events, pageCount };
}

async function previewAndExecute(
  origin: string,
  token: string,
  request: OperationRequest,
): Promise<OperationJobSnapshot> {
  const preview = await responseJson<OperationPreview>(
    await fetch(`${origin}/api/operation/preview`, {
      method: "POST",
      headers: writeHeaders(token, origin),
      body: JSON.stringify(request),
    }),
  );
  expect(preview.kind).toBe(request.kind);
  const created = await responseJson<OperationJobSnapshot>(
    await fetch(`${origin}/api/operation/execute`, {
      method: "POST",
      headers: writeHeaders(token, origin),
      body: JSON.stringify({ previewId: preview.previewId }),
    }),
  );
  expect(created.kind).toBe(request.kind);
  return waitForTerminalJob(origin, token, created.id);
}

async function conflictInventory(origin: string, token: string): Promise<ConflictInventory> {
  return responseJson<ConflictInventory>(
    await fetch(`${origin}/api/conflicts`, { headers: readHeaders(token) }),
  );
}

describe.skipIf(!toolsAvailable)("single-window update result and quick conflict resolution", () => {
  it("retains the parent update transcript while resolving two text conflicts in place", async () => {
    let temporaryRoot = "";
    let server: WorkbenchHttpServer | undefined;
    try {
      temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "svn-tree-update-result-flow-"));
      const repository = path.join(temporaryRoot, "repository");
      const seed = path.join(temporaryRoot, "seed", "trunk");
      const adminWorkingCopy = path.join(temporaryRoot, "admin");
      const workingCopy = path.join(temporaryRoot, "wc");
      await mkdir(seed, { recursive: true });
      await Promise.all([
        writeFile(path.join(seed, "mine.txt"), baseText, "utf8"),
        writeFile(path.join(seed, "theirs.txt"), baseText, "utf8"),
      ]);

      const run = (command: string, args: string[], cwd?: string) =>
        execFileAsync(command, args, {
          cwd,
          encoding: "utf8",
          windowsHide: true,
          timeout: 30_000,
        });
      await run(svnadmin, ["create", repository]);
      const repositoryUrl = pathToFileURL(repository).href;
      const trunkUrl = `${repositoryUrl}/trunk`;
      await run(svn, ["import", path.dirname(seed), repositoryUrl, "-m", "Seed update result flow", "--non-interactive"]);
      await run(svn, ["checkout", trunkUrl, adminWorkingCopy, "--non-interactive"]);
      await run(svn, ["checkout", trunkUrl, workingCopy, "--non-interactive"]);

      for (const name of ["mine.txt", "theirs.txt"]) {
        await writeFile(
          path.join(adminWorkingCopy, name),
          sideText("incoming top", "incoming conflict", "bottom base"),
          "utf8",
        );
        await writeFile(
          path.join(workingCopy, name),
          sideText("top base", "mine conflict", "mine bottom"),
          "utf8",
        );
      }
      await run(svn, ["commit", adminWorkingCopy, "-m", "Create two incoming conflicts", "--non-interactive"]);

      const approvals: WriteApprovalRequest[] = [];
      const alwaysApprove: WriteApprovalGate = {
        approve: async (request) => {
          approvals.push(request);
        },
      };
      const service = new SvnService(new SvnRunner(svn));
      server = new WorkbenchHttpServer(
        service,
        temporaryRoot,
        undefined,
        new UiPreferenceStore(path.join(temporaryRoot, "state", "preferences.json")),
        alwaysApprove,
      );
      const opened = await server.open(workingCopy);
      const parsedUrl = new URL(opened.url);
      const origin = parsedUrl.origin;
      const token = tokenFrom(opened.url);

      const updateJob = await previewAndExecute(origin, token, {
        kind: "update",
        paths: ["."],
        revision: "HEAD",
        depth: "working",
        includeExternals: false,
      });
      expect(updateJob).toMatchObject({ kind: "update", state: "succeeded" });
      const updateTranscript = await readCompleteTranscript(origin, token, updateJob.id);
      expect(updateTranscript.pageCount).toBeGreaterThan(1);
      const pathRows = parseOperationOutputEvents(updateTranscript.events).filter((row) => row.kind === "path");
      expect(pathRows.every((row) => row.action.length > 0 && row.path.length > 0)).toBe(true);
      expect(
        pathRows
          .filter((row) => row.action === "Conflicted")
          .map((row) => normalizeOperationPath(row.path).split("/").at(-1))
          .sort(),
      ).toEqual(["mine.txt", "theirs.txt"]);

      const initialInventory = await conflictInventory(origin, token);
      expect(initialInventory.state).toBe("complete");
      expect(initialInventory.conflicts.map((target) => target.path).sort()).toEqual(["mine.txt", "theirs.txt"]);

      const resolutions = [
        {
          path: "theirs.txt",
          accept: "theirs-conflict",
          expected: sideText("incoming top", "incoming conflict", "mine bottom"),
          remaining: ["mine.txt"],
        },
        {
          path: "mine.txt",
          accept: "mine-conflict",
          expected: sideText("incoming top", "mine conflict", "mine bottom"),
          remaining: [],
        },
      ] as const;

      for (const resolution of resolutions) {
        const resolveJob = await previewAndExecute(origin, token, {
          kind: "resolve",
          paths: [resolution.path],
          accept: resolution.accept,
        });
        expect(resolveJob).toMatchObject({ kind: "resolve", state: "succeeded" });
        expect(await readFile(path.join(workingCopy, resolution.path), "utf8")).toBe(resolution.expected);

        const retainedParent = await getJob(origin, token, updateJob.id);
        expect(retainedParent).toMatchObject({
          id: updateJob.id,
          kind: "update",
          state: "succeeded",
        });
        const retainedTranscript = await readCompleteTranscript(origin, token, updateJob.id);
        expect(retainedTranscript.events).toEqual(updateTranscript.events);

        const inventory = await conflictInventory(origin, token);
        expect(inventory.state).toBe("complete");
        expect(inventory.conflicts.map((target) => target.path).sort()).toEqual([...resolution.remaining]);
      }

      expect(approvals.map((request) => request.kind)).toEqual(["update", "resolve", "resolve"]);
    } finally {
      if (server) await server.close();
      if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
