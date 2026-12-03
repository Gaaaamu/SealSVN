import path from "node:path";

const WORKBENCH_URL_PREFIX = "WORKBENCH_URL=";

export function resolveDesktopRuntimeRoot(options: {
  packaged: boolean;
  resourcesPath: string;
  mainModulePath: string;
}): string {
  return options.packaged
    ? path.join(options.resourcesPath, "app.asar.unpacked")
    : path.resolve(path.dirname(options.mainModulePath), "..", "..");
}

export function extractWorkbenchUrl(outputLine: string): string | undefined {
  if (!outputLine.startsWith(WORKBENCH_URL_PREFIX)) return undefined;
  const candidate = outputLine.slice(WORKBENCH_URL_PREFIX.length).trim();
  try {
    const parsed = new URL(candidate);
    const token = new URLSearchParams(parsed.hash.slice(1)).get("token");
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port || !token) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function isAllowedWorkbenchNavigation(targetUrl: string, workbenchUrl: string): boolean {
  try {
    const target = new URL(targetUrl);
    const workbench = new URL(workbenchUrl);
    return target.protocol === "http:"
      && target.hostname === "127.0.0.1"
      && target.origin === workbench.origin;
  } catch {
    return false;
  }
}
