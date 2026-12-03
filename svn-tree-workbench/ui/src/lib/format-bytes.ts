/**
 * One byte-size format for the whole interface, so a Diff header and a recovery
 * record never disagree about how large the same file is.
 */
export function formatByteSize(size: number, options: { unknown?: string } = {}): string {
  if (!Number.isFinite(size) || size < 0) return options.unknown ?? "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
