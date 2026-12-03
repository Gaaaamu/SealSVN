import { withLocalStateLock } from "../../server/src/local-state-lock.js";

const [identityPath, endpointName, rawHoldMs, rawTimeoutMs] = process.argv.slice(2);
const holdMs = Number(rawHoldMs);
const timeoutMs = Number(rawTimeoutMs);

if (!identityPath || !endpointName || !Number.isSafeInteger(holdMs) || !Number.isSafeInteger(timeoutMs)) {
  throw new Error("Usage: local-state-lock-child <identity> <namespace> <hold-ms> <timeout-ms>");
}

await withLocalStateLock(identityPath, {
  endpointName,
  timeoutMs,
  busyError: () => new Error("LOCK_BUSY"),
}, async () => {
  process.stdout.write("LOCK_ACQUIRED\n");
  await new Promise((resolve) => setTimeout(resolve, holdMs));
});
process.stdout.write("LOCK_RELEASED\n");
