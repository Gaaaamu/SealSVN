import { randomUUID } from "node:crypto";
import { CommitListStore, normalizeCommitListPaths, type CommitListChange, type CommitListSnapshot } from "./commit-list.js";
import { planCommitTargets } from "./commit-scope.js";
import { readUnversionedDiff } from "./unversioned-diff.js";
import type { SvnService } from "./svn-service.js";
import type { FileDiff, WorkingCopyInfo } from "./types.js";
import type { CommitMessageBufferInput } from "../../shared/commit-message-buffer.js";

export interface CommitPreparationIssue {
  code: string;
  severity: "blocker" | "action" | "warning";
  path?: string;
  relatedPath?: string;
}

export interface ExactAddResult {
  added: string[];
  skipped: string[];
  included?: CommitListChange;
  includeError?: string;
}

export class CommitPreparationService {
  constructor(
    private readonly service: SvnService,
    private readonly store = new CommitListStore(),
  ) {}

  async info(path: string): Promise<WorkingCopyInfo> {
    return this.service.info(path);
  }

  list(info: WorkingCopyInfo): Promise<CommitListSnapshot> {
    return this.store.read(info);
  }

  updateMessage(info: WorkingCopyInfo, expectedRevision: number, message: string) {
    if (this.service.isWorkingCopyWriteProtected(info)) throw new Error("This working copy is protected as read-only by SVN Tree Workbench.");
    return this.store.updateMessage(info, expectedRevision, message);
  }

  messageBuffers(info: WorkingCopyInfo) { return this.store.messageBuffers(info); }

  saveMessageBuffer(info: WorkingCopyInfo, buffer: CommitMessageBufferInput) {
    if (this.service.isWorkingCopyWriteProtected(info)) throw new Error("This working copy is protected as read-only by SVN Tree Workbench.");
    return this.store.saveMessageBuffer(info, buffer);
  }

  removeMessageBuffer(info: WorkingCopyInfo, editorId: string, expectedRevision: number) {
    if (this.service.isWorkingCopyWriteProtected(info)) throw new Error("This working copy is protected as read-only by SVN Tree Workbench.");
    return this.store.removeMessageBuffer(info, editorId, expectedRevision);
  }

  async assertRevision(info: WorkingCopyInfo, expectedRevision: number): Promise<CommitListSnapshot> {
    const draft = await this.list(info);
    if (draft.revision !== expectedRevision) throw new Error("Commit draft changed; read the current draft and review it again.");
    return draft;
  }

  settle(info: WorkingCopyInfo, revision: number) {
    return this.store.clear(info, revision);
  }

  async summary(info: WorkingCopyInfo) {
    const draft = await this.list(info);
    const snapshot = await this.service.status(info.scopePath, undefined, info);
    const byPath = new Map(snapshot.items.map((item) => [item.path, item]));
    const plan = planCommitTargets(snapshot.items, draft.paths);
    const issues: CommitPreparationIssue[] = plan.blockers.map((blocker) => ({
      code: blocker.code, path: blocker.path, relatedPath: blocker.ancestor, severity: "blocker",
    }));
    if (!draft.message.trim()) issues.push({ code: "message-required", severity: "blocker" });
    if (!draft.paths.length) issues.push({ code: "selection-required", severity: "blocker" });
    if (this.service.isWorkingCopyWriteProtected(info)) issues.push({ code: "read-only", severity: "blocker" });
    const selected = new Set(draft.paths);
    for (const target of plan.targets) {
      const item = byPath.get(target);
      if (!item) { issues.push({ code: "path-no-longer-changed", path: target, severity: "blocker" }); continue; }
      if (item.treeConflicted || item.itemStatus === "conflicted" || item.propertyStatus === "conflicted") {
        issues.push({ code: "conflict", path: target, severity: "blocker" });
      } else if (["missing", "obstructed", "incomplete"].includes(item.itemStatus)) {
        issues.push({ code: item.itemStatus, path: target, severity: "blocker" });
      } else if (!item.isVersioned || item.itemStatus === "unversioned") {
        issues.push({ code: "requires-add", path: target, severity: "action" });
      }
      const counterpart = item.movedFrom ?? item.movedTo;
      if (counterpart && !selected.has(counterpart)) issues.push({ code: "move-counterpart-not-selected", path: target, relatedPath: counterpart, severity: "blocker" });
      if (item.isDirectory && (item.copied || ["deleted", "replaced"].includes(item.itemStatus))) {
        issues.push({ code: "subtree-effect", path: target, severity: "warning" });
      }
    }
    for (const issue of snapshot.unversionedExpansionIssues ?? []) {
      if (draft.paths.some((target) => target === issue.path || target.startsWith(`${issue.path}/`))) {
        issues.push({ code: `unversioned-expansion-${issue.reason}`, path: issue.path, severity: "blocker" });
      }
    }
    const items = draft.paths.map((target) => ({ path: target, status: byPath.get(target) ?? null }));
    const present = items.flatMap((item) => item.status ? [item.status] : []);
    const byStatus: Record<string, number> = {};
    for (const item of present) byStatus[item.itemStatus] = (byStatus[item.itemStatus] ?? 0) + 1;
    await this.assertRevision(info, draft.revision);
    return {
      ...draft, generatedAt: snapshot.generatedAt, statusHash: snapshot.hash, items,
      statistics: {
        selected: draft.paths.length, files: present.filter((item) => !item.isDirectory).length,
        directories: present.filter((item) => item.isDirectory).length, unavailable: items.length - present.length,
        propertyChanges: present.filter((item) => !["none", "normal"].includes(item.propertyStatus)).length,
        byStatus,
      },
      requiredPaths: plan.targets.filter((target) => !selected.has(target)), issues,
      readyForReview: !issues.some((issue) => issue.severity === "blocker"),
    };
  }

