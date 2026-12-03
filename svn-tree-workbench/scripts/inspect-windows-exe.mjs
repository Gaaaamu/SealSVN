import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RESOURCE_TYPE = {
  icon: 3,
  groupIcon: 14,
  version: 16,
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function assertRange(buffer, offset, length, description) {
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0 || offset + length > buffer.length) {
    throw new Error(`Invalid ${description} range in Windows executable.`);
  }
}

function readUint16(buffer, offset, description) {
  assertRange(buffer, offset, 2, description);
  return buffer.readUInt16LE(offset);
}

function readUint32(buffer, offset, description) {
  assertRange(buffer, offset, 4, description);
  return buffer.readUInt32LE(offset);
}

function alignDword(value) {
  return (value + 3) & ~3;
}

function parsePeLayout(buffer) {
  if (buffer.toString("ascii", 0, 2) !== "MZ") throw new Error("Windows executable is missing the MZ header.");
  const peOffset = readUint32(buffer, 0x3c, "DOS PE offset");
  if (buffer.toString("ascii", peOffset, peOffset + 4) !== "PE\0\0") throw new Error("Windows executable is missing the PE header.");
  const sectionCount = readUint16(buffer, peOffset + 6, "PE section count");
  const optionalHeaderSize = readUint16(buffer, peOffset + 20, "optional header size");
  const optionalHeaderOffset = peOffset + 24;
  const optionalHeaderMagic = readUint16(buffer, optionalHeaderOffset, "optional header magic");
  const directoryOffset = optionalHeaderOffset + (optionalHeaderMagic === 0x20b ? 112 : optionalHeaderMagic === 0x10b ? 96 : 0);
  if (!directoryOffset) throw new Error("Windows executable has an unsupported optional header.");
  const resourceRva = readUint32(buffer, directoryOffset + 16, "resource directory RVA");
  const resourceSize = readUint32(buffer, directoryOffset + 20, "resource directory size");
  if (!resourceRva || !resourceSize) throw new Error("Windows executable has no resource directory.");
  const sectionsOffset = optionalHeaderOffset + optionalHeaderSize;
  const sections = [];
  for (let index = 0; index < sectionCount; index += 1) {
    const offset = sectionsOffset + index * 40;
    assertRange(buffer, offset, 40, "PE section");
    sections.push({
      virtualSize: readUint32(buffer, offset + 8, "section virtual size"),
      virtualAddress: readUint32(buffer, offset + 12, "section virtual address"),
      rawSize: readUint32(buffer, offset + 16, "section raw size"),
      rawOffset: readUint32(buffer, offset + 20, "section raw offset"),
    });
  }
  const rvaToOffset = (rva, description) => {
    const section = sections.find((candidate) => rva >= candidate.virtualAddress
      && rva < candidate.virtualAddress + Math.max(candidate.virtualSize, candidate.rawSize));
    if (!section) throw new Error(`Windows executable cannot map ${description} RVA.`);
    const offset = section.rawOffset + rva - section.virtualAddress;
    assertRange(buffer, offset, 1, description);
    return offset;
  };
  return {
    resourceOffset: rvaToOffset(resourceRva, "resource directory"),
    rvaToOffset,
  };
}

function parseResourceDirectory(buffer, resourceOffset, relativeOffset) {
  const directoryOffset = resourceOffset + relativeOffset;
  assertRange(buffer, directoryOffset, 16, "resource directory");
  const entryCount = readUint16(buffer, directoryOffset + 12, "resource named count")
    + readUint16(buffer, directoryOffset + 14, "resource ID count");
  const entries = [];
  for (let index = 0; index < entryCount; index += 1) {
    const entryOffset = directoryOffset + 16 + index * 8;
    const nameOrId = readUint32(buffer, entryOffset, "resource entry name");
    const dataOffset = readUint32(buffer, entryOffset + 4, "resource entry data offset");
    entries.push({
      id: nameOrId & 0x80000000 ? undefined : nameOrId,
      isDirectory: Boolean(dataOffset & 0x80000000),
      relativeOffset: dataOffset & 0x7fffffff,
    });
  }
  return entries;
}

function resourceLeaves(buffer, layout, typeId) {
  const resourceRoot = parseResourceDirectory(buffer, layout.resourceOffset, 0);
  const typeEntry = resourceRoot.find((entry) => entry.id === typeId);
  if (!typeEntry?.isDirectory) return [];
  const leaves = [];
  const walk = (relativeOffset, path) => {
    for (const entry of parseResourceDirectory(buffer, layout.resourceOffset, relativeOffset)) {
      const nextPath = [...path, entry.id];
      if (entry.isDirectory) {
        walk(entry.relativeOffset, nextPath);
        continue;
      }
      const dataEntryOffset = layout.resourceOffset + entry.relativeOffset;
      assertRange(buffer, dataEntryOffset, 16, "resource data entry");
      const dataRva = readUint32(buffer, dataEntryOffset, "resource data RVA");
      const dataSize = readUint32(buffer, dataEntryOffset + 4, "resource data size");
      const dataOffset = layout.rvaToOffset(dataRva, "resource data");
      assertRange(buffer, dataOffset, dataSize, "resource data");
      leaves.push({ path: nextPath, bytes: buffer.subarray(dataOffset, dataOffset + dataSize) });
    }
  };
  walk(typeEntry.relativeOffset, []);
  return leaves;
}

function resourceId(leaf, position) {
  const id = leaf.path[position];
  if (!Number.isInteger(id)) throw new Error("Windows executable resource uses an unsupported named entry.");
  return id;
}

