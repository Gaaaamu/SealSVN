import type { RepositoryCheckState, RepositoryStatusSnapshot } from "../types";
import type { MessageKey } from "../i18n/types";

export function incomingFeedback(snapshot: RepositoryStatusSnapshot | undefined, check: RepositoryCheckState, checking: boolean, stale: boolean, includeExternals: boolean): { key: MessageKey; confirmed: boolean; retry: boolean } {
  if (checking || check.state === "checking") return { key: snapshot ? "incoming.checkingCached" : "incoming.checking", confirmed: false, retry: false };
  if (check.state === "failed") return { key: snapshot ? "incoming.failedCached" : "incoming.failed", confirmed: false, retry: true };
  if (check.state === "cancelled") return { key: "incoming.cancelled", confirmed: false, retry: true };
  if (check.state === "partial") return { key: "incoming.partial", confirmed: false, retry: true };
  if (stale || (snapshot && snapshot.includeExternals !== includeExternals)) return { key: "incoming.stale", confirmed: false, retry: true };
  if (snapshot && check.state === "complete") return { key: "incoming.upToDate", confirmed: true, retry: false };
  return { key: "incoming.uncheckedTitle", confirmed: false, retry: false };
}
