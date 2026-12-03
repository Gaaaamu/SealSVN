import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import {
  decodeTextBytes,
  detectTextEol,
  hasBinaryControlCharacters,
  hasKnownBinarySignature,
  hasUnpairedSurrogate,
} from "../../server/src/content-inspection.js";

describe("shared content inspection", () => {
  it.each([
    ["PNG", Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    ["JPEG", Buffer.from([0xff, 0xd8, 0xff])],
    ["GIF", Buffer.from("GIF89a", "ascii")],
    ["ZIP", Buffer.from([0x50, 0x4b, 0x03, 0x04])],
    ["PDF", Buffer.from("%PDF-1.7", "ascii")],
    ["PE", Buffer.from("MZ", "ascii")],
    ["ELF", Buffer.from([0x7f, 0x45, 0x4c, 0x46])],
    ["RAR", Buffer.from("Rar!", "ascii")],
    ["7-Zip", Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
    ["Ogg", Buffer.from("OggS", "ascii")],
    ["RIFF", Buffer.from("RIFF", "ascii")],
  ])("recognizes the canonical %s binary signature", (_label, bytes) => {
    expect(hasKnownBinarySignature(bytes)).toBe(true);
  });

  it("does not classify ordinary text as a binary signature", () => {
    expect(hasKnownBinarySignature(Buffer.from("plain text", "utf8"))).toBe(false);
  });

  it("uses a shared control threshold with an explicit strict-NUL policy", () => {
    expect(hasBinaryControlCharacters("plain\ttext\n")).toBe(false);
    expect(hasBinaryControlCharacters(`${"a".repeat(100)}\u0000`)).toBe(false);
    expect(hasBinaryControlCharacters(`${"a".repeat(100)}\u0000`, { rejectAnyNul: true })).toBe(true);
    expect(hasBinaryControlCharacters(`\u0001${"a".repeat(99)}`)).toBe(true);
    expect(hasBinaryControlCharacters(`\u0001${"a".repeat(100)}`)).toBe(false);
  });

  it.each([
    ["paired supplementary character", "before 😀 after", false],
    ["trailing high surrogate", "broken\ud800", true],
    ["high surrogate before ordinary text", "broken\ud800x", true],
    ["leading low surrogate", "\udc00broken", true],
  ] as const)("classifies %s without relying on out-of-range comparisons", (_label, value, expected) => {
    expect(hasUnpairedSurrogate(value)).toBe(expected);
  });

  it.each([
    ["UTF-8", Buffer.from("hello", "utf8"), { kind: "decoded", text: "hello", encoding: "utf8" }],
    [
      "UTF-8 BOM",
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hello", "utf8")]),
      { kind: "decoded", text: "hello", encoding: "utf8-bom" },
    ],
    ["UTF-8 BOM only", Buffer.from([0xef, 0xbb, 0xbf]), { kind: "decoded", text: "", encoding: "utf8-bom" }],
    [
      "UTF-16LE",
      Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode("hello 😀", "utf16le")]),
      { kind: "decoded", text: "hello 😀", encoding: "utf16le" },
    ],
    [
      "UTF-16BE",
      Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode("hello 😀", "utf16-be")]),
      { kind: "decoded", text: "hello 😀", encoding: "utf16be" },
    ],
  ] as const)("decodes canonical %s text", (_label, bytes, expected) => {
    expect(decodeTextBytes(bytes)).toEqual(expected);
  });

  it.each([
    ["UTF-32BE BOM", Buffer.from([0x00, 0x00, 0xfe, 0xff]), "utf32-bom"],
    ["UTF-32LE BOM", Buffer.from([0xff, 0xfe, 0x00, 0x00]), "utf32-bom"],
    ["invalid UTF-8 BOM body", Buffer.from([0xef, 0xbb, 0xbf, 0xff]), "invalid-utf8-bom"],
    ["incomplete UTF-16LE", Buffer.from([0xff, 0xfe, 0x41]), "incomplete-utf16le"],
    ["lossy UTF-16LE", Buffer.from([0xff, 0xfe, 0x00, 0xd8]), "lossy-utf16le"],
    ["incomplete UTF-16BE", Buffer.from([0xfe, 0xff, 0x41]), "incomplete-utf16be"],
    ["lossy UTF-16BE", Buffer.from([0xfe, 0xff, 0xd8, 0x00]), "lossy-utf16be"],
    ["raw NUL", Buffer.from([0x61, 0x00, 0x62]), "nul-byte"],
    ["binary signature", Buffer.from("%PDF-1.7", "ascii"), "known-binary-signature"],
    ["unsupported encoding", Buffer.from([0x63, 0x61, 0x66, 0xe9]), "unsupported-text-encoding"],
  ] as const)("returns the precise rejection issue for %s", (_label, bytes, issue) => {
    expect(decodeTextBytes(bytes)).toEqual({ kind: "rejected", issue });
  });

  it("only uses an explicitly allowed, lossless non-UTF-8 native fallback", () => {
    const bytes = iconv.encode("café", "windows-1252");
    expect(decodeTextBytes(bytes, { nativeEncoding: "windows-1252" })).toEqual({
      kind: "decoded",
      text: "café",
      encoding: "native",
    });
    expect(decodeTextBytes(bytes)).toEqual({
      kind: "rejected",
      issue: "unsupported-text-encoding",
    });
    expect(decodeTextBytes(bytes, { nativeEncoding: "utf-8" })).toEqual({
      kind: "rejected",
      issue: "unsupported-text-encoding",
    });
    expect(decodeTextBytes(bytes, { nativeEncoding: "not-a-real-encoding" })).toEqual({
      kind: "rejected",
      issue: "unsupported-text-encoding",
    });
  });

  it.each([
    ["plain", "none"],
    ["one\ntwo\n", "lf"],
    ["one\r\ntwo\r\n", "crlf"],
    ["one\rtwo\r", "cr"],
    ["one\r\ntwo\n", "mixed"],
    ["one\r\ntwo\r", "mixed"],
    ["one\ntwo\r", "mixed"],
  ] as const)("classifies %j with the canonical EOL taxonomy", (text, expected) => {
    expect(detectTextEol(text)).toBe(expected);
  });
});
