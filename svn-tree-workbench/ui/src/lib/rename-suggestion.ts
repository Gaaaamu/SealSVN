/**
 * The rename suggestion for a source path: its final segment, so a rename that
 * already knows its source never opens with an empty name field.
 */
export function renameSuggestion(source: string): string {
  const trimmed = source.trim();
  const separator = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separator >= 0 ? trimmed.slice(separator + 1) : trimmed;
}

/**
 * The part of a name an initial rename selection replaces: everything before
 * the last dot, so the extension stays visible. Names without a split point —
 * including directories — are selected whole.
 */
export function renameNameSelection(name: string): { start: number; end: number } {
  const dot = name.lastIndexOf(".");
  return { start: 0, end: dot > 0 ? dot : name.length };
}
