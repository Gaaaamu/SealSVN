import { describe, expect, it } from "vitest";
import brand from "../../brand/sealsvn/brand.json" with { type: "json" };
import enUS from "../../locales/en-US.json" with { type: "json" };
import zhCN from "../../locales/zh-CN.json" with { type: "json" };
import {
  createTranslator,
  PRODUCT_BRAND_COLOR,
  PRODUCT_DISPLAY_NAME,
  translateFromCatalogs,
  type Catalog,
} from "../../ui/src/i18n/index.js";
import { HOST_MESSAGE_KEYS, hostMessage } from "../../server/src/host-messages.js";

function flattenCatalog(catalog: Catalog, prefix = ""): Record<string, string> {
  return Object.entries(catalog).reduce<Record<string, string>>((messages, [key, value]) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") messages[fullKey] = value;
    else Object.assign(messages, flattenCatalog(value, fullKey));
    return messages;
  }, {});
}

function parameters(template: string): string[] {
  return [...template.matchAll(/\{\{([A-Za-z][A-Za-z0-9]*)\}\}/gu)].map((match) => match[1]!);
}

describe("SealSVN localization contract", () => {
  it("keeps shipped catalogs structurally identical, safe, and parameter-compatible", () => {
    const english = flattenCatalog(enUS);
    const chinese = flattenCatalog(zhCN);

    expect(Object.keys(chinese).sort()).toEqual(Object.keys(english).sort());
    for (const key of Object.keys(english)) {
      const chineseTemplate = chinese[key];
      const englishTemplate = english[key];
      if (!chineseTemplate || !englishTemplate) throw new Error(`Missing catalog message: ${key}`);
      expect(chineseTemplate, key).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u);
      expect(englishTemplate, key).not.toMatch(/<\/?[A-Za-z][^>]*>/u);
      expect(chineseTemplate, key).not.toMatch(/<\/?[A-Za-z][^>]*>/u);
      expect(parameters(chineseTemplate)).toEqual(parameters(englishTemplate));
    }
  });

  it("uses one display-brand source and falls back to English before failing", () => {
    expect(PRODUCT_DISPLAY_NAME).toBe(brand.displayName);
    expect(PRODUCT_BRAND_COLOR).toBe(brand.brandColor);
    expect(PRODUCT_BRAND_COLOR).toMatch(/^#[0-9A-F]{6}$/u);
    expect(createTranslator("zh-CN")("app.opening", { productName: PRODUCT_DISPLAY_NAME }))
      .toBe("正在打开 SealSVN");
    expect(createTranslator("zh-CN")("conflict.action.saveAndResolve"))
      .toBe("保存并标记为已解决");
    expect(createTranslator("zh-CN")("conflict.editor.lastKnownAria", { path: "src/conflicted.txt" }))
      .toBe("src/conflicted.txt，上次已知冲突");
    expect(createTranslator("zh-CN")("appFeedback.patchPreviewSummary", { count: 2, sha: "abcdef123456" }))
      .toBe("2 个精确目标 · abcdef123456");
    expect(createTranslator("zh-CN")("about.install.tortoiseTitle"))
      .toContain("TortoiseSVN");
    expect(translateFromCatalogs({ "en-US": enUS, "zh-CN": {} }, "zh-CN", "app.sessionUnavailable"))
      .toBe(enUS.app.sessionUnavailable);
    expect(() => translateFromCatalogs({ "en-US": {}, "zh-CN": {} }, "zh-CN", "app.sessionUnavailable"))
      .toThrow(/English catalog/u);
  });

  it("gives native host messages the same locale fallback and interpolation contract", () => {
    expect(hostMessage("zh-CN", "native.service.startupFailed", { message: "fixture" }))
      .toBe("本地工作台服务无法启动：fixture");
    expect(hostMessage("unsupported", "native.service.stoppedUnexpectedly"))
      .toBe(zhCN.native.service.stoppedUnexpectedly);
    expect(HOST_MESSAGE_KEYS).toContain("native.workingCopyPicker.title");
  });
});
