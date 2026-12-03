import type { CommitMessageBuffer, CommitMessageBufferInput } from "../../../shared/commit-message-buffer.js";
import type { LocalCommitMessage } from "./shared-commit-draft.js";
import type { WorkingCopyUiStateContext } from "./working-copy-ui-state.js";

interface RecoveryApi {
  commitMessageBuffers(): Promise<CommitMessageBuffer[]>;
  saveCommitMessageBuffer(buffer: CommitMessageBufferInput): Promise<{ conflict: boolean }>;
  removeCommitMessageBuffer(editorId: string, revision: number): Promise<{ conflict: boolean }>;
}

/** One editor's queue survives view changes; each window owns a different ID. */
export class CommitMessageRecovery {
  readonly editorId = crypto.randomUUID();
  local: LocalCommitMessage | undefined;
  buffers: CommitMessageBuffer[] = [];
  error = false;
  loadError = false;
  private revision = 0;
  private savedRevision = 0;
  private queue = Promise.resolve();
  private signature = "";
  private adopted: CommitMessageBuffer | undefined;
  readonly listeners = new Set<() => void>();

  constructor(private readonly api: RecoveryApi) {}

  private notify() { for (const listener of this.listeners) listener(); }

  async load() {
    try {
      this.buffers = (await this.api.commitMessageBuffers()).filter((buffer) => buffer.editorId !== this.editorId);
      this.loadError = false;
    } catch { this.loadError = true; }
    this.notify();
  }

  adopt(buffer: CommitMessageBuffer) {
    this.adopted = buffer;
    return { message: buffer.message, baseRevision: buffer.baseRevision };
  }

  persist(local: LocalCommitMessage | undefined, retry = false) {
    this.local = local;
    const signature = JSON.stringify(local) ?? "";
    if (signature === this.signature && !retry) return;
    this.signature = signature;
    const revision = ++this.revision;
    const adopted = this.adopted;
    this.queue = this.queue.then(async () => {
      // A slow disk must not turn rapid typing into a queue of obsolete copies.
      if (local && revision !== this.revision) return;
      try {
        if (local) {
          const result = await this.api.saveCommitMessageBuffer({ editorId: this.editorId, revision, message: local.message, baseRevision: local.baseRevision });
          if (result.conflict) throw new Error("Recovery buffer revision conflict."); // internal-invariant
          this.savedRevision = revision;
        } else {
          if (this.savedRevision) await this.api.removeCommitMessageBuffer(this.editorId, this.savedRevision);
          if (adopted) {
            await this.api.removeCommitMessageBuffer(adopted.editorId, adopted.revision);
            if (this.adopted === adopted) this.adopted = undefined;
            await this.load();
          }
        }
        this.error = false;
      } catch { this.error = true; }
      this.notify();
    });
    return this.queue;
  }

  async discard(buffer: CommitMessageBuffer) {
    try {
      const result = await this.api.removeCommitMessageBuffer(buffer.editorId, buffer.revision);
      this.error = result.conflict;
      await this.load();
    } catch { this.error = true; this.notify(); }
  }
}

const editorScopes = new WeakMap<RecoveryApi, Map<string, CommitMessageRecovery>>();

export function messageRecoveryFor(api: RecoveryApi, context: WorkingCopyUiStateContext): CommitMessageRecovery {
  const key = JSON.stringify([context.scopeId, context.repositoryUuid]);
  let editors = editorScopes.get(api);
  if (!editors) { editors = new Map(); editorScopes.set(api, editors); }
  let editor = editors.get(key);
  if (!editor) { editor = new CommitMessageRecovery(api); editors.set(key, editor); }
  return editor;
}

/** Includes edits in a Changes view that is currently unmounted. */
export function hasUnsavedCommitMessages(api: RecoveryApi): boolean {
  if ([...(editorScopes.get(api)?.values() ?? [])].some((editor) => editor.local !== undefined)) return true;
  try {
    for (let index = 0; index < window.sessionStorage.length; index += 1) {
      const key = window.sessionStorage.key(index);
      if (key?.startsWith("svn-tree-workbench:working-copy-ui-state.v1:")
        && JSON.parse(window.sessionStorage.getItem(key) ?? "null")?.changes?.sharedMessagePending) return true;
    }
  } catch { /* The in-memory editors still protect unsaved input. */ }
  return false;
}
