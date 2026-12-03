import process from "node:process";
import { assertWindowsWorkbenchPlatform } from "./platform-support.js";
import { connectSharedRuntime } from "./runtime-client.js";

export function assertStandalonePlatform(platform: NodeJS.Platform = process.platform): void {
  assertWindowsWorkbenchPlatform(platform);
}

export async function runStandaloneEntrypoint(
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  assertStandalonePlatform(platform);
  const checkoutLauncherIndex = argv.indexOf("--checkout-base");
  const standaloneIndex = argv.indexOf("--standalone");
  const checkoutLauncher = checkoutLauncherIndex >= 0;
  const scopePath = checkoutLauncher
    ? argv[checkoutLauncherIndex + 1] ?? process.cwd()
    : standaloneIndex >= 0
      ? argv[standaloneIndex + 1] ?? process.cwd()
      : process.cwd();
  const readOnly = argv.includes("--read-only");
  const runtime = await connectSharedRuntime({ kind: "gui", readOnly });
  try {
    const opened = await runtime.request<{ url: string }>("gui/open", {
      mode: checkoutLauncher ? "last" : "open", path: scopePath, readOnly,
    });
    process.stdout.write("SVN Tree Workbench ready\n");
    process.stdout.write(`WORKBENCH_URL=${opened.url}\n`);
    await new Promise<void>((resolvePromise) => {
      const stop = () => resolvePromise();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      if (argv.includes("--parent-stdio")) {
        process.stdin.resume();
        process.stdin.once("end", stop);
        process.stdin.once("close", stop);
      }
    });
  } finally {
    await runtime.close();
  }
}
