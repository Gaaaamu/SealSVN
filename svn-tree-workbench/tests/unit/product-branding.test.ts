import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import packageMetadata from "../../package.json" with { type: "json" };
import {
  PRODUCT_DISPLAY_NAME as SERVER_PRODUCT_DISPLAY_NAME,
} from "../../server/src/product-metadata.js";
import {
  PRODUCT_DISPLAY_NAME,
} from "../../ui/src/i18n/index.js";

describe("SealSVN display brand boundary", () => {
  it("uses SealSVN at display entry points while preserving the technical identities", () => {
    expect(PRODUCT_DISPLAY_NAME).toBe("SealSVN");
    expect(SERVER_PRODUCT_DISPLAY_NAME).toBe(PRODUCT_DISPLAY_NAME);
    expect(packageMetadata).toMatchObject({
      name: "svn-tree-workbench",
      build: {
        appId: "com.local.svn-tree-workbench",
        productName: PRODUCT_DISPLAY_NAME,
        artifactName: "SealSVN-${version}-portable.${ext}",
      },
    });
  });

  it("derives the visible application shell and MCP titles from the SealSVN identity", async () => {
    const [app, aboutPage, environmentPanel, mcp] = await Promise.all([
      readFile(path.resolve("ui/src/App.tsx"), "utf8"),
      readFile(path.resolve("ui/src/components/AboutPage.tsx"), "utf8"),
      readFile(path.resolve("ui/src/components/SvnEnvironmentPanel.tsx"), "utf8"),
      readFile(path.resolve("server/src/agent-tools.ts"), "utf8"),
    ]);

    expect(app).toContain('import sealMarkUrl from "../../brand/sealsvn/ui/seal-mark.png";');
    expect(app).toContain('<strong class="app-brand"><img src={sealMarkUrl} alt="" />{PRODUCT_DISPLAY_NAME}</strong>');
    expect(app).toContain('t("shell.menu.about", { productName: PRODUCT_DISPLAY_NAME })');
    expect(app).toContain("<AboutPage");
    expect(aboutPage).toContain('import sealGuideUrl from "../../../brand/sealsvn/ui/seal-512.png";');
    expect(aboutPage).toContain("<SvnEnvironmentPanel");
    expect(environmentPanel).toContain("TORTOISE_WINGET_COMMAND");
    expect(environmentPanel).toContain("SLIKSVN_DOWNLOAD_COMMAND");
    expect(mcp).toContain('title: "Open SealSVN"');
    expect(mcp).toContain('name: packageMetadata.name');
  });
});
