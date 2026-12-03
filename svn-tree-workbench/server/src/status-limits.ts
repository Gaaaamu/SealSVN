export const MAX_STATUS_XML_BYTES = 32 * 1024 * 1024;
// A refresh can inspect several independent working copies through externals.
// Keep the aggregate bounded as well as every individual SVN process result.
export const MAX_REFRESH_OVERVIEW_XML_BYTES = 64 * 1024 * 1024;
export const STATUS_XML_OUTPUT_HEADROOM_BYTES = 64 * 1024;
export const MAX_STATUS_COMMAND_OUTPUT_BYTES =
  MAX_STATUS_XML_BYTES + STATUS_XML_OUTPUT_HEADROOM_BYTES;
export const MAX_STATUS_XML_ENTRIES = 100_000;
export const MAX_STATUS_RESULT_ITEMS = 10_000;
// Unversioned directories are walked locally (no SVN output to parse), so a
// status that includes their contents may hold far more items than SVN reports.
export const MAX_EXPANDED_STATUS_ITEMS = 100_000;
export const MAX_STATUS_STAT_CONCURRENCY = 32;
// The plain local status scan stats every versioned file and touches no
// network. A large working copy with a cold file cache needs minutes, so this
// only guards against a hung process; callers cancel through their signal.
export const LOCAL_STATUS_TIMEOUT_MS = 15 * 60_000;
export const MAX_REPOSITORY_EXTERNAL_OWNERS = 512;

export const MAX_SINGLE_INFO_XML_BYTES = 4 * 1024 * 1024;
export const MAX_SINGLE_INFO_COMMAND_OUTPUT_BYTES =
  MAX_SINGLE_INFO_XML_BYTES + STATUS_XML_OUTPUT_HEADROOM_BYTES;

function safetyLimitError(subject: string, limit: string): Error {
  return new Error(`${subject} exceeded the safety limit (${limit}).`);
}

export function assertSingleInfoXmlWithinLimits(xml: string): void {
  if (Buffer.byteLength(xml, "utf8") > MAX_SINGLE_INFO_XML_BYTES) {
    throw safetyLimitError("SVN info XML", `${MAX_SINGLE_INFO_XML_BYTES} UTF-8 bytes`);
  }
}

export function assertStatusXmlWithinLimits(xml: string, subject = "SVN status XML"): void {
  if (Buffer.byteLength(xml, "utf8") > MAX_STATUS_XML_BYTES) {
    throw safetyLimitError(subject, `${MAX_STATUS_XML_BYTES} UTF-8 bytes`);
  }

  let entryCount = 0;
  for (const _match of xml.matchAll(/<entry(?=[\s/>])/giu)) {
    entryCount += 1;
    if (entryCount > MAX_STATUS_XML_ENTRIES) {
      throw safetyLimitError(subject, `${MAX_STATUS_XML_ENTRIES} entries`);
    }
  }
}

export function assertStatusResultWithinLimits(
  count: number,
  subject = "SVN status result",
  maxItems = MAX_STATUS_RESULT_ITEMS,
): void {
  if (!Number.isSafeInteger(maxItems) || maxItems < 0) {
    throw new Error("SVN status result limit must be a non-negative safe integer.");
  }
  if (count > maxItems) {
    throw safetyLimitError(subject, `${maxItems} items`);
  }
}

export function assertRefreshOverviewXmlWithinLimits(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error("SVN refresh overview XML size must be a non-negative safe integer.");
  }
  if (bytes > MAX_REFRESH_OVERVIEW_XML_BYTES) {
    throw safetyLimitError("SVN refresh overview aggregate XML", `${MAX_REFRESH_OVERVIEW_XML_BYTES} UTF-8 bytes`);
  }
}

export async function mapWithConcurrencyLimit<T, U>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<U>,
): Promise<U[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new Error("Concurrency must be a positive safe integer.");
  }
  if (values.length === 0) return [];

  const results = new Array<U>(values.length);
  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const worker = async () => {
    while (!failed && nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await mapper(values[index]!, index);
      } catch (error) {
        if (!failed) {
          failed = true;
          firstError = error;
        }
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, () => worker()),
  );
  if (failed) throw firstError;
  return results;
}
