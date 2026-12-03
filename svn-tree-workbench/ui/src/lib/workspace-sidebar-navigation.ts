export interface IncomingChangesNavigationState {
  count: number | undefined;
  checking: boolean;
  stale: boolean;
}

function describeChangeCount(count: number): string {
  return `${count} change${count === 1 ? "" : "s"}`;
}

export function incomingChangesAriaLabel({
  count,
  checking,
  stale,
}: IncomingChangesNavigationState): string {
  const prefix = "Incoming Changes";
  if (checking) {
    return count === undefined
      ? `${prefix}, repository check in progress`
      : `${prefix}, repository check in progress, cached result: ${describeChangeCount(count)}`;
  }
  if (count === undefined) return `${prefix}, not checked`;
  if (stale) return `${prefix}, stale cached result: ${describeChangeCount(count)}`;
  return `${prefix}, ${describeChangeCount(count)}`;
}
