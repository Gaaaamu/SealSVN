import { describe, expect, it } from "vitest";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../../ui/vite.config.mjs";

describe("Vite development server boundary", () => {
  it("binds only to IPv4 loopback", () => {
    expect(config.server?.host).toBe("127.0.0.1");
  });

  it("allows development imports only from the UI and explicit localization/brand roots and the version file", () => {
    const uiRoot = dirname(fileURLToPath(new URL("../../ui/vite.config.mjs", import.meta.url)));
    const pluginRoot = resolve(uiRoot, "..");

    expect(config.server?.fs?.allow).toEqual([
      uiRoot,
      resolve(pluginRoot, "locales"),
      resolve(pluginRoot, "brand", "sealsvn"),
      resolve(pluginRoot, "shared"),
      // Only the file itself, so the About page can show the SealSVN version.
      resolve(pluginRoot, "package.json"),
    ]);
  });
});
