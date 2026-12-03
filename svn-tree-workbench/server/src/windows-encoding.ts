import { spawnSync } from "node:child_process";
import path from "node:path";
import iconv from "iconv-lite";

let cachedEncoding: string | undefined;

export function nativeTextEncoding(): string {
  if (process.platform !== "win32") return "utf8";
  if (cachedEncoding) return cachedEncoding;
  const registryExecutable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const result = spawnSync(
    registryExecutable,
    ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "ACP"],
    { shell: false, windowsHide: true, encoding: "utf8" },
  );
  const codePage = /\bACP\s+REG_SZ\s+(\d+)/i.exec(result.stdout ?? "")?.[1] ?? "65001";
  const candidate = codePage === "65001" ? "utf8" : `cp${codePage}`;
  cachedEncoding = iconv.encodingExists(candidate) ? candidate : "utf8";
  return cachedEncoding;
}

export function encodeNativeText(value: string): Buffer {
  return iconv.encode(value, nativeTextEncoding());
}

function decodeText(value: Buffer, encoding: "utf8" | "native"): string {
  return iconv.decode(value, encoding === "native" ? nativeTextEncoding() : "utf8");
}

export interface StreamTextDecoder {
  write(chunk: Buffer): string;
  end(): string | undefined;
}

/**
 * Decodes a line-oriented stream as UTF-8, falling back to `fallbackEncoding` for any line
 * that is not valid UTF-8. svn.exe on Windows mixes ASCII/UTF-8 text with OS error strings
 * (for example "E731001: 不知道这样的主机。") emitted in the ANSI code page, so a whole-stream
 * UTF-8 decode turns those into U+FFFD. Lines are split on 0x0A, which never appears inside a
 * multi-byte character in UTF-8 or the double-byte Windows code pages.
 */
export function createUtf8LineFallbackDecoder(fallbackEncoding = nativeTextEncoding()): StreamTextDecoder {
  let pending = Buffer.alloc(0);
  const decodeLine = (line: Buffer): string => {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(line);
    } catch {
      return iconv.decode(line, fallbackEncoding);
    }
  };
  return {
    write(chunk) {
      const combined = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const lastNewline = combined.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        pending = Buffer.from(combined);
        return "";
      }
      pending = Buffer.from(combined.subarray(lastNewline + 1));
      let text = "";
      let start = 0;
      while (start <= lastNewline) {
        const newline = combined.indexOf(0x0a, start);
        text += decodeLine(combined.subarray(start, newline + 1));
        start = newline + 1;
      }
      return text;
    },
    end() {
      const text = pending.length ? decodeLine(pending) : "";
      pending = Buffer.alloc(0);
      return text;
    },
  };
}

export function canEncodeNativeText(value: string): boolean {
  return decodeText(encodeNativeText(value), "native") === value;
}
