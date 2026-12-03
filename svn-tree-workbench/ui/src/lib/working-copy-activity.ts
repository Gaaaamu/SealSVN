import type { WorkingCopyEntry } from "../types.js";

export const WORKING_COPY_ACTIVITY_POLL_INTERVAL_MS = 1_000;

export function isWorkingCopyActivityActive(entry: WorkingCopyEntry): boolean {
  return entry.activity?.state === "queued"
    || entry.activity?.state === "running"
    || entry.activity?.state === "cancelling";
}

export function shouldPollWorkingCopyActivity(
  managerOpen: boolean,
  entries: readonly WorkingCopyEntry[],
): boolean {
  return managerOpen || entries.some(isWorkingCopyActivityActive);
}
