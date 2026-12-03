import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readDesktopLocale } from "../../desktop/src/locale-preferences.js";

const temporaryPaths: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((target) => rm(target, { recursive: true, force: true })));
});

describe("desktop locale preferences", () => {
  it("uses the persisted locale value written by the browser before Electron starts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-desktop-locale-"));
    temporaryPaths.push(root);
    const preferencesPath = path.join(root, "ui-preferences.json");
    await writeFile(preferencesPath, JSON.stringify({ locale: "zh-CN" }), "utf8");
    await writeFile(path.join(root, "ui-preferences.locale.json"), JSON.stringify("en-US"), "utf8");

    await expect(readDesktopLocale(preferencesPath)).resolves.toBe("en-US");
  });

  it("uses compatible legacy preferences and safely falls back from missing or corrupt values", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "sealsvn-desktop-locale-fallback-"));
    temporaryPaths.push(root);
    const legacyPath = path.join(root, "legacy.json");
    await writeFile(legacyPath, JSON.stringify({ locale: "en-US" }), "utf8");
    await expect(readDesktopLocale(legacyPath)).resolves.toBe("en-US");

    const corruptPath = path.join(root, "corrupt.json");
    await writeFile(corruptPath, "not-json", "utf8");
    await writeFile(path.join(root, "corrupt.locale.json"), JSON.stringify("unsupported"), "utf8");
    await expect(readDesktopLocale(corruptPath)).resolves.toBe("zh-CN");
    await expect(readDesktopLocale(path.join(root, "missing.json"))).resolves.toBe("zh-CN");
  });
});
