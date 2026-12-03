import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkbenchHttpServer } from "./http-server.js";
import { RecoveryStore } from "./recovery-store.js";
import { SvnService } from "./svn-service.js";

export function createWorkbenchRuntime() {
  const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const uiRoot = resolve(pluginRoot, "ui", "dist");
  // the production host always offers bounded local recovery, so a
  // revert that cannot save its copy refuses to run instead of discarding work.
  const service = new SvnService(undefined, { recoveryStore: new RecoveryStore() });
  return {
    service,
    httpServer: new WorkbenchHttpServer(service, uiRoot),
  };
}
