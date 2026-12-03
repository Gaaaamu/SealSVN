export type StatusRefreshNotice = (message: string, tone: "error") => void;

export function reportStatusRefreshFailure(
  error: unknown,
  reportError: boolean,
  showNotice: StatusRefreshNotice,
): undefined {
  if (reportError) {
    showNotice(
      error instanceof Error ? error.message : "Unable to refresh status.",
      "error",
    );
  }
  return undefined;
}
