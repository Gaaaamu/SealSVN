import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import "./build-runtime-bridge.mjs";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputDir = resolve(pluginRoot, "server", "dist");
const entryPoints = [
  { name: "mcp", source: "mcp.ts" },
  { name: "standalone", source: "standalone-entry.ts" },
  { name: "runtime", source: "runtime-entry.ts" },
  { name: "cli", source: "cli.ts" },
];

await mkdir(outputDir, { recursive: true });
for (const entry of entryPoints) {
  const outputFile = resolve(outputDir, `${entry.name}.mjs`);
  await build({
    entryPoints: [resolve(pluginRoot, "server", "src", entry.source)],
    outfile: outputFile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    legalComments: "none",
    banner: {
      js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
    },
  });

  // Dependency comments can contain trailing spaces. Keep generated runtimes
  // deterministic and compatible with the repository-wide diff hygiene check.
  const bundledSource = await readFile(outputFile, "utf8");
  await writeFile(outputFile, bundledSource.replace(/[ \t]+$/gmu, ""), "utf8");
}
