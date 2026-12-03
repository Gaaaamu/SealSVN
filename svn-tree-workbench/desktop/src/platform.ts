import { assertWindowsWorkbenchPlatform } from "../../server/src/platform-support.js";

export function assertDesktopPlatform(platform: NodeJS.Platform = process.platform): void {
  assertWindowsWorkbenchPlatform(platform);
}
