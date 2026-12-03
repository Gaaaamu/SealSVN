import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import { OperationJobManager } from "../../server/src/operation-jobs.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";
import {
  WorkingCopyRegistryStore,
  workingCopyRegistryId,
  type PreparedWorkingCopyRegistryInfo,
} from "../../server/src/working-copy-registry.js";
import {
  WorkingCopyPickerBusyError,
  type WorkingCopyPicker,
} from "../../server/src/working-copy-picker.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

function tokenFrom(url: string): string {
  return decodeURIComponent(new URL(url).hash.slice("#token=".length));
}

function headers(token: string, origin?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...(origin ? { Origin: origin, "Content-Type": "application/json" } : {}),
  };
}

describe("multi-working-copy HTTP sessions", () => {
  it("reports the newest activity when consecutive jobs share a timestamp", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-activity-order-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    await mkdir(workingCopyRoot);
    const workingCopyInfo: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: "svn://example.test/project/trunk",
      repositoryUuid: "repository",
      revision: 1,
    };
    const fakeService = {
      info: async () => ({ ...workingCopyInfo }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const jobs = new OperationJobManager({
      now: () => Date.UTC(2026, 6, 24, 0, 0, 0),
    });
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      jobs,
      new WorkingCopyRegistryStore(path.join(root, "state")),
    );

    try {
      const opened = await server.open(workingCopyRoot);
      const first = jobs.create({
        sessionId: opened.session.id,
        kind: "update",
        run: async () => ({ kind: "update" }),
      });
      await vi.waitFor(() => expect(jobs.get(opened.session.id, first.id).state).toBe("succeeded"));
      const second = jobs.create({
        sessionId: opened.session.id,
        kind: "commit",
        run: async () => ({ kind: "commit" }),
      });
      await vi.waitFor(() => expect(jobs.get(opened.session.id, second.id).state).toBe("succeeded"));

      expect(second.createdAt).toBe(first.createdAt);
      const response = await fetch(`${new URL(opened.url).origin}/api/working-copies`, {
        headers: headers(tokenFrom(opened.url)),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as {
        entries: Array<{ id: string; activity?: { jobId: string; kind: string; state: string } }>;
      };
      expect(body.entries.find((entry) => entry.id === opened.session.workingCopyId)?.activity).toMatchObject({
        jobId: second.id,
        kind: "commit",
        state: "succeeded",
      });
    } finally {
      await server.close();
    }
  });

  it("keeps an externally forgotten active session visible as a transient entry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-external-forget-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    const registryDirectory = path.join(root, "state");
    await mkdir(workingCopyRoot);
    const workingCopyInfo: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: "svn://example.test/project/trunk",
      repositoryUuid: "repository",
      revision: 1,
    };
    const fakeService = {
      info: async () => ({ ...workingCopyInfo }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(registryDirectory);
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
    );

    try {
      const opened = await server.open(workingCopyRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const workingCopyId = opened.session.workingCopyId!;
      expect(await new WorkingCopyRegistryStore(registryDirectory).forget(workingCopyId)).toBe(true);

      const response = await fetch(`${origin}/api/working-copies`, {
        headers: headers(token),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        activeWorkingCopyId: workingCopyId,
        entries: [{
          id: workingCopyId,
          workingCopyRoot: path.normalize(workingCopyRoot),
          sessionOpen: true,
          registrationMissing: true,
        }],
      });
      expect((await fetch(`${origin}/api/session`, {
        headers: headers(token),
      })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("switches by issuing an isolated token without rebinding the original session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copies-"));
    temporaryPaths.push(root);
    const firstRoot = path.join(root, "first-copy");
    const secondRoot = path.join(root, "second-copy");
    await Promise.all([mkdir(firstRoot), mkdir(secondRoot)]);
    await writeFile(path.join(secondRoot, "sentinel.txt"), "keep", "utf8");
    const infos = new Map<string, WorkingCopyInfo>([
      [path.normalize(firstRoot), {
        scopePath: firstRoot,
        workingCopyRoot: firstRoot,
        repositoryRoot: "svn://example.test/project",
        repositoryUrl: "svn://example.test/project/trunk",
        repositoryUuid: "same-repository",
        revision: 4,
      }],
      [path.normalize(secondRoot), {
        scopePath: secondRoot,
        workingCopyRoot: secondRoot,
        repositoryRoot: "svn://example.test/project",
        repositoryUrl: "svn://example.test/project/trunk",
        repositoryUuid: "same-repository",
        revision: 9,
      }],
    ]);
    let infoCalls = 0;
    const fakeService = {
      info: async (scopePath: string) => {
        infoCalls += 1;
        const found = infos.get(path.normalize(scopePath));
        if (!found) throw new Error("Path is not an SVN working copy.");
        return { ...found };
      },
      checkoutBaseForWorkingCopy: async (info: WorkingCopyInfo) => path.dirname(info.workingCopyRoot),
      isWorkingCopyWriteProtected: (info: WorkingCopyInfo) => path.normalize(info.workingCopyRoot) === path.normalize(secondRoot),
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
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
    );

    try {
      const firstWindowBeforeSecondWasRegistered = await server.open(firstRoot);
      const secondEntry = await registry.register(infos.get(path.normalize(secondRoot))!);
      const originalFirstToken = tokenFrom(firstWindowBeforeSecondWasRegistered.url);
      const secondEntryId = secondEntry.id;
      const origin = new URL(firstWindowBeforeSecondWasRegistered.url).origin;

      const callsBeforeUnauthorizedActivation = infoCalls;
      const unauthorized = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(originalFirstToken, origin),
        body: JSON.stringify({ id: secondEntryId }),
      });
      expect(unauthorized.status).toBe(403);
      expect(infoCalls).toBe(callsBeforeUnauthorizedActivation);

      const managerWindow = await server.open(firstRoot);
      const firstToken = tokenFrom(managerWindow.url);
      const listResponse = await fetch(`${origin}/api/working-copies`, {
        headers: headers(firstToken),
      });
      expect(listResponse.status).toBe(200);
      const list = await listResponse.json() as {
        activeWorkingCopyId: string;
        entries: Array<{ id: string; workingCopyRoot: string }>;
      };
      expect(list.entries).toHaveLength(2);
      expect(new Set(list.entries.map((entry) => entry.workingCopyRoot))).toEqual(
        new Set([path.normalize(firstRoot), path.normalize(secondRoot)]),
      );

      const activation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(firstToken, origin),
        body: JSON.stringify({ id: secondEntryId }),
      });
      expect(activation.status).toBe(200);
      const activated = await activation.json() as {
        token: string;
        session: {
          sessionId: string;
          workingCopyId: string;
          readOnly: boolean;
          info: WorkingCopyInfo;
        };
      };
      expect(activated.token).not.toBe(firstToken);
      expect(activated.session.sessionId).not.toBe(managerWindow.session.id);
      expect(activated.session.workingCopyId).toBe(secondEntryId);
      expect(activated.session.info.workingCopyRoot).toBe(path.normalize(secondRoot));
      expect(activated.session.readOnly).toBe(true);

      const [stillFirst, nowSecond] = await Promise.all([
        fetch(`${origin}/api/session`, { headers: headers(firstToken) }).then((response) => response.json()),
        fetch(`${origin}/api/session`, { headers: headers(activated.token) }).then((response) => response.json()),
      ]) as Array<{ sessionId: string; info: WorkingCopyInfo }>;
      if (!stillFirst || !nowSecond) throw new Error("Expected both working-copy sessions.");
      expect(stillFirst.sessionId).toBe(managerWindow.session.id);
      expect(stillFirst.info.workingCopyRoot).toBe(path.normalize(firstRoot));
      expect(nowSecond.sessionId).toBe(activated.session.sessionId);
      expect(nowSecond.info.workingCopyRoot).toBe(path.normalize(secondRoot));

      const repeatedActivation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(firstToken, origin),
        body: JSON.stringify({ id: secondEntryId }),
      });
      expect(repeatedActivation.status).toBe(200);
      expect((await repeatedActivation.json() as { token: string }).token).toBe(activated.token);

      const metadataUpdate = await fetch(`${origin}/api/working-copies/update`, {
        method: "POST",
        headers: headers(firstToken, origin),
        body: JSON.stringify({ id: secondEntryId, label: "Second local copy", pinned: true }),
      });
      expect(metadataUpdate.status).toBe(200);
      expect(await metadataUpdate.json()).toMatchObject({
        id: secondEntryId,
        label: "Second local copy",
        pinned: true,
      });

      let finishActiveJob: ((value: { kind: string }) => void) | undefined;
      jobs.create({
        sessionId: activated.session.sessionId,
        kind: "update",
        run: async () => new Promise<{ kind: string }>((resolve) => {
          finishActiveJob = resolve;
        }),
      });
      await vi.waitFor(() => {
        expect(jobs.hasActive(activated.session.sessionId)).toBe(true);
        expect(finishActiveJob).toBeTypeOf("function");
      });
      const busyForget = await fetch(`${origin}/api/working-copies/forget`, {
        method: "POST",
        headers: headers(firstToken, origin),
        body: JSON.stringify({ id: secondEntryId }),
      });
      expect(busyForget.status).toBe(409);
      expect(await registry.get(secondEntryId)).toBeDefined();
      expect((await fetch(`${origin}/api/session`, {
        headers: headers(activated.token),
      })).status).toBe(200);
      finishActiveJob!({ kind: "update" });
      await vi.waitFor(() => {
        expect(jobs.hasActive(activated.session.sessionId)).toBe(false);
      });

      const forgotten = await fetch(`${origin}/api/working-copies/forget`, {
        method: "POST",
        headers: headers(firstToken, origin),
        body: JSON.stringify({ id: secondEntryId }),
      });
      expect(forgotten.status).toBe(200);
      expect(await forgotten.json()).toEqual({ removed: true });
      expect(await readFile(path.join(secondRoot, "sentinel.txt"), "utf8")).toBe("keep");
      expect((await fetch(`${origin}/api/session`, {
        headers: headers(activated.token),
      })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("expands a window only through the native folder picker and can relink an inactive entry", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-picker-"));
    temporaryPaths.push(root);
    const firstRoot = path.join(root, "first-copy");
    const movedRoot = path.join(root, "moved-copy");
    const selectedRoot = path.join(root, "selected-copy");
    const selectedScope = path.join(selectedRoot, "nested-scope");
    await Promise.all([mkdir(firstRoot), mkdir(selectedScope, { recursive: true }), mkdir(movedRoot)]);
    const makeInfo = (workingCopyRoot: string): WorkingCopyInfo => ({
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: `svn://example.test/project/${path.basename(workingCopyRoot)}`,
      repositoryUuid: "same-repository",
      revision: 1,
    });
    const infos = new Map([
      [path.normalize(firstRoot), makeInfo(firstRoot)],
      [path.normalize(selectedScope), {
        ...makeInfo(selectedRoot),
        scopePath: selectedScope,
      }],
      [path.normalize(movedRoot), makeInfo(movedRoot)],
    ]);
    const fakeService = {
      info: async (scopePath: string) => {
        const found = infos.get(path.normalize(scopePath));
        if (!found) throw new Error("Path is not an SVN working copy.");
        return { ...found };
      },
      checkoutBaseForWorkingCopy: async (info: WorkingCopyInfo) => path.dirname(info.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const selections = [selectedScope, movedRoot];
    const pickerLocales: string[] = [];
    const picker = {
      pick: async (_signal, locale) => {
        if (locale) pickerLocales.push(locale);
        return selections.shift();
      },
    } satisfies WorkingCopyPicker;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const opened = await server.open(firstRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;

      const forgedSelection = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ path: "browser-input-is-ignored" }),
      });
      expect(forgedSelection.status).toBe(400);
      const selectedResponse = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ locale: "en-US" }),
      });
      expect(selectedResponse.status).toBe(200);
      expect(pickerLocales).toEqual(["en-US"]);
      const selected = await selectedResponse.json() as {
        cancelled: false;
        token: string;
        session: { info: WorkingCopyInfo };
        entry: { id: string; label: string; scopePath: string; workingCopyRoot: string };
      };
      expect(selected.entry.workingCopyRoot).toBe(path.normalize(selectedRoot));
      expect(selected.entry.scopePath).toBe(path.normalize(selectedScope));
      expect(selected.session.info.scopePath).toBe(path.normalize(selectedScope));
      expect(selected.token).not.toBe(token);

      const renamed = await fetch(`${origin}/api/working-copies/update`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: selected.entry.id, label: "Persistent label", pinned: true }),
      });
      expect(renamed.status).toBe(200);

      const forgedRelink = await fetch(`${origin}/api/working-copies/relink`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: selected.entry.id, path: "also-ignored" }),
      });
      expect(forgedRelink.status).toBe(400);
      const relinkResponse = await fetch(`${origin}/api/working-copies/relink`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: selected.entry.id }),
      });
      expect(relinkResponse.status).toBe(200);
      const relinked = await relinkResponse.json() as {
        cancelled: false;
        replacedId: string;
        entry: { id: string; label: string; pinned: boolean; workingCopyRoot: string };
      };
      expect(relinked.replacedId).toBe(selected.entry.id);
      expect(relinked.entry.id).not.toBe(selected.entry.id);
      expect(relinked.entry).toMatchObject({
        label: "Persistent label",
        pinned: true,
        workingCopyRoot: path.normalize(movedRoot),
      });
      expect(await registry.get(selected.entry.id)).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("keeps authorization and registry state unchanged when selection or relink is cancelled or fails", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-picker-rollback-"));
    temporaryPaths.push(root);
    const firstRoot = path.join(root, "first-copy");
    const oldRoot = path.join(root, "old-copy");
    const selectedRoot = path.join(root, "selected-copy");
    const relinkedRoot = path.join(root, "relinked-copy");
    const invalidRoot = path.join(root, "not-a-working-copy");
    await Promise.all([
      mkdir(firstRoot),
      mkdir(oldRoot),
      mkdir(selectedRoot),
      mkdir(relinkedRoot),
      mkdir(invalidRoot),
    ]);
    const makeInfo = (workingCopyRoot: string): WorkingCopyInfo => ({
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: `svn://example.test/project/${path.basename(workingCopyRoot)}`,
      repositoryUuid: "same-repository",
      revision: 1,
    });
    const infos = new Map([
      [path.normalize(firstRoot), makeInfo(firstRoot)],
      [path.normalize(oldRoot), makeInfo(oldRoot)],
      [path.normalize(selectedRoot), makeInfo(selectedRoot)],
      [path.normalize(relinkedRoot), makeInfo(relinkedRoot)],
    ]);
    let infoCalls = 0;
    const fakeService = {
      info: async (scopePath: string) => {
        infoCalls += 1;
        const found = infos.get(path.normalize(scopePath));
        if (!found) throw new Error("Path is not an SVN working copy.");
        return { ...found };
      },
      checkoutBaseForWorkingCopy: async (info: WorkingCopyInfo) => path.dirname(info.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    class FailingRegistry extends WorkingCopyRegistryStore {
      failingRoot: string | undefined;
      failingForgetId: string | undefined;

      override async register(info: WorkingCopyInfo) {
        if (
          this.failingRoot
          && path.normalize(info.workingCopyRoot) === path.normalize(this.failingRoot)
        ) {
          throw new Error("Injected registry write failure.");
        }
        return super.register(info);
      }

      override async registerPrepared(prepared: PreparedWorkingCopyRegistryInfo) {
        if (
          this.failingRoot
          && path.normalize(prepared.info.workingCopyRoot) === path.normalize(this.failingRoot)
        ) {
          throw new Error("Injected registry write failure.");
        }
        return super.registerPrepared(prepared);
      }

      override async relink(previousId: string, info: WorkingCopyInfo) {
        if (
          this.failingRoot
          && path.normalize(info.workingCopyRoot) === path.normalize(this.failingRoot)
        ) {
          throw new Error("Injected registry write failure.");
        }
        return super.relink(previousId, info);
      }

      override async relinkPrepared(
        previousId: string,
        prepared: PreparedWorkingCopyRegistryInfo,
      ) {
        if (
          this.failingRoot
          && path.normalize(prepared.info.workingCopyRoot) === path.normalize(this.failingRoot)
        ) {
          throw new Error("Injected registry write failure.");
        }
        return super.relinkPrepared(previousId, prepared);
      }

      override async forget(id: string) {
        if (id === this.failingForgetId) {
          throw new Error("Injected registry forget failure.");
        }
        return super.forget(id);
      }
    }
    const registry = new FailingRegistry(path.join(root, "state"));
    const firstEntry = await registry.register(makeInfo(firstRoot));
    const oldEntry = await registry.register(makeInfo(oldRoot));
    await registry.update(oldEntry.id, { label: "Keep this entry", pinned: true });
    const selections: Array<string | undefined> = [
      undefined,
      invalidRoot,
      selectedRoot,
      undefined,
      relinkedRoot,
    ];
    const picker = {
      pick: async () => selections.shift(),
    } satisfies WorkingCopyPicker;
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const opened = await server.open(firstRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const initialAuthorization = new Set([firstEntry.id, oldEntry.id]);
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);

      const callsBeforeCancel = infoCalls;
      const cancelledSelection = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
      });
      expect(cancelledSelection.status).toBe(200);
      expect(await cancelledSelection.json()).toEqual({ cancelled: true });
      expect(infoCalls).toBe(callsBeforeCancel);
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);

      const invalidSelection = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
      });
      expect(invalidSelection.status).not.toBe(200);
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);

      registry.failingRoot = selectedRoot;
      const failedSelection = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
      });
      expect(failedSelection.status).not.toBe(200);
      const selectedId = workingCopyRegistryId(selectedRoot);
      expect(await registry.get(selectedId)).toBeUndefined();
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);
      expect(server.sessions.sessionForWorkingCopy(opened.session, selectedId)).toBeUndefined();

      registry.failingRoot = undefined;
      const callsBeforeRelinkCancel = infoCalls;
      const cancelledRelink = await fetch(`${origin}/api/working-copies/relink`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: oldEntry.id }),
      });
      expect(cancelledRelink.status).toBe(200);
      expect(await cancelledRelink.json()).toEqual({ cancelled: true });
      expect(infoCalls).toBe(callsBeforeRelinkCancel);
      expect(await registry.get(oldEntry.id)).toMatchObject({
        label: "Keep this entry",
        pinned: true,
      });
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);

      const oldActivation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: oldEntry.id }),
      });
      expect(oldActivation.status).toBe(200);
      const oldSession = await oldActivation.json() as {
        token: string;
        session: { sessionId: string };
      };
      expect((await fetch(`${origin}/api/credentials`, {
        method: "POST",
        headers: headers(oldSession.token, origin),
        body: JSON.stringify({ username: "rollback-user", password: "rollback-test-secret" }),
      })).status).toBe(200);

      registry.failingRoot = relinkedRoot;
      const failedRelink = await fetch(`${origin}/api/working-copies/relink`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: oldEntry.id }),
      });
      expect(failedRelink.status).not.toBe(200);
      expect(await registry.get(oldEntry.id)).toMatchObject({
        label: "Keep this entry",
        pinned: true,
      });
      expect(await registry.get(workingCopyRegistryId(relinkedRoot))).toBeUndefined();
      expect(new Set(server.sessions.allowedWorkingCopyIds(opened.session))).toEqual(initialAuthorization);
      const restoredAfterRelink = await fetch(`${origin}/api/session`, {
        headers: headers(oldSession.token),
      });
      expect(restoredAfterRelink.status).toBe(200);
      expect(await restoredAfterRelink.json()).toMatchObject({
        sessionId: oldSession.session.sessionId,
      });
      expect(await fetch(`${origin}/api/credentials`, {
        headers: headers(oldSession.token),
      }).then((response) => response.json())).toMatchObject({
        configured: true,
        username: "rollback-user",
      });

      registry.failingRoot = undefined;
      registry.failingForgetId = oldEntry.id;
      const failedForget = await fetch(`${origin}/api/working-copies/forget`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: oldEntry.id }),
      });
      expect(failedForget.status).not.toBe(200);
      expect(await registry.get(oldEntry.id)).toBeDefined();
      expect((await fetch(`${origin}/api/session`, {
        headers: headers(oldSession.token),
      })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("rechecks cross-window mutation safety after a relink picker returns", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-relink-race-"));
    temporaryPaths.push(root);
    const managerRoot = path.join(root, "manager-copy");
    const oldRoot = path.join(root, "old-copy");
    const replacementRoot = path.join(root, "replacement-copy");
    await Promise.all([mkdir(managerRoot), mkdir(oldRoot), mkdir(replacementRoot)]);
    const makeInfo = (workingCopyRoot: string): WorkingCopyInfo => ({
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: `svn://example.test/project/${path.basename(workingCopyRoot)}`,
      repositoryUuid: "same-repository",
      revision: 1,
    });
    const infos = new Map([
      [path.normalize(managerRoot), makeInfo(managerRoot)],
      [path.normalize(oldRoot), makeInfo(oldRoot)],
      [path.normalize(replacementRoot), makeInfo(replacementRoot)],
    ]);
    const fakeService = {
      info: async (scopePath: string) => {
        const found = infos.get(path.normalize(scopePath));
        if (!found) throw new Error("Path is not an SVN working copy.");
        return { ...found };
      },
      checkoutBaseForWorkingCopy: async (info: WorkingCopyInfo) => path.dirname(info.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    await registry.register(makeInfo(managerRoot));
    const oldEntry = await registry.register(makeInfo(oldRoot));
    await registry.update(oldEntry.id, { label: "Original entry", pinned: true });
    let pickerStarted = false;
    let finishPicker: ((selectedPath: string) => void) | undefined;
    const picker = {
      pick: async () => new Promise<string>((resolve) => {
        pickerStarted = true;
        finishPicker = resolve;
      }),
    } satisfies WorkingCopyPicker;
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const managerWindow = await server.open(managerRoot);
      const managerToken = tokenFrom(managerWindow.url);
      const origin = new URL(managerWindow.url).origin;
      const relink = fetch(`${origin}/api/working-copies/relink`, {
        method: "POST",
        headers: headers(managerToken, origin),
        body: JSON.stringify({ id: oldEntry.id }),
      });
      await vi.waitFor(() => {
        expect(pickerStarted).toBe(true);
        expect(finishPicker).toBeTypeOf("function");
      });

      const otherWindow = await server.open(oldRoot);
      expect(otherWindow.session.workingCopyId).toBe(oldEntry.id);
      finishPicker!(replacementRoot);

      const response = await relink;
      expect(response.status).toBe(409);
      expect(await registry.get(oldEntry.id)).toMatchObject({
        label: "Original entry",
        pinned: true,
      });
      expect(await registry.get(workingCopyRegistryId(replacementRoot))).toBeUndefined();
      expect(server.sessions.allowedWorkingCopyIds(managerWindow.session)).toContain(oldEntry.id);
    } finally {
      await server.close();
    }
  });

  it("does not forget an entry while another window is activating it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-activate-forget-race-"));
    temporaryPaths.push(root);
    const managerRoot = path.join(root, "manager-copy");
    const targetRoot = path.join(root, "target-copy");
    await Promise.all([mkdir(managerRoot), mkdir(targetRoot)]);
    const makeInfo = (workingCopyRoot: string): WorkingCopyInfo => ({
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: `svn://example.test/project/${path.basename(workingCopyRoot)}`,
      repositoryUuid: "same-repository",
      revision: 1,
    });
    const infos = new Map([
      [path.normalize(managerRoot), makeInfo(managerRoot)],
      [path.normalize(targetRoot), makeInfo(targetRoot)],
    ]);
    let activationStarted = false;
    let finishActivation: (() => void) | undefined;
    const fakeService = {
      info: async (scopePath: string) => {
        const found = infos.get(path.normalize(scopePath));
        if (!found) throw new Error("Path is not an SVN working copy.");
        return { ...found };
      },
      checkoutBaseForWorkingCopy: async (workingCopy: WorkingCopyInfo) => {
        if (path.normalize(workingCopy.workingCopyRoot) === path.normalize(targetRoot)) {
          await new Promise<void>((resolve) => {
            activationStarted = true;
            finishActivation = resolve;
          });
        }
        return root;
      },
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const targetEntry = await registry.register(makeInfo(targetRoot));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
    );

    try {
      const activationWindow = await server.open(managerRoot);
      const forgetWindow = await server.open(managerRoot);
      const activationToken = tokenFrom(activationWindow.url);
      const forgetToken = tokenFrom(forgetWindow.url);
      const origin = new URL(activationWindow.url).origin;
      const activation = fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(activationToken, origin),
        body: JSON.stringify({ id: targetEntry.id }),
      });
      await vi.waitFor(() => {
        expect(activationStarted).toBe(true);
        expect(finishActivation).toBeTypeOf("function");
      });
      const forget = fetch(`${origin}/api/working-copies/forget`, {
        method: "POST",
        headers: headers(forgetToken, origin),
        body: JSON.stringify({ id: targetEntry.id }),
      });
      finishActivation!();

      const activationResponse = await activation;
      const forgetResponse = await forget;

      expect(activationResponse.status).toBe(200);
      expect(forgetResponse.status).toBe(409);
      expect(await registry.get(targetEntry.id)).toBeDefined();
      const activated = await activationResponse.json() as { token: string };
      expect((await fetch(`${origin}/api/session`, {
        headers: headers(activated.token),
      })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("keeps each window's exact authorized scope when another window refreshes the same root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-scope-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    const nestedScope = path.join(workingCopyRoot, "nested");
    await mkdir(nestedScope, { recursive: true });
    const requestedScopes: string[] = [];
    const fakeService = {
      info: async (scopePath: string): Promise<WorkingCopyInfo> => {
        requestedScopes.push(path.normalize(scopePath));
        return {
          scopePath: path.normalize(scopePath),
          workingCopyRoot,
          repositoryRoot: "svn://example.test/project",
          repositoryUrl: "svn://example.test/project/trunk",
          repositoryUuid: "repository",
          revision: 1,
        };
      },
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
    );

    try {
      const nestedWindow = await server.open(nestedScope);
      const nestedToken = tokenFrom(nestedWindow.url);
      const entryId = nestedWindow.session.workingCopyId!;
      const rootWindow = await server.open(workingCopyRoot);
      const origin = new URL(rootWindow.url).origin;
      expect((await registry.get(entryId))?.scopePath).toBe(path.normalize(workingCopyRoot));

      requestedScopes.length = 0;
      const activation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(nestedToken, origin),
        body: JSON.stringify({ id: entryId }),
      });
      expect(activation.status).toBe(200);
      expect(requestedScopes).toEqual([path.normalize(nestedScope)]);
      expect((await activation.json() as {
        session: { info: WorkingCopyInfo };
      }).session.info.scopePath).toBe(path.normalize(nestedScope));
    } finally {
      await server.close();
    }
  });

  it("reports a registered selection when the selected scope cannot replace the active same-root session", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-select-warning-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    const nestedScope = path.join(workingCopyRoot, "nested");
    await mkdir(nestedScope, { recursive: true });
    const fakeService = {
      info: async (scopePath: string): Promise<WorkingCopyInfo> => ({
        scopePath: path.normalize(scopePath),
        workingCopyRoot,
        repositoryRoot: "svn://example.test/project",
        repositoryUrl: "svn://example.test/project/trunk",
        repositoryUuid: "repository",
        revision: 1,
      }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const picker = {
      pick: async () => workingCopyRoot,
    } satisfies WorkingCopyPicker;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const opened = await server.open(nestedScope);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const selected = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
      });

      expect(selected.status).toBe(200);
      const result = await selected.json() as {
        entry: { id: string; scopePath: string };
        token?: string;
        session?: unknown;
        workbenchWarning?: string;
      };
      expect(result.entry.id).toBe(opened.session.workingCopyId);
      expect(result.entry.scopePath).toBe(path.normalize(workingCopyRoot));
      expect(result.token).toBeUndefined();
      expect(result.session).toBeUndefined();
      expect(result.workbenchWarning).toMatch(/added to the manager.*could not be opened/i);
      expect(server.sessions.authorizedWorkingCopyScope(opened.session, result.entry.id))
        .toBe(path.normalize(workingCopyRoot));
      expect(opened.session.info?.scopePath).toBe(path.normalize(nestedScope));
      expect(await registry.get(result.entry.id)).toMatchObject({
        scopePath: path.normalize(workingCopyRoot),
      });
    } finally {
      await server.close();
    }
  });

  it("does not persist a same-root scope expansion when activation rejects it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-scope-reject-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    const nestedScope = path.join(workingCopyRoot, "nested");
    await mkdir(nestedScope, { recursive: true });
    let returnExpandedScope = false;
    const fakeService = {
      info: async (): Promise<WorkingCopyInfo> => ({
        scopePath: returnExpandedScope ? workingCopyRoot : nestedScope,
        workingCopyRoot,
        repositoryRoot: "svn://example.test/project",
        repositoryUrl: "svn://example.test/project/trunk",
        repositoryUuid: "repository",
        revision: 1,
      }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
    );

    try {
      const opened = await server.open(nestedScope);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const entryId = opened.session.workingCopyId!;
      expect((await registry.get(entryId))?.scopePath).toBe(path.normalize(nestedScope));

      returnExpandedScope = true;
      const activation = await fetch(`${origin}/api/working-copies/activate`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({ id: entryId }),
      });
      expect(activation.status).not.toBe(200);
      expect((await registry.get(entryId))?.scopePath).toBe(path.normalize(nestedScope));
      expect(server.sessions.authorizedWorkingCopyScope(opened.session, entryId))
        .toBe(path.normalize(nestedScope));
      expect(opened.session.info?.scopePath).toBe(path.normalize(nestedScope));
    } finally {
      await server.close();
    }
  });

  it("maps a concurrent native picker request to a retryable conflict", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-picker-busy-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    await mkdir(workingCopyRoot);
    const workingCopyInfo: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: "svn://example.test/project/trunk",
      repositoryUuid: "repository",
      revision: 1,
    };
    const fakeService = {
      info: async () => ({ ...workingCopyInfo }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const picker = {
      pick: async () => {
        throw new WorkingCopyPickerBusyError();
      },
    } satisfies WorkingCopyPicker;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const opened = await server.open(workingCopyRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const response = await fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: expect.stringMatching(/already open/i),
      });
      expect(await registry.list()).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("cancels native selection when its HTTP request disconnects without mutating authorization", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-working-copy-picker-abort-"));
    temporaryPaths.push(root);
    const workingCopyRoot = path.join(root, "working-copy");
    await mkdir(workingCopyRoot);
    const workingCopyInfo: WorkingCopyInfo = {
      scopePath: workingCopyRoot,
      workingCopyRoot,
      repositoryRoot: "svn://example.test/project",
      repositoryUrl: "svn://example.test/project/trunk",
      repositoryUuid: "repository",
      revision: 1,
    };
    const fakeService = {
      info: async () => ({ ...workingCopyInfo }),
      checkoutBaseForWorkingCopy: async () => root,
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    let pickerStarted = false;
    let pickerAborted = false;
    const picker = {
      pick: async (signal?: AbortSignal) => new Promise<string | undefined>((_resolve, reject) => {
        pickerStarted = true;
        signal?.addEventListener("abort", () => {
          pickerAborted = true;
          reject(new Error("Picker request aborted."));
        }, { once: true });
      }),
    } satisfies WorkingCopyPicker;
    const registry = new WorkingCopyRegistryStore(path.join(root, "state"));
    const server = new WorkbenchHttpServer(
      fakeService,
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
      picker,
    );

    try {
      const opened = await server.open(workingCopyRoot);
      const token = tokenFrom(opened.url);
      const origin = new URL(opened.url).origin;
      const controller = new AbortController();
      const selection = fetch(`${origin}/api/working-copies/select`, {
        method: "POST",
        headers: headers(token, origin),
        body: JSON.stringify({}),
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(pickerStarted).toBe(true));
      controller.abort();
      await selection;
      await vi.waitFor(() => expect(pickerAborted).toBe(true));

      expect(await registry.list()).toHaveLength(1);
      expect(server.sessions.allowedWorkingCopyIds(opened.session))
        .toEqual([opened.session.workingCopyId]);
    } finally {
      await server.close();
    }
  });
});
