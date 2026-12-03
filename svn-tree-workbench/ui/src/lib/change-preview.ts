// the retired working-checkbox operand is gone; the draft binding is
// exactly (includedForCommit, message, statusHash).
export function changePreviewContextSignature(
  includedForCommit: ReadonlySet<string>,
  commitMessage: string,
  statusHash: string,
): string {
  return JSON.stringify([
    [...includedForCommit].sort(),
    commitMessage,
    statusHash,
  ]);
}