  async diffs(info: WorkingCopyInfo, expectedRevision: number, input: readonly string[], signal?: AbortSignal) {
    const draft = await this.assertRevision(info, expectedRevision);
    const paths = normalizeCommitListPaths(input);
    if (!paths.length || paths.length > 50) throw new Error("Specify 1–50 exact paths from the current commit draft.");
    if (paths.some((target) => !draft.paths.includes(target))) throw new Error("Batch diff paths must belong to the current commit draft.");
    const snapshot = await this.service.status(info.scopePath, signal ? { signal } : undefined, info);
    const items: Array<{ path: string; diff?: FileDiff; issue?: string; additions?: number; deletions?: number }> = [];
    let bytes = 0;
    for (const target of paths) {
      signal?.throwIfAborted();
      const status = snapshot.items.find((item) => item.path === target);
      if (!status) { items.push({ path: target, issue: "path-no-longer-changed" }); continue; }
      try {
        // Depth empty prevents a directory from including unstaged children.
        const diff = status.itemStatus === "unversioned"
          ? await readUnversionedDiff(info, target, signal)
          : await this.service.diff(info.scopePath, target, signal, info, true);
        const size = Buffer.byteLength(JSON.stringify(diff), "utf8");
        if (size > 256 * 1024 || bytes + size > 1024 * 1024) {
          items.push({ path: target, issue: "diff-size-limit" }); continue;
        }
        bytes += size;
        items.push({ path: target, diff, additions: diff.lines.filter((line) => line.type === "add").length, deletions: diff.lines.filter((line) => line.type === "remove").length });
      } catch (error) {
        signal?.throwIfAborted();
        items.push({ path: target, issue: error instanceof Error ? error.message : String(error) });
      }
    }
    await this.assertRevision(info, expectedRevision);
    return { revision: draft.revision, statusHash: snapshot.hash, items, complete: items.every((item) => !item.issue) };
  }

  async change(info: WorkingCopyInfo, mode: "add" | "remove", input: readonly string[]): Promise<CommitListChange> {
    if (this.service.isWorkingCopyWriteProtected(info)) throw new Error("This working copy is protected as read-only by SVN Tree Workbench.");
    const paths = normalizeCommitListPaths(input);
    if (mode === "add") {
      const snapshot = await this.service.status(info.scopePath, undefined, info);
      const changed = new Set(snapshot.items.map((item) => item.path));
      const missing = paths.filter((item) => !changed.has(item));
      if (missing.length) throw new Error(`Paths are not present in current SVN changes: ${missing.join(", ")}`);
    }
    return this.store.change(info, mode, paths);
  }

  async addExact(info: WorkingCopyInfo, input: readonly string[], includeInCommitList = false): Promise<ExactAddResult> {
    const paths = normalizeCommitListPaths(input);
    if (paths.length === 0 || paths.length > 1_000) throw new Error("Specify 1–1,000 exact paths to add to SVN.");
    const snapshot = await this.service.status(info.scopePath, undefined, info);
    const status = new Map(snapshot.items.map((item) => [item.path, item]));
    const missing = paths.filter((item) => !status.has(item));
    if (missing.length) throw new Error(`Paths are not present in current SVN changes: ${missing.join(", ")}`);
    const toAdd = paths.filter((item) => status.get(item)?.itemStatus === "unversioned");
    const skipped = paths.filter((item) => status.get(item)?.itemStatus === "added");
    const invalid = paths.filter((item) => !toAdd.includes(item) && !skipped.includes(item));
    if (invalid.length) throw new Error(`Only unversioned or already-added paths are accepted: ${invalid.join(", ")}`);
    let added: string[] = [];
    if (toAdd.length) {
      const sessionId = randomUUID();
      const preview = await this.service.previewAddExact(sessionId, info.scopePath, toAdd, info);
      const result = await this.service.executeAdd(sessionId, preview.previewId);
      added = result.paths;
    }
    if (!includeInCommitList) return { added, skipped };
    try {
      return { added, skipped, included: await this.change(info, "add", paths) };
    } catch (error) {
      return { added, skipped, includeError: error instanceof Error ? error.message : String(error) };
    }
  }
}
