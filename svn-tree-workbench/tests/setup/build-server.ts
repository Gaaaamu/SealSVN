import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Integration tests start the bundled server entries. Build output is not
// tracked, so bundle it from the current source once per test run.
export default async function buildServer(): Promise<void> {
  await promisify(execFile)(process.execPath, ["scripts/build-server.mjs"], { windowsHide: true });
}
