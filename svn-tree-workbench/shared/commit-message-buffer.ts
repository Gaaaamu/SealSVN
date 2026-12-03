/** A private editor recovery copy, never an alternative shared commit draft. */
export interface CommitMessageBuffer {
  editorId: string;
  revision: number;
  baseRevision: number | null;
  message: string;
  updatedAt: string;
}

export type CommitMessageBufferInput = Omit<CommitMessageBuffer, "updatedAt">;
