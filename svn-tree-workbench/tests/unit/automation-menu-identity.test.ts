import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeAutomationProfiles } from "../../ui/src/lib/automation-profile-display.js";
import type { AutomationProfile } from "../../ui/src/types.js";

const timestamps = {
  createdAt: "2026-07-28T00:00:00.000Z",
  updatedAt: "2026-07-28T00:00:00.000Z",
};

function profile(
  id: string,
  label: string,
  extension: AutomationProfile["extension"],
): AutomationProfile {
  return { id, label, extension, ...timestamps };
}

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

describe("automation menu identity", () => {
  it("keeps unique labels unchanged and disambiguates duplicates in store order", () => {
    const displayed = describeAutomationProfiles([
      profile("unique", "Deploy", ".bat"),
      profile("first", "Build", ".cmd"),
      profile("second", "Build", ".ps1"),
      profile("third", "Build", ".exe"),
    ]);

    expect(displayed.map(({ profile: item, displayLabel }) => ({
      id: item.id,
      displayLabel,
    }))).toEqual([
      { id: "unique", displayLabel: "Deploy" },
      { id: "first", displayLabel: "Build · CMD · 1/3" },
      { id: "second", displayLabel: "Build · PS1 · 2/3" },
      { id: "third", displayLabel: "Build · EXE · 3/3" },
    ]);
  });

  it("keys ActionMenu rows by required semantic IDs and wires profile IDs into every dynamic action", async () => {
    const [primitives, launcher, app, changes] = await Promise.all([
      source("ui/src/components/primitives.tsx"),
      source("ui/src/components/AutomationLauncher.tsx"),
      source("ui/src/App.tsx"),
      source("ui/src/components/ChangesView.tsx"),
    ]);

    expect(primitives).toMatch(/export interface ActionMenuItem\s*\{\s*id: string;/u);
    expect(primitives).toContain("key={item.id}");
    expect(primitives).not.toContain("key={item.label}");

    expect(launcher).toContain("describeAutomationProfiles(profiles.profiles)");
    for (const identity of [
      'id: "add-script"',
      "id: `run-profile:${profile.id}`",
      "id: `edit-profile:${defaultProfile.profile.id}`",
      "id: `set-default-profile:${profile.id}`",
      "id: `remove-profile:${defaultProfile.profile.id}`",
    ]) {
      expect(launcher).toContain(identity);
    }

    for (const identity of [
      "checkout-working-copy",
      "refresh-status",
      "update-working-copy",
      "update-with-options",
      "cleanup-working-copy",
      "delete-paths",
      "move-path",
      "rename-path",
      "switch-location",
      "revert-paths",
      "resolve-conflicts",
      "open-conflict-editor",
      "show-operation-progress",
      "check-repository",
      "show-incoming-changes",
      "browse-repository",
      "branch-or-tag",
      "merge-revisions",
      "blame",
      "properties",
      "patch",
      "lock-files",
      "unlock-files",
      "relocate-repository-root",
      "show-revision-log",
      "session-credentials",
      "clear-session-credentials",
      "about",
    ]) {
      expect(app).toContain(`id: "${identity}"`);
    }

    for (const identity of [
      "delete-selected-paths",
      "move-selected-path",
      "rename-selected-path",
      "switch-selected-location",
      "lock-selected-files",
      "unlock-selected-files",
      "resolve-selected-conflicts",
      "revert-selected-changes",
      "ignore-selected-unversioned",
      "cleanup-working-copy",
    ]) {
      expect(changes).toContain(`id: "${identity}"`);
    }
  });
});
