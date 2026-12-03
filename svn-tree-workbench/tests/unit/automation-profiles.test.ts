import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AutomationProfileStore } from "../../server/src/automation-profiles.js";

const temporaryPaths: string[] = [];
const workingCopyId = "wc_0123456789abcdef01234567";

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("automation profile store", () => {
  it("isolates scripts by working-copy ID and never returns their absolute paths to the UI summary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-profiles-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build-project.cmd");
    await writeFile(script, "@echo build\r\n", "utf8");
    const store = new AutomationProfileStore(path.join(root, "state", "automation"));

    const added = await store.add(workingCopyId, script);

    expect(added.defaultProfileId).toBeDefined();
    expect(added.profiles).toEqual([
      expect.objectContaining({ label: "build-project", extension: ".cmd" }),
    ]);
    expect(added.profiles[0]).not.toHaveProperty("scriptPath");
    expect(await store.list("wc_abcdefabcdefabcdefabcdef")).toEqual({ profiles: [] });

    const profile = await store.get(workingCopyId);
    expect(profile.scriptPath).toBe(script);
    await store.rename(workingCopyId, profile.id, "Build project");
    await store.markRun(workingCopyId, profile.id);
    expect(await store.list(workingCopyId)).toMatchObject({
      defaultProfileId: profile.id,
      profiles: [{ id: profile.id, label: "Build project", lastRunAt: expect.any(String) }],
    });
  });

  it("rejects a registered script after its selected extension changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-profile-revalidate-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build.cmd");
    const replaced = path.join(root, "build.txt");
    await writeFile(script, "@echo build\r\n", "utf8");
    const store = new AutomationProfileStore(path.join(root, "state", "automation"));
    await store.add(workingCopyId, script);
    const profile = await store.get(workingCopyId);
    await rename(script, replaced);

    await expect(store.revalidate(profile)).rejects.toThrow(/no longer available/i);
  });

  it("preserves concurrent profile additions across independent store instances", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-profile-add-race-"));
    temporaryPaths.push(root);
    const firstScript = path.join(root, "build.cmd");
    const secondScript = path.join(root, "package.ps1");
    await Promise.all([
      writeFile(firstScript, "@echo build\r\n", "utf8"),
      writeFile(secondScript, "Write-Output package\r\n", "utf8"),
    ]);
    const directory = path.join(root, "state", "automation");
    const firstStore = new AutomationProfileStore(directory);
    const secondStore = new AutomationProfileStore(directory);

    await Promise.all([
      firstStore.add(workingCopyId, firstScript),
      secondStore.add(workingCopyId, secondScript),
    ]);

    expect((await new AutomationProfileStore(directory).list(workingCopyId)).profiles
      .map((profile) => profile.label)
      .sort()).toEqual(["build", "package"]);
  });

  it("preserves independent concurrent updates to one profile", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-profile-update-race-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build.cmd");
    await writeFile(script, "@echo build\r\n", "utf8");
    const directory = path.join(root, "state", "automation");
    const firstStore = new AutomationProfileStore(directory);
    const secondStore = new AutomationProfileStore(directory);
    await firstStore.add(workingCopyId, script);
    const profile = await firstStore.get(workingCopyId);

    const [, marked] = await Promise.all([
      firstStore.rename(workingCopyId, profile.id, "Shared build"),
      secondStore.markRun(workingCopyId, profile.id),
    ]);

    expect(marked).toBe(true);
    expect(await new AutomationProfileStore(directory).list(workingCopyId)).toMatchObject({
      profiles: [{ id: profile.id, label: "Shared build", lastRunAt: expect.any(String) }],
    });
  });

  it("does not resurrect a profile removed while last-run metadata is queued", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "svn-tree-automation-profile-remove-race-"));
    temporaryPaths.push(root);
    const script = path.join(root, "build.cmd");
    await writeFile(script, "@echo build\r\n", "utf8");
    const directory = path.join(root, "state", "automation");
    const store = new AutomationProfileStore(directory);
    await store.add(workingCopyId, script);
    const profile = await store.get(workingCopyId);

    const removal = store.remove(workingCopyId, profile.id);
    const marking = store.markRun(workingCopyId, profile.id);

    await expect(removal).resolves.toEqual({ profiles: [] });
    await expect(marking).resolves.toBe(false);
    await expect(new AutomationProfileStore(directory).list(workingCopyId)).resolves.toEqual({ profiles: [] });
  });
});
