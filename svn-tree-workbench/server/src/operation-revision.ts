export type WriteRevisionOperation = "Checkout" | "Update" | "Switch";

export function normalizeWriteRevision(
  value: string | undefined,
  operation: WriteRevisionOperation,
): string {
  const normalized = (value ?? "HEAD").trim().toUpperCase();
  if (normalized === "HEAD") return normalized;
  if (!/^\d+$/u.test(normalized)) {
    throw new Error(`${operation} revision must be HEAD or a positive safe integer.`);
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${operation} revision must be HEAD or a positive safe integer.`);
  }
  return normalized;
}
