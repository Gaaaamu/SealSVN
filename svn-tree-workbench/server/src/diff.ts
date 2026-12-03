import type { DiffLine, FileDiff } from "./types.js";

const HUNK_PATTERN = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
export const MAX_DIFF_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_DIFF_OUTPUT_LINES = 100_000;
export const DIFF_STDERR_HEADROOM_BYTES = 64 * 1024;
export const MAX_DIFF_COMMAND_OUTPUT_BYTES = MAX_DIFF_OUTPUT_BYTES + DIFF_STDERR_HEADROOM_BYTES;

function assertDiffOutputWithinLimits(raw: string): void {
  if (Buffer.byteLength(raw, "utf8") > MAX_DIFF_OUTPUT_BYTES) {
    throw new Error("SVN diff output exceeded the safety limit.");
  }

  let lineCount = 1;
  for (let index = 0; index < raw.length; index += 1) {
    if (raw.charCodeAt(index) !== 0x0a) continue;
    lineCount += 1;
    if (lineCount > MAX_DIFF_OUTPUT_LINES) {
      throw new Error("SVN diff line count exceeded the safety limit.");
    }
  }
}

export function parseUnifiedDiff(raw: string, relativePath: string, size?: number): FileDiff {
  assertDiffOutputWithinLimits(raw);
  const binary = /Cannot display: file marked as a binary type|Binary files .* differ/i.test(raw);
  if (binary) return { path: relativePath, binary: true, raw, lines: [], ...(size === undefined ? {} : { size }) };

  let oldLine: number | undefined;
  let newLine: number | undefined;
  const lines: DiffLine[] = [];
  for (const text of raw.replaceAll("\r\n", "\n").split("\n")) {
    const hunk = HUNK_PATTERN.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      lines.push({ type: "header", text });
      continue;
    }
    if (oldLine === undefined || newLine === undefined || text.startsWith("+++ ") || text.startsWith("--- ")) {
      lines.push({ type: "header", text });
      continue;
    }
    if (text.startsWith("+") && !text.startsWith("+++")) {
      lines.push({ type: "add", newLine, text: text.slice(1) });
      newLine += 1;
    } else if (text.startsWith("-") && !text.startsWith("---")) {
      lines.push({ type: "remove", oldLine, text: text.slice(1) });
      oldLine += 1;
    } else {
      lines.push({ type: "context", oldLine, newLine, text: text.startsWith(" ") ? text.slice(1) : text });
      oldLine += 1;
      newLine += 1;
    }
  }
  return { path: relativePath, binary: false, raw, lines, ...(size === undefined ? {} : { size }) };
}
