import { lstat, open } from "node:fs/promises";
import { decodeTextBytes, hasKnownBinarySignature } from "./content-inspection.js";
import { resolvePathWithin } from "./path-security.js";
import type { FileDiff, WorkingCopyInfo } from "./types.js";

/** Read one new node against an empty base, without scheduling it for SVN. */
export async function readUnversionedDiff(info: WorkingCopyInfo, target: string, signal?: AbortSignal): Promise<FileDiff> {
  signal?.throwIfAborted();
  const absolute = await resolvePathWithin(target, info.scopePath, info.workingCopyRoot);
  const details = await lstat(absolute);
  if (details.isSymbolicLink()) throw new Error("Symbolic links cannot be read as a new-file diff.");
  if (details.isDirectory()) return { path: target, binary: false, raw: "", lines: [] };
  if (!details.isFile()) throw new Error("Only ordinary files can be read as a new-file diff.");
  const maximumBytes = 256 * 1024;
  const handle = await open(absolute, "r");
  try {
    const before = await handle.stat();
    if (before.size > maximumBytes) throw new Error("New-file diff exceeds the 256 KiB limit.");
    const buffer = Buffer.alloc(maximumBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
      signal?.throwIfAborted();
    }
    if (bytesRead > maximumBytes) throw new Error("New-file diff exceeds the 256 KiB limit.");
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error("New file changed while reading its diff; read it again.");
    signal?.throwIfAborted();
    const bytes = buffer.subarray(0, bytesRead);
    const decoded = decodeTextBytes(bytes);
    if (decoded.kind === "rejected") {
      if (hasKnownBinarySignature(bytes) || decoded.issue === "nul-byte") return { path: target, binary: true, raw: "", lines: [], size: bytesRead };
      throw new Error(`New-file diff cannot decode the text: ${decoded.issue}`);
    }
    const contents = decoded.text.replaceAll("\r\n", "\n").split("\n");
    const hasFinalNewline = contents.at(-1) === "";
    if (hasFinalNewline) contents.pop();
    const lines = contents.map((text, index) => ({ type: "add" as const, newLine: index + 1, text }));
    const raw = `--- /dev/null\n+++ ${target}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line.text}\n`).join("")}${!hasFinalNewline && lines.length ? "\\ No newline at end of file\n" : ""}`;
    return { path: target, binary: false, raw, lines, size: bytesRead };
  } finally { await handle.close(); }
}
