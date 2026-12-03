const HANDOFF_WARNING_STORAGE_PREFIX = "svn-tree-workbench:handoff-warning";

// The two throws below are host-contract violations, not user conditions: the
// app always derives both keys from a verified session, so neither sentence can
// reach a user. `internal-invariant` marks them for the bare-string audit so it
// keeps reporting the strings that genuinely can surface.
export function scopedSessionStorageKey(baseKey: string, scopeId: string): string {
  const normalizedScope = scopeId.trim();
  if (!normalizedScope) throw new Error("A session storage scope is required."); // internal-invariant
  return `${baseKey}:${normalizedScope}`;
}

export function handoffWarningStorageKey(sessionId: string): string {
  const normalizedSessionId = sessionId.trim();
  if (!normalizedSessionId) throw new Error("A handoff warning session is required."); // internal-invariant
  return `${HANDOFF_WARNING_STORAGE_PREFIX}:${normalizedSessionId}`;
}
