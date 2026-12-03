import { describe, expect, it } from "vitest";
import { assertHttpServerPlatform } from "../../server/src/http-server.js";
import { assertMcpPlatform, runMcpEntrypoint } from "../../server/src/mcp.js";
import { assertWindowsWorkbenchPlatform } from "../../server/src/platform-support.js";
import { assertStandalonePlatform, runStandaloneEntrypoint } from "../../server/src/standalone.js";
import { assertDesktopPlatform } from "../../desktop/src/platform.js";

describe("Windows-only host boundary", () => {
  it("allows all three hosts on Windows", () => {
    expect(() => assertWindowsWorkbenchPlatform("win32")).not.toThrow();
    expect(() => assertMcpPlatform("win32")).not.toThrow();
    expect(() => assertStandalonePlatform("win32")).not.toThrow();
    expect(() => assertHttpServerPlatform("win32")).not.toThrow();
    expect(() => assertDesktopPlatform("win32")).not.toThrow();
  });

  it("rejects unsupported platforms before host startup", () => {
    for (const guard of [
      assertWindowsWorkbenchPlatform,
      assertMcpPlatform,
      assertStandalonePlatform,
      assertHttpServerPlatform,
      assertDesktopPlatform,
    ]) {
      expect(() => guard("linux")).toThrow(/Windows 10 and 11 only/);
    }
  });

  it("rejects unsupported standalone and MCP entrypoints before they open local state", async () => {
    await expect(runStandaloneEntrypoint(["node", "standalone", "--standalone", "C:\\fixture"], "linux"))
      .rejects.toThrow(/Windows 10 and 11 only/);
    await expect(runMcpEntrypoint(["node", "mcp", "--standalone", "C:\\fixture"], "linux"))
      .rejects.toThrow(/Windows 10 and 11 only/);
    await expect(runMcpEntrypoint(["node", "mcp"], "linux"))
      .rejects.toThrow(/Windows 10 and 11 only/);
  });
});
