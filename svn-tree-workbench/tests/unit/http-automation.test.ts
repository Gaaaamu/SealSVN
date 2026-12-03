import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AutomationProfileStore,
  AutomationProfileStoreBusyError,
} from "../../server/src/automation-profiles.js";
import type { AutomationScriptRunner } from "../../server/src/automation-runner.js";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { ScriptPicker } from "../../server/src/script-picker.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";
import {
  workingCopyRegistryId,
  WorkingCopyRegistryStore,
} from "../../server/src/working-copy-registry.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function headers(token: string, origin: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Origin: origin };
}

describe("HTTP automation scripts", () => {
  it.each([
    ["the profile was removed", "removed"],
    ["run history persistence failed", "failed"],
  ] as const)("keeps a completed script job successful when %s", async (_label, mode) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-automation-history-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build.cmd");
    await writeFile(script, "@echo build\r\n", "utf8");
    const info: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "history-test-uuid",
      revision: 1,
    };
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const workingCopyId = workingCopyRegistryId(root);
    const profiles = new AutomationProfileStore(path.join(root, "state", "automation"));
    const added = await profiles.add(workingCopyId, script);
    const profileId = added.defaultProfileId!;
    if (mode === "failed") {
      vi.spyOn(profiles, "markRun").mockRejectedValue(new Error("simulated persistence failure"));
    }
    const runner: AutomationScriptRunner = {
      run: async (request) => {
        request.onStdoutLine("Build finished");
        if (mode === "removed") {
          await profiles.remove(workingCopyId, profileId);
        }
      },
      openForEditing: async () => undefined,
    };
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      jobs,
      new WorkingCopyRegistryStore(path.join(root, "state", "working-copies")),
      undefined,
      profiles,
      undefined,
      runner,
    );
    try {
      const opened = await server.open(root);
      const origin = new URL(opened.url).origin;
      const token = tokenFrom(opened.url);
      const started = await fetch(`${origin}/api/automation/run`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ profileId }),
      });
      expect(started.status).toBe(202);
      const { id: jobId } = await started.json() as { id: string };
      await vi.waitFor(async () => {
        const response = await fetch(`${origin}/api/jobs/${jobId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const job = await response.json() as {
          state: string;
          error?: string;
          recentEvents: Array<{ text?: string }>;
        };
        expect(job.state).toBe("succeeded");
        expect(job.error).toBeUndefined();
        expect(job.recentEvents.map((event) => event.text)).toContain(
          mode === "removed"
            ? "Automation script completed, but its profile was removed before run history could be updated."
            : "Automation script completed, but its run history could not be saved.",
        );
      });
      const currentProfiles = await profiles.list(workingCopyId);
      if (mode === "removed") {
        expect(currentProfiles.profiles).toEqual([]);
      } else {
        expect(currentProfiles.profiles[0]).not.toHaveProperty("lastRunAt");
      }
    } finally {
      await server.close();
    }
  });

  it("maps a contended automation profile transaction to HTTP 409", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-automation-busy-"));
    temporaryPaths.push(root);
    const info: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "busy-test-uuid",
      revision: 1,
    };
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const profiles = {
      rename: async () => {
        throw new AutomationProfileStoreBusyError();
      },
    } as unknown as AutomationProfileStore;
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      new WorkingCopyRegistryStore(path.join(root, "state", "working-copies")),
      undefined,
      profiles,
    );
    try {
      const opened = await server.open(root);
      const origin = new URL(opened.url).origin;
      const token = tokenFrom(opened.url);
      const response = await fetch(`${origin}/api/automation/profile`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ profileId: "busy-profile", label: "Busy profile" }),
      });
      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: "Automation profiles are busy in another SVN Tree Workbench process.",
        code: "AUTOMATION_PROFILE_STORE_BUSY",
        httpStatus: 409,
        args: {},
        fallback: "Automation profiles are busy in another SVN Tree Workbench process.",
      });
    } finally {
      await server.close();
    }
  });

  it("registers a script only through the native picker and runs the selected default in a session job", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-automation-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build.cmd");
    await writeFile(script, "@echo build\r\n", "utf8");
    const info: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "test-uuid",
      revision: 1,
    };
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    let pickerCalls = 0;
    const pickerLocales: string[] = [];
    const picker: ScriptPicker = {
      pick: async (_signal, locale) => {
        pickerCalls += 1;
        if (locale) pickerLocales.push(locale);
        return script;
      },
    };
    const runCalls: string[] = [];
    const runner: AutomationScriptRunner = {
      run: async (request) => {
        runCalls.push(request.workingDirectory);
        request.onStdoutLine("Build started");
        request.onStdoutLine("Build finished");
      },
      openForEditing: async (scriptPath) => { runCalls.push(`edit:${scriptPath}`); },
    };
    const registry = new WorkingCopyRegistryStore(path.join(root, "state", "working-copies"));
    const profiles = new AutomationProfileStore(path.join(root, "state", "automation"));
    const jobs = new OperationJobManager();
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      jobs,
      registry,
      undefined,
      profiles,
      picker,
      runner,
    );
    try {
      const opened = await server.open(root);
      const origin = new URL(opened.url).origin;
      const token = tokenFrom(opened.url);

      const forged = await fetch(`${origin}/api/automation/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ path: script }),
      });
      expect(forged.status).toBe(400);
      expect(pickerCalls).toBe(0);

      const selected = await fetch(`${origin}/api/automation/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ locale: "en-US" }),
      });
      expect(selected.status).toBe(200);
      const selection = await selected.json() as {
        cancelled: boolean;
        profiles: { defaultProfileId?: string; profiles: Array<{ id: string; label: string; scriptPath?: string }> };
      };
      expect(selection).toMatchObject({ cancelled: false, profiles: { profiles: [{ label: "build" }] } });
      expect(selection.profiles.profiles[0]).not.toHaveProperty("scriptPath");
      expect(pickerCalls).toBe(1);
      expect(pickerLocales).toEqual(["en-US"]);

      const started = await fetch(`${origin}/api/automation/run`, {
        method: "POST",
        headers: headers(token, origin),
        body: "{}",
      });
      expect(started.status).toBe(202);
      const startedJob = await started.json() as { id: string; kind: string };
      expect(startedJob.kind).toBe("automation-script");
      await vi.waitFor(async () => {
        const response = await fetch(`${origin}/api/jobs/${startedJob.id}`, { headers: { Authorization: `Bearer ${token}` } });
        const job = await response.json() as { state: string; recentEvents: Array<{ text?: string }> };
        expect(job.state).toBe("succeeded");
        expect(job.recentEvents.map((event) => event.text)).toEqual(expect.arrayContaining(["Build started", "Build finished"]));
      });
      expect(runCalls).toContain(root);

      const openedEditor = await fetch(`${origin}/api/automation/edit`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ profileId: selection.profiles.defaultProfileId }),
      });
      expect(openedEditor.status).toBe(200);
      expect(runCalls).toContain(`edit:${script}`);
    } finally {
      await server.close();
    }
  });
});
