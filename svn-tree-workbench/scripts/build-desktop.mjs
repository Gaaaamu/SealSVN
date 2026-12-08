import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = resolve(pluginRoot, "desktop", "dist");

await mkdir(outputDir, { recursive: true });
await build({
  entryPoints: [resolve(pluginRoot, "desktop", "src", "main.ts")],
  outfile: resolve(outputDir, "main.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  external: ["electron"],
});
// Sandboxed preloads cannot be ES modules.
await build({
  entryPoints: [resolve(pluginRoot, "desktop", "src", "preload.ts")],
  outfile: resolve(outputDir, "preload.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  external: ["electron"],
});
