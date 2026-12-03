import packageMetadata from "../../package.json" with { type: "json" };
import { PRODUCT_DISPLAY_NAME } from "./product-metadata.js";

export const SUPPORTED_WORKBENCH_PLATFORM: NodeJS.Platform = "win32";

export class UnsupportedWorkbenchPlatformError extends Error {
  constructor(platform: NodeJS.Platform) {
    super(
      `${PRODUCT_DISPLAY_NAME} ${packageMetadata.version} formally supports Windows 10 and 11 only; ${platform} is not supported. Run this plugin, standalone server, or desktop application on Windows.`,
    );
    this.name = "UnsupportedWorkbenchPlatformError";
  }
}

/**
 * Enforces the product platform boundary before any host creates persistent
 * state, sessions, random tokens, or a loopback listener.
 */
export function assertWindowsWorkbenchPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== SUPPORTED_WORKBENCH_PLATFORM) {
    throw new UnsupportedWorkbenchPlatformError(platform);
  }
}
