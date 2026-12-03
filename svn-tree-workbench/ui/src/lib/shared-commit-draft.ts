import type { CommitListChange, CommitListSnapshot } from "../types.js";

interface DraftApi {
  commitList(): Promise<CommitListSnapshot>;
  setCommitMessage(revision: number, message: string): Promise<CommitListSnapshot & { conflict: boolean }>;
  changeCommitList(mode: "add" | "remove", paths: string[]): Promise<CommitListChange>;
}

export interface LocalCommitMessage {
  message: string;
  baseRevision: number | null;
  requiresReview?: boolean;
}

/** One browser's unsaved text. The durable authority remains the server draft. */
export class SharedCommitDraft {
  draft: CommitListSnapshot = { revision: -1, paths: [], message: "" };
  message: string;
  pending: boolean;
  conflict = false;
  recovered = false;
  error = "";
  private baseRevision: number | null;
  private saving: Promise<boolean> | undefined;
  private changing: Promise<boolean> | undefined;

  constructor(
    private readonly api: DraftApi,
    local: LocalCommitMessage | undefined,
    private readonly changed: () => void,
    private readonly persist: (local: LocalCommitMessage | undefined) => void,
  ) {
    this.message = local?.message ?? "";
    this.pending = Boolean(local);
    this.baseRevision = local?.baseRevision ?? null;
    this.recovered = local?.requiresReview === true;
    this.conflict = this.recovered;
  }

  get loaded() { return this.draft.revision >= 0; }

  private emit() {
    this.persist(this.pending ? { message: this.message, baseRevision: this.baseRevision, ...(this.recovered ? { requiresReview: true } : {}) } : undefined);
    this.changed();
  }

  private accept(next: CommitListSnapshot) {
    if (next.revision <= this.draft.revision) return;
    this.draft = next;
    if (!this.pending) this.message = next.message;
    else if (this.baseRevision === null && next.message === "") this.baseRevision = next.revision;
    else if (next.revision !== this.baseRevision) this.conflict = true;
    this.emit();
  }

  async refresh() {
    const next = await this.api.commitList();
    // An in-flight save owns its response; a concurrent poll can see that
    // write before its HTTP response arrives and must not invent a conflict.
    if (!this.saving && !this.changing) this.accept(next);
  }

  edit(message: string) {
    if (!this.pending) this.baseRevision = this.loaded ? this.draft.revision : null;
    this.message = message;
    this.pending = true;
    this.error = "";
    this.emit();
  }

  restore(local: LocalCommitMessage) {
    this.message = local.message;
    this.baseRevision = local.baseRevision;
    this.pending = true;
    this.conflict = true;
    this.recovered = true;
    this.error = "";
    this.emit();
  }

  flush(): Promise<boolean> {
    if (this.changing) return this.changing.then(() => this.flush(), () => false);
    if (this.saving) return this.saving;
    this.saving = this.save().finally(() => { this.saving = undefined; });
    return this.saving;
  }

  private async save() {
    if (!this.loaded || this.conflict) return false;
    try {
      while (this.pending) {
        const message = this.message;
        const next = await this.api.setCommitMessage(this.baseRevision ?? this.draft.revision, message);
        if (next.conflict) {
          this.draft = next;
          this.conflict = true;
          this.emit();
          return false;
        }
        this.draft = next;
        this.baseRevision = next.revision;
        this.pending = this.message !== message;
        this.error = "";
        this.emit();
      }
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.emit();
      return false;
    }
  }

  useShared() {
    this.recovered = false;
    this.pending = false;
    this.conflict = false;
    this.error = "";
    this.message = this.draft.message;
    this.emit();
  }

  saveMine() {
    this.recovered = false;
    this.baseRevision = this.draft.revision;
    this.conflict = false;
    this.error = "";
    return this.flush();
  }

  async change(mode: "add" | "remove", paths: string[]): Promise<boolean> {
    if (this.changing) await this.changing;
    if (!await this.flush()) return false;
    if (this.changing) return this.change(mode, paths);
    const changing = this.changePaths(mode, paths).finally(() => {
      if (this.changing === changing) this.changing = undefined;
    });
    this.changing = changing;
    return changing;
  }

  private async changePaths(mode: "add" | "remove", paths: string[]) {
    const before = this.draft;
    const next = await this.api.changeCommitList(mode, paths);
    const ownRevision = before.revision + (next.added.length || next.removed.length ? 1 : 0);
    // Typing can start while the move request is in flight. Rebase only
    // over this known list-only write, never over a concurrent remote edit.
    if (this.pending && this.baseRevision === before.revision && next.revision === ownRevision && next.message === before.message) {
      this.baseRevision = next.revision;
    }
    this.accept(next);
    return true;
  }
}
