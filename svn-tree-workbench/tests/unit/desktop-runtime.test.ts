import path from "node:path";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { extractWorkbenchUrl, isAllowedWorkbenchNavigation, resolveDesktopRuntimeRoot } from "../../desktop/src/runtime.js";

describe("desktop runtime boundary", () => {
  it("resolves packaged assets from Electron's unpacked runtime and development assets from the plugin root", () => {
    expect(resolveDesktopRuntimeRoot({
      packaged: true,
      resourcesPath: "C:/Program Files/SVN Tree Workbench/resources",
      mainModulePath: "C:/ignored/main.mjs",
    })).toBe(path.join("C:/Program Files/SVN Tree Workbench/resources", "app.asar.unpacked"));
    expect(resolveDesktopRuntimeRoot({
      packaged: false,
      resourcesPath: "C:/ignored/resources",
      mainModulePath: "C:/workspace/svn-tree-workbench/desktop/dist/main.mjs",
    })).toBe(path.resolve("C:/workspace/svn-tree-workbench"));
  });

  it("accepts only the loopback token URL emitted by the local service", () => {
    expect(extractWorkbenchUrl("WORKBENCH_URL=http://127.0.0.1:54321/#token=session-token")).toBe("http://127.0.0.1:54321/#token=session-token");
    expect(extractWorkbenchUrl("WORKBENCH_URL=https://127.0.0.1:54321/#token=session-token")).toBeUndefined();
    expect(extractWorkbenchUrl("WORKBENCH_URL=http://example.test/#token=session-token")).toBeUndefined();
    expect(extractWorkbenchUrl("WORKBENCH_URL=http://127.0.0.1:54321/")).toBeUndefined();
  });

  it("keeps Electron navigation on the one loopback service origin", () => {
    const workbenchUrl = "http://127.0.0.1:54321/#token=session-token";
    expect(isAllowedWorkbenchNavigation("http://127.0.0.1:54321/assets/index.js", workbenchUrl)).toBe(true);
    expect(isAllowedWorkbenchNavigation("http://127.0.0.1:54322/", workbenchUrl)).toBe(false);
    expect(isAllowedWorkbenchNavigation("https://example.test/", workbenchUrl)).toBe(false);
  });

  // STATIC COUPLING REGISTRY: this section pins the desktop bootstrap's UI/standalone
  // wiring and source-level layout choices. The runtime helpers above and desktop
  // artifact smoke provide behavior/package coverage.
  describe("STATIC COUPLING REGISTRY: desktop bootstrap wiring", () => {
    it("makes opening an existing working copy a first-run action, without a project-specific default", async () => {
      const [app, checkoutLauncher, standalone, standaloneEntry] = await Promise.all([
        readFile(path.resolve("ui/src/App.tsx"), "utf8"),
        readFile(path.resolve("ui/src/components/CheckoutLauncher.tsx"), "utf8"),
        readFile(path.resolve("server/src/standalone.ts"), "utf8"),
        readFile(path.resolve("server/src/standalone-entry.ts"), "utf8"),
      ]);
      expect(checkoutLauncher).toContain('t("shell.checkoutLauncher.openExisting")');
      expect(app).toContain("api.selectWorkingCopy(preferences.locale)");
      expect(checkoutLauncher).toContain('Icon name="working-copy"');
      expect(app).not.toContain('} else {\n          setOperationDraft({ kind: "checkout" });\n        }');
      expect(standalone).toContain('mode: checkoutLauncher ? "last" : "open"');
      expect(standalone).toContain('connectSharedRuntime({ kind: "gui", readOnly })');
      expect(standalone).not.toContain("runStandaloneEntrypoint().catch");
      expect(standaloneEntry).toContain("resolve(process.argv[1]) === fileURLToPath(import.meta.url)");
      expect(standaloneEntry).toContain("runStandaloneEntrypoint().catch");
      const desktop = await readFile(path.resolve("desktop/src/main.ts"), "utf8");
      expect(desktop).toContain("desktopLocale = await readDesktopLocale()");
      expect(desktop).toContain("hostMessage(desktopLocale");
    });

    it("merges native Windows controls into the draggable application-menu row", async () => {
      const [desktop, styles] = await Promise.all([
        readFile(path.resolve("desktop/src/main.ts"), "utf8"),
        readFile(path.resolve("ui/src/styles.css"), "utf8"),
      ]);
      expect(desktop).toContain('const DESKTOP_CHROME_BACKGROUND = "#1e1e1e";');
      expect(desktop).toContain("const DESKTOP_TITLE_BAR_HEIGHT_PX = 34;");
      expect(desktop).toContain("titleBarStyle: \"hidden\"");
      expect(desktop).toContain("titleBarOverlay: {");
      expect(desktop).toContain("height: DESKTOP_TITLE_BAR_HEIGHT_PX");
      expect(desktop).toContain("if (!overlay?.visible)");
      expect(desktop).toContain("Math.abs(titlebarArea.height - menubarRect.height) > 1");
      expect(styles).toContain("--color-titlebar: var(--color-bg);");
      expect(styles).toContain("--menubar-height: 34px;");
      expect(styles).toMatch(/\.app-menubar\s*\{[\s\S]*-webkit-app-region: drag;/u);
      expect(styles).not.toMatch(/\.app-menubar nav\s*\{[^}]*-webkit-app-region: no-drag;/u);
      expect(styles).toMatch(/\.app-menubar \.action-menu__trigger\s*\{[^}]*-webkit-app-region: no-drag;/u);
      expect(styles).toMatch(/\.app-toolbar\s*\{[\s\S]*border-top: 1px solid var\(--color-divider-minor\);/u);
      expect(desktop).toContain("toolbarStyle.borderTopWidth !== \"1px\"");
    });

    it("keeps a populated working-copy list compact while reserving space for the empty state", async () => {
      const [switcher, styles] = await Promise.all([
        readFile(path.resolve("ui/src/components/WorkingCopySwitcher.tsx"), "utf8"),
        readFile(path.resolve("ui/src/styles.css"), "utf8"),
      ]);

      expect(switcher).toContain("working-copy-switcher__list--empty");
      expect(styles).toMatch(/\.working-copy-switcher__list\s*\{\s*min-height: 0;/u);
      expect(styles).toMatch(/\.working-copy-switcher__list--empty\s*\{\s*min-height: 84px;/u);
    });
  });
});
