export interface WorkingCopyHandoffPermit {
  readonly dirtyEpoch: number;
}

export interface WorkingCopyHandoffPermitRequest {
  previousPermit?: WorkingCopyHandoffPermit;
  readDirtyEpoch: () => number;
  hasProtectedDraft: () => boolean;
  confirmDiscard: () => Promise<boolean>;
}

function permitFor(dirtyEpoch: number): WorkingCopyHandoffPermit {
  return Object.freeze({ dirtyEpoch });
}

export function workingCopyHandoffPermitIsCurrent(
  permit: WorkingCopyHandoffPermit,
  dirtyEpoch: number,
): boolean {
  return permit.dirtyEpoch === dirtyEpoch;
}

export async function requestWorkingCopyHandoffPermit({
  previousPermit,
  readDirtyEpoch,
  hasProtectedDraft,
  confirmDiscard,
}: WorkingCopyHandoffPermitRequest): Promise<WorkingCopyHandoffPermit | undefined> {
  const dirtyEpoch = readDirtyEpoch();
  if (previousPermit && workingCopyHandoffPermitIsCurrent(previousPermit, dirtyEpoch)) {
    return previousPermit;
  }
  if (!hasProtectedDraft()) {
    return readDirtyEpoch() === dirtyEpoch ? permitFor(dirtyEpoch) : undefined;
  }
  if (!await confirmDiscard()) return undefined;
  return readDirtyEpoch() === dirtyEpoch ? permitFor(dirtyEpoch) : undefined;
}
