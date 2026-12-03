import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_UI_PREFERENCES, UiPreferenceStore } from "../../server/src/ui-preferences.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("UI preference storage", () => {
  it("persists the supported non-sensitive preferences across store instances", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-ui-preferences-"));
    temporaryPaths.push(root);
    const filePath = path.join(root, "state", "ui-preferences.json");

    const first = new UiPreferenceStore(filePath);
    expect(await first.read()).toEqual(DEFAULT_UI_PREFERENCES);
    await first.set("workingCopyDiffVisible", true);
    await first.set("revisionDiffVisible", true);
    await first.set("locale", "en-US");
    await first.set("updateCheckEnabled", false);

    const second = new UiPreferenceStore(filePath);
    expect(await second.read()).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "en-US",
      updateCheckEnabled: false,
    });
    expect((await readdir(path.dirname(filePath))).sort()).toEqual([
      "ui-preferences.locale.json",
      "ui-preferences.revisionDiffVisible.json",
      "ui-preferences.updateCheckEnabled.json",
      "ui-preferences.workingCopyDiffVisible.json",
    ]);
  });

  it("falls back safely when the state file is malformed or only partly valid", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-ui-preferences-invalid-"));
    temporaryPaths.push(root);
    const filePath = path.join(root, "ui-preferences.json");

    await writeFile(filePath, "not-json", "utf8");
    expect(await new UiPreferenceStore(filePath).read()).toEqual(DEFAULT_UI_PREFERENCES);

    await writeFile(filePath, JSON.stringify({ workingCopyDiffVisible: true, revisionDiffVisible: "yes", token: "discarded" }), "utf8");
    expect(await new UiPreferenceStore(filePath).read()).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: false,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });

  it("serializes concurrent updates without dropping either preference", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-ui-preferences-race-"));
    temporaryPaths.push(root);
    const store = new UiPreferenceStore(path.join(root, "ui-preferences.json"));

    await Promise.all([
      store.set("workingCopyDiffVisible", true),
      store.set("revisionDiffVisible", true),
    ]);

    expect(await store.read()).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });

  it("preserves updates made concurrently by independent workbench processes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-ui-preferences-process-race-"));
    temporaryPaths.push(root);
    const filePath = path.join(root, "ui-preferences.json");
    const firstProcess = new UiPreferenceStore(filePath);
    const secondProcess = new UiPreferenceStore(filePath);

    await Promise.all([
      firstProcess.set("workingCopyDiffVisible", true),
      secondProcess.set("revisionDiffVisible", true),
    ]);

    expect(await new UiPreferenceStore(filePath).read()).toEqual({
      workingCopyDiffVisible: true,
      revisionDiffVisible: true,
      locale: "zh-CN",
      updateCheckEnabled: true,
    });
  });
});
