import type { ExclusiveOperationLease } from "./exclusive-operation";

export type WriteIntentLease = ExclusiveOperationLease;

export type AcquireWriteIntent = (
  key: string,
  existing?: WriteIntentLease,
  continuationOf?: string,
) => WriteIntentLease | undefined;

export type ReleaseWriteIntent = (lease: WriteIntentLease) => unknown;

export type RequestCredentials = (
  retry?: () => Promise<void>,
  repositoryRoot?: string,
  cancel?: () => void,
) => void;
