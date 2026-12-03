import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../../ui/src/i18n/index.js";

describe("workspace sidebar navigation labels", () => {
  it("ships localizable Incoming Changes ARIA variants", () => {
    const english = createTranslator("en-US");
    const chinese = createTranslator("zh-CN");

    expect(english("sidebar.incomingAria.checkingCached", { count: 4 })).toBe("Incoming Changes, repository check in progress, cached result: 4 change(s)");
    expect(chinese("sidebar.incomingAria.stale", { count: 4 })).toBe("待更新变更，缓存结果已过期：4 项变更");
  });

  it("derives navigation labels from semantic locale keys", async () => {
    const source = await readFile(path.resolve("ui/src/components/WorkspaceSidebar.tsx"), "utf8");

    expect(source).toContain('import { documentTranslator } from "../i18n/index"');
    expect(source).toContain("const incomingAriaLabel = repositoryChecking");
    expect(source).toContain('t("sidebar.incomingAria.checkingCached", { count: incomingCount })');
    expect(source).toContain('t("sidebar.incomingAria.stale", { count: incomingCount })');
  });
});
