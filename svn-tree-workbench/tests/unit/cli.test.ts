import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { mcpServerConfig, parseCliArguments } from "../../server/src/cli.js";

describe("formal CLI argument contract", () => {
  it("preserves Unicode, spaces and multiline JSON without shell parsing", () => {
    const json = JSON.stringify({ path: "C:\\工作 副本", message: "第一行\nsecond $(`text`) line" });
    expect(parseCliArguments(["call", "commit_message_set", "--json", json, "--read-only"]))
      .toEqual({ kind: "call", tool: "commit_message_set", json, readOnly: true });
    expect(parseCliArguments(["call", "status", "--input", "-"]))
      .toEqual({ kind: "call", tool: "status", input: "-", readOnly: false });
  });

  it("rejects ambiguous input and duplicate policy flags", () => {
    for (const args of [
      ["call"], ["call", "status", "--json"], ["call", "status", "--json", "{}", "--input", "a.json"],
      ["runtime", "extra"], ["health", "--read-only", "--read-only"],
    ]) expect(() => parseCliArguments(args)).toThrow();
  });

  it("selects an offline guide language and rejects unsupported options", () => {
    expect(parseCliArguments(["guide"])).toEqual({ kind: "guide", locale: "zh-CN", readOnly: false });
    expect(parseCliArguments(["guide", "--locale", "en-US"]).locale).toBe("en-US");
    for (const args of [["guide", "--locale", "fr"], ["guide", "--json", "{}"], ["guide", "--read-only"]]) {
      expect(() => parseCliArguments(args)).toThrow();
    }
  });

  it("points MCP hosts at the program folder's console entry, or at the bundle from a source build", async () => {
    expect(parseCliArguments(["mcp-config", "--read-only"])).toEqual({ kind: "mcp-config", readOnly: true });
    expect(() => parseCliArguments(["mcp-config", "extra"])).toThrow();

    const programFolder = await mkdtemp(path.join(os.tmpdir(), "sealsvn-program-"));
    try {
      await writeFile(path.join(programFolder, "sealsvn.com"), "");
      expect(mcpServerConfig(true, path.join(programFolder, "SealSVN.exe"))).toEqual({
        name: "sealsvn", command: path.join(programFolder, "sealsvn.com"), args: ["mcp", "--read-only"],
      });
    } finally {
      await rm(programFolder, { recursive: true, force: true });
    }
    const bundle = pathToFileURL(path.join(os.tmpdir(), "server", "dist", "cli.mjs")).href;
    expect(mcpServerConfig(false, process.execPath, bundle)).toEqual({
      name: "sealsvn", command: process.execPath, args: [path.join(os.tmpdir(), "server", "dist", "mcp.mjs")],
    });
  });
});