export function parseGroupIcon(buffer) {
  if (buffer.length < 6) throw new Error("Windows group icon is truncated.");
  if (readUint16(buffer, 0, "group icon reserved") !== 0 || readUint16(buffer, 2, "group icon type") !== 1) {
    throw new Error("Windows group icon has an invalid header.");
  }
  const count = readUint16(buffer, 4, "group icon entry count");
  assertRange(buffer, 6, count * 14, "group icon entries");
  return Array.from({ length: count }, (_, index) => {
    const offset = 6 + index * 14;
    return {
      size: buffer[offset] || 256,
      height: buffer[offset + 1] || 256,
      planes: readUint16(buffer, offset + 4, "group icon planes"),
      bitCount: readUint16(buffer, offset + 6, "group icon bit count"),
      byteLength: readUint32(buffer, offset + 8, "group icon byte length"),
      resourceId: readUint16(buffer, offset + 12, "group icon resource ID"),
    };
  });
}

function readUtf16Zero(buffer, offset, limit) {
  let cursor = offset;
  while (cursor + 1 < limit && buffer.readUInt16LE(cursor) !== 0) cursor += 2;
  if (cursor + 1 >= limit) throw new Error("Windows version resource contains an unterminated UTF-16 key.");
  return { value: buffer.subarray(offset, cursor).toString("utf16le"), nextOffset: cursor + 2 };
}

function parseVersionBlock(buffer, offset, limit) {
  const length = readUint16(buffer, offset, "version block length");
  if (!length) throw new Error("Windows version resource contains a zero-length block.");
  const blockEnd = offset + length;
  if (blockEnd > limit) throw new Error("Windows version resource block exceeds its parent.");
  const valueLength = readUint16(buffer, offset + 2, "version block value length");
  const type = readUint16(buffer, offset + 4, "version block type");
  const key = readUtf16Zero(buffer, offset + 6, blockEnd);
  const valueOffset = alignDword(key.nextOffset);
  const valueByteLength = type === 1 ? valueLength * 2 : valueLength;
  assertRange(buffer, valueOffset, valueByteLength, "version block value");
  if (valueOffset + valueByteLength > blockEnd) throw new Error("Windows version resource value exceeds its block.");
  const children = [];
  let childOffset = alignDword(valueOffset + valueByteLength);
  while (childOffset + 2 <= blockEnd && readUint16(buffer, childOffset, "version child length") !== 0) {
    const child = parseVersionBlock(buffer, childOffset, blockEnd);
    children.push(child);
    childOffset = alignDword(child.endOffset);
  }
  return {
    key: key.value,
    type,
    value: buffer.subarray(valueOffset, valueOffset + valueByteLength),
    children,
    endOffset: blockEnd,
  };
}

export function formatWindowsVersion(ms, ls) {
  return [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff].join(".");
}

export function parseVersionResource(buffer) {
  const root = parseVersionBlock(buffer, 0, buffer.length);
  if (root.key !== "VS_VERSION_INFO" || root.value.length < 24) {
    throw new Error("Windows executable has an invalid VS_VERSION_INFO resource.");
  }
  if (readUint32(root.value, 0, "VS_FIXEDFILEINFO signature") !== 0xfeef04bd) {
    throw new Error("Windows executable has an invalid VS_FIXEDFILEINFO signature.");
  }
  const strings = {};
  const visit = (block) => {
    if (block.type === 1 && block.value.length > 0) {
      strings[block.key] = block.value.toString("utf16le").replace(/\0+$/u, "");
    }
    block.children.forEach(visit);
  };
  root.children.forEach(visit);
  return {
    fileVersion: formatWindowsVersion(readUint32(root.value, 8, "file version MS"), readUint32(root.value, 12, "file version LS")),
    productVersion: formatWindowsVersion(readUint32(root.value, 16, "product version MS"), readUint32(root.value, 20, "product version LS")),
    strings,
  };
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function inspectWindowsExecutable(buffer) {
  const layout = parsePeLayout(buffer);
  const iconLeaves = resourceLeaves(buffer, layout, RESOURCE_TYPE.icon);
  const iconsById = new Map(iconLeaves.map((leaf) => [resourceId(leaf, 0), leaf.bytes]));
  const iconGroups = resourceLeaves(buffer, layout, RESOURCE_TYPE.groupIcon).map((leaf) => {
    const entries = parseGroupIcon(leaf.bytes);
    return {
      resourceId: resourceId(leaf, 0),
      languageId: resourceId(leaf, 1),
      entries: entries.map((entry) => {
        const bytes = iconsById.get(entry.resourceId);
        if (!bytes) throw new Error(`Windows group icon references missing RT_ICON ${entry.resourceId}.`);
        return {
          ...entry,
          isPng: bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE),
          sha256: digest(bytes),
        };
      }),
    };
  });
  const versionLeaf = resourceLeaves(buffer, layout, RESOURCE_TYPE.version)[0];
  if (!versionLeaf) throw new Error("Windows executable has no version resource.");
  return { version: parseVersionResource(versionLeaf.bytes), iconGroups };
}

export async function inspectWindowsExecutableFile(targetPath) {
  return inspectWindowsExecutable(await readFile(targetPath));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetPath = process.argv[2];
  if (!targetPath) throw new Error("Usage: node scripts/inspect-windows-exe.mjs <exe-path>");
  process.stdout.write(`${JSON.stringify(await inspectWindowsExecutableFile(resolve(targetPath)), null, 2)}\n`);
}
