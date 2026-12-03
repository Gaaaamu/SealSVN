import process from "node:process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runStandaloneEntrypoint } from "./standalone.js";

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runStandaloneEntrypoint().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`SVN Tree Workbench failed: ${message}\n`);
    process.exitCode = 1;
  });
}
