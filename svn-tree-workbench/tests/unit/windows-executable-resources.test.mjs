import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import packageMetadata from "../../package.json" with { type: "json" };
import {
  formatWindowsVersion,
  parseGroupIcon,
  parseVersionResource,
} from "../../scripts/inspect-windows-exe.mjs";

function alignDword(value) {
  return (value + 3) & ~3;
}

function versionBlock(key, type, value, children = []) {
  const keyBytes = Buffer.from(`${key}\0`, "utf16le");
  const valueOffset = alignDword(6 + keyBytes.length);
  const childOffset = alignDword(valueOffset + value.length);
  const childBytes = Buffer.concat(children);
  const result = Buffer.alloc(childOffset + childBytes.length);
  result.writeUInt16LE(result.length, 0);
  result.writeUInt16LE(type === 1 ? value.length / 2 : value.length, 2);
  result.writeUInt16LE(type, 4);
  keyBytes.copy(result, 6);
  value.copy(result, valueOffset);
  childBytes.copy(result, childOffset);
  return result;
}

function stringBlock(key, value) {
  return versionBlock(key, 1, Buffer.from(`${value}\0`, "utf16le"));
}

describe("Windows executable resource inspector", () => {
  it("parses a group icon without treating 256 as zero pixels", () => {
    const group = Buffer.alloc(6 + 2 * 14);
    group.writeUInt16LE(1, 2);
    group.writeUInt16LE(2, 4);
    group[6] = 16;
    group[7] = 16;
    group.writeUInt16LE(1, 10);
    group.writeUInt16LE(32, 12);
    group.writeUInt32LE(123, 14);
    group.writeUInt16LE(7, 18);
    group[20] = 0;
    group[21] = 0;
    group.writeUInt16LE(1, 24);
    group.writeUInt16LE(32, 26);
    group.writeUInt32LE(456, 28);
    group.writeUInt16LE(8, 32);

    expect(parseGroupIcon(group)).toEqual([
      expect.objectContaining({ size: 16, height: 16, resourceId: 7, byteLength: 123 }),
      expect.objectContaining({ size: 256, height: 256, resourceId: 8, byteLength: 456 }),
    ]);
  });

  it("parses fixed and string version metadata without a platform tool", () => {
    const fixedInfo = Buffer.alloc(52);
    fixedInfo.writeUInt32LE(0xfeef04bd, 0);
    fixedInfo.writeUInt32LE(0x00000007, 8);
    fixedInfo.writeUInt32LE(0, 12);
    fixedInfo.writeUInt32LE(0x00000007, 16);
    fixedInfo.writeUInt32LE(0, 20);
    const table = versionBlock("040904b0", 1, Buffer.alloc(0), [
      stringBlock("ProductName", "SealSVN"),
      stringBlock("FileDescription", "SealSVN"),
    ]);
    const stringFileInfo = versionBlock("StringFileInfo", 1, Buffer.alloc(0), [table]);
    const resource = versionBlock("VS_VERSION_INFO", 0, fixedInfo, [stringFileInfo]);

    expect(parseVersionResource(resource)).toMatchObject({
      fileVersion: "0.7.0.0",
      productVersion: "0.7.0.0",
      strings: { ProductName: "SealSVN", FileDescription: "SealSVN" },
    });
    expect(formatWindowsVersion(0x00080001, 0x00020003)).toBe("8.1.2.3");
  });

  it("keeps unsigned resource editing and explicit runtime icon wiring in the desktop contract", async () => {
    const desktopMain = await readFile(path.resolve("desktop/src/main.ts"), "utf8");
    expect(packageMetadata.build.win).toMatchObject({
      icon: "icon.ico",
      signExecutable: false,
    });
    expect(packageMetadata.description).toBe("SealSVN");
    expect(packageMetadata.build.win).not.toHaveProperty("signAndEditExecutable");
    expect(packageMetadata.build.extraResources).toContainEqual({
      from: "desktop/resources/icon.ico",
      to: "icon.ico",
    });
    expect(desktopMain).toContain('if (app.isPackaged) return path.join(process.resourcesPath, "icon.ico");');
    expect(desktopMain).toContain("icon: desktopIconPath(),");
  });
});
