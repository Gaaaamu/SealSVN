export const MAX_LOG_XML_BYTES = 16 * 1024 * 1024;
export const LOG_STDERR_HEADROOM_BYTES = 64 * 1024;
export const MAX_LOG_COMMAND_OUTPUT_BYTES =
  MAX_LOG_XML_BYTES + LOG_STDERR_HEADROOM_BYTES;
export const MAX_LOG_ENTRIES = 200;
export const MAX_LOG_CHANGED_PATHS = 20_000;
export const MAX_LOG_MESSAGE_UTF8_BYTES = 128 * 1024;
export const MAX_LOG_MESSAGE_CHARACTERS = 100_000;

export interface LogParseLimits {
  maxXmlBytes: number;
  maxEntries: number;
  maxChangedPaths: number;
  maxMessageUtf8Bytes: number;
  maxMessageCharacters: number;
}

export const DEFAULT_LOG_PARSE_LIMITS: Readonly<LogParseLimits> = Object.freeze({
  maxXmlBytes: MAX_LOG_XML_BYTES,
  maxEntries: MAX_LOG_ENTRIES,
  maxChangedPaths: MAX_LOG_CHANGED_PATHS,
  maxMessageUtf8Bytes: MAX_LOG_MESSAGE_UTF8_BYTES,
  maxMessageCharacters: MAX_LOG_MESSAGE_CHARACTERS,
});

export function logSafetyLimitError(subject: string, limit: string): Error {
  return new Error(`${subject} exceeded the safety limit (${limit}).`);
}
