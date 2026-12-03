import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkbenchHttpServer } from "../../server/src/http-server.js";
import type { FileIconService } from "../../server/src/file-icons.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";
import { UiPreferenceStore } from "../../server/src/ui-preferences.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("read-only HTTP sessions", () => {
  it("rejects every browser write route on the server, independent of the UI state", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-http-readonly-"));
    temporaryPaths.push(root);
    const info: WorkingCopyInfo = {
      scopePath: root,
      workingCopyRoot: root,
      repositoryRoot: "file:///repository",
      repositoryUrl: "file:///repository/trunk",
      repositoryUuid: "test-uuid",
      revision: 1,
    };
    let writeCalls = 0;
    let iconCalls = 0;
    const fakeService = {
      info: async () => info,
      checkoutBaseForWorkingCopy: async () => path.dirname(root),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
      previewCommit: async () => { writeCalls += 1; },
      executeCommit: async () => { writeCalls += 1; },
      previewAdd: async () => { writeCalls += 1; },
      executeAdd: async () => { writeCalls += 1; },
      previewOperation: async () => { writeCalls += 1; },
      executeOperation: async () => { writeCalls += 1; },
    } as unknown as SvnService;
    const fakeIcons = {
      resolve: async (keys: string[]) => {
        iconCalls += 1;
        expect(keys).toEqual(["folder:closed"]);
        return {};
      },
    } as unknown as FileIconService;
    const preferences = new UiPreferenceStore(path.join(root, "state", "ui-preferences.json"));
    const server = new WorkbenchHttpServer(fakeService, root, fakeIcons, preferences);
    try {
      const opened = await server.open(root, true);
      const parsed = new URL(opened.url);
      const token = decodeURIComponent(parsed.hash.slice("#token=".length));
      const origin = parsed.origin;
      const routes = [
        ["/api/commit/preview", { paths: ["file.txt"], message: "message" }],
        ["/api/commit/execute", { previewId: "preview" }],
        ["/api/add/preview", { paths: ["file.txt"] }],
        ["/api/add/execute", { previewId: "preview" }],
        ["/api/operation/preview", { kind: "cleanup" }],
        ["/api/operation/execute", { previewId: "preview" }],
        ["/api/automation/select", {}],
        ["/api/automation/default", { profileId: "profile" }],
        ["/api/automation/profile", { profileId: "profile", label: "Build" }],
        ["/api/automation/remove", { profileId: "profile" }],
        ["/api/automation/edit", { profileId: "profile" }],
        ["/api/automation/run", {}],
      ] as const;

      for (const [route, body] of routes) {
        const response = await fetch(`${origin}${route}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Origin: origin,
          },
          body: JSON.stringify(body),
        });
        expect(response.status, route).toBe(403);
        expect(await response.json()).toMatchObject({ error: expect.stringMatching(/read-only/i) });
      }
      expect(writeCalls).toBe(0);

      const iconResponse = await fetch(`${origin}/api/file-icons`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({ keys: ["folder:closed"] }),
      });
      expect(iconResponse.status).toBe(200);
      expect(await iconResponse.json()).toEqual({ icons: {} });
      expect(iconCalls).toBe(1);

      const initialPreferences = await fetch(`${origin}/api/preferences`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(initialPreferences.status).toBe(200);
      expect(await initialPreferences.json()).toEqual({
        workingCopyDiffVisible: false,
        revisionDiffVisible: false,
        locale: "zh-CN",
        updateCheckEnabled: true,
      });

      const preferenceUpdate = await fetch(`${origin}/api/preferences`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: origin,
        },
        body: JSON.stringify({ key: "workingCopyDiffVisible", value: true }),
      });
      expect(preferenceUpdate.status).toBe(200);
      expect(await preferenceUpdate.json()).toEqual({
        workingCopyDiffVisible: true,
        revisionDiffVisible: false,
        locale: "zh-CN",
        updateCheckEnabled: true,
      });

      const forgedOriginUpdate = await fetch(`${origin}/api/preferences`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:1",
        },
        body: JSON.stringify({ key: "revisionDiffVisible", value: true }),
      });
      expect(forgedOriginUpdate.status).toBe(403);
      expect(await preferences.read()).toEqual({
        workingCopyDiffVisible: true,
        revisionDiffVisible: false,
        locale: "zh-CN",
        updateCheckEnabled: true,
      });
    } finally {
      await server.close();
    }
  });
});
