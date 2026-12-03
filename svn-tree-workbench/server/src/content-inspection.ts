import iconv from "iconv-lite";

export type TextEncoding = "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "native";
export type TextEol = "none" | "lf" | "crlf" | "cr" | "mixed";
export type TextDecodeIssue =
  | "known-binary-signature"
  | "utf32-bom"
  | "invalid-utf8-bom"
  | "incomplete-utf16le"
  | "lossy-utf16le"
  | "incomplete-utf16be"
  | "lossy-utf16be"
  | "nul-byte"
  | "unsupported-text-encoding";

export type TextDecodeResult =
  | { kind: "decoded"; text: string; encoding: TextEncoding }
  | { kind: "rejected"; issue: TextDecodeIssue };

const KNOWN_BINARY_SIGNATURES = [
  Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  Buffer.from([0xff, 0xd8, 0xff]),
  Buffer.from("GIF8", "ascii"),
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from("%PDF-", "ascii"),
  Buffer.from("MZ", "ascii"),
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
  Buffer.from("Rar!", "ascii"),
  Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
  Buffer.from("OggS", "ascii"),
  Buffer.from("RIFF", "ascii"),
];

export function hasKnownBinarySignature(value: Buffer): boolean {
  return KNOWN_BINARY_SIGNATURES.some(
    (signature) => value.subarray(0, signature.length).equals(signature),
  );
}

function normalizedEncodingName(value: string): string {
  return value.toLocaleLowerCase("en-US").replaceAll("-", "").replaceAll("_", "");
}

export function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function decodeTextBytes(
  value: Buffer,
  options: { nativeEncoding?: string } = {},
): TextDecodeResult {
  if (
    value.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0xfe, 0xff])) ||
    value.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0x00, 0x00]))
  ) {
    return { kind: "rejected", issue: "utf32-bom" };
  }

  if (value.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    try {
      return {
        kind: "decoded",
        text: new TextDecoder("utf-8", { fatal: true }).decode(value.subarray(3)),
        encoding: "utf8-bom",
      };
    } catch {
      return { kind: "rejected", issue: "invalid-utf8-bom" };
    }
  }

  if (value.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) {
    const body = value.subarray(2);
    if (body.length % 2 !== 0) return { kind: "rejected", issue: "incomplete-utf16le" };
    const text = iconv.decode(body, "utf16le");
    return !hasUnpairedSurrogate(text) && iconv.encode(text, "utf16le").equals(body)
      ? { kind: "decoded", text, encoding: "utf16le" }
      : { kind: "rejected", issue: "lossy-utf16le" };
  }

  if (value.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) {
    const body = value.subarray(2);
    if (body.length % 2 !== 0) return { kind: "rejected", issue: "incomplete-utf16be" };
    const text = iconv.decode(body, "utf16-be");
    return !hasUnpairedSurrogate(text) && iconv.encode(text, "utf16-be").equals(body)
      ? { kind: "decoded", text, encoding: "utf16be" }
      : { kind: "rejected", issue: "lossy-utf16be" };
  }

  if (hasKnownBinarySignature(value)) return { kind: "rejected", issue: "known-binary-signature" };
  if (value.includes(0)) return { kind: "rejected", issue: "nul-byte" };

  try {
    return {
      kind: "decoded",
      text: new TextDecoder("utf-8", { fatal: true }).decode(value),
      encoding: "utf8",
    };
  } catch {
    const nativeEncoding = options.nativeEncoding;
    if (
      nativeEncoding &&
      normalizedEncodingName(nativeEncoding) !== "utf8" &&
      iconv.encodingExists(nativeEncoding)
    ) {
      const text = iconv.decode(value, nativeEncoding);
      if (iconv.encode(text, nativeEncoding).equals(value)) {
        return { kind: "decoded", text, encoding: "native" };
      }
    }
    return { kind: "rejected", issue: "unsupported-text-encoding" };
  }
}

export function hasBinaryControlCharacters(
  text: string,
  options: { rejectAnyNul?: boolean } = {},
): boolean {
  if (options.rejectAnyNul === true && text.includes("\u0000")) return true;
  const controls = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu)?.length ?? 0;
  return controls > 0 && controls / Math.max(text.length, 1) >= 0.01;
}

export function detectTextEol(text: string): TextEol {
  const crlf = /\r\n/u.test(text);
  const withoutCrlf = text.replaceAll("\r\n", "");
  const lf = withoutCrlf.includes("\n");
  const cr = withoutCrlf.includes("\r");
  const kinds = Number(crlf) + Number(lf) + Number(cr);
  if (kinds > 1) return "mixed";
  if (crlf) return "crlf";
  if (lf) return "lf";
  if (cr) return "cr";
  return "none";
}
