import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

async function sidebarSource(): Promise<string> {
  return readFile(path.resolve("ui/src/components/WorkspaceSidebar.tsx"), "utf8");
}

describe("workspace sidebar accessibility", () => {
  it("identifies exactly the selected workbench view as the current page", async () => {
    const source = await sidebarSource();
    const views = ["changes", "incoming", "conflicts", "log", "repository", "tools"];

    for (const view of views) {
      expect(source).toContain(`aria-current={view === "${view}" ? "page" : undefined}`);
    }

    expect(source.match(/aria-current=\{view === "[^"]+" \? "page" : undefined\}/gu)).toHaveLength(views.length);
  });

  it("identifies the checkout launcher as the current page before a working copy is open", async () => {
    const source = await sidebarSource();

    expect(source).toMatch(
      /<nav aria-label=\{t\("sidebar\.checkoutLauncher"\)\}>[\s\S]*?<button[^>]*aria-label=\{t\("sidebar\.checkout"\)\}[^>]*aria-current="page"/u,
    );
  });
});
