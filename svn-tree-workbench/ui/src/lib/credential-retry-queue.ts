export interface CredentialRetry {
  run: () => Promise<void>;
  /** The repository this retry belongs to; a lease must never cross it. */
  repositoryRoot?: string;
  cancel?: () => void;
}

export interface CredentialRetryFailure {
  index: number;
  error: unknown;
}

export async function runCredentialRetryQueue(
  retries: readonly CredentialRetry[],
): Promise<CredentialRetryFailure[]> {
  const failures: CredentialRetryFailure[] = [];
  for (const [index, retry] of retries.entries()) {
    try {
      await retry.run();
    } catch (error) {
      // A failed retry is cancelled rather than queued again: the lease it was
      // waiting for has already been consumed.
      retry.cancel?.();
      failures.push({ index, error });
    }
  }
  return failures;
}

/**
 * the message key and the arguments for a partial retry, not a
 * sentence.
 *
 * The credential was saved and some pending operation could not use it. That is
 * a real outcome the user has to hear, and it has to be in their language, so
 * this returns the catalog key; the caller translates it and appends the raw
 * diagnostic, which stays untranslated because it is SVN's own text.
 */
export function credentialRetryFailureMessage(
  failures: readonly CredentialRetryFailure[],
): { key: "credential.retry.partialOne" | "credential.retry.partialMany"; count: number } | undefined {
  if (failures.length === 0) return undefined;
  return failures.length === 1
    ? { key: "credential.retry.partialOne", count: 1 }
    : { key: "credential.retry.partialMany", count: failures.length };
}

/** The diagnostic to append after the localized sentence, or nothing. */
export function credentialRetryFailureDetail(failures: readonly CredentialRetryFailure[]): string | undefined {
  const first = failures[0];
  if (!first) return undefined;
  return first.error instanceof Error && first.error.message.trim()
    ? first.error.message.trim()
    : undefined;
}
