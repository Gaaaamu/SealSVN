import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { shouldBlockAnotherWrite } from "../../ui/src/lib/active-job-presentation.js";
import { OperationJobConflictError, OperationJobManager } from "../../server/src/operation-jobs.js";

async function source(relativePath: string): Promise<string> {
  return readFile(path.resolve(relativePath), "utf8");
}

function hold(manager: OperationJobManager, sessionId: string, kind: string, resourceKey?: string) {
  return manager.create({
    sessionId,
    kind,
    ...(resourceKey === undefined ? {} : { resourceKey }),
    async run(context) {
      await new Promise<void>((resolve) => {
        context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
}

describe("separated execution, verification, pending, and read state", () => {
  it("does not let an unread result block an unrelated task", async () => {
    // A finished command whose result nobody has looked at yet is `acknowledged:
    // false`. That is a notification state, not a lock: only a still-running
    // command, or a done one whose postflight has not settled, may refuse work.
    expect(shouldBlockAnotherWrite(undefined, "job-1", "running")).toBe(true);
    expect(shouldBlockAnotherWrite(undefined, "job-1", "queued")).toBe(true);
    expect(shouldBlockAnotherWrite(undefined, "job-1", "succeeded")).toBe(false);
    expect(shouldBlockAnotherWrite(undefined, "job-1", "failed")).toBe(false);
    expect(shouldBlockAnotherWrite(undefined, "job-1", "cancelled")).toBe(false);
  });

  it("still refuses work while a finished command has not been verified", () => {
    // the command exited, but the working-copy check did not complete. The
    // old bug reported that as "not failed" and let the next write start.
    const unverified = { id: "job-2", visible: false, acknowledged: false, postflightPending: true };
    expect(shouldBlockAnotherWrite(unverified, "job-2", "succeeded")).toBe(true);
    // Once verification settled — even with the result still unread — it stops
    // blocking, and only the notification remains.
    const verified = { id: "job-2", visible: false, acknowledged: false, postflightPending: false };
    expect(shouldBlockAnotherWrite(verified, "job-2", "succeeded")).toBe(false);
  });

  it("never blocks on credentials the user still has to supply", () => {
    expect(shouldBlockAnotherWrite(undefined, "job-3", "failed", "SVN_AUTH_REQUIRED")).toBe(false);
  });

  it("allows a verified conflict continuation while its own terminal result still needs attention", () => {
    const pending = { id: "update-1", visible: true, acknowledged: false, postflightPending: true };
    expect(shouldBlockAnotherWrite(pending, "update-1", "succeeded", undefined, "update-1")).toBe(false);
    expect(shouldBlockAnotherWrite(pending, "update-1", "failed", undefined, "update-1")).toBe(false);
    expect(shouldBlockAnotherWrite(pending, "update-1", "succeeded")).toBe(true);
    expect(shouldBlockAnotherWrite(pending, "update-1", "succeeded", undefined, "other-job")).toBe(true);
  });

  it.each(["queued", "running", "cancelling"] as const)("never bypasses an actual %s writer for a conflict continuation", (state) => {
    const pending = { id: "update-1", visible: true, acknowledged: false, postflightPending: true };
    expect(shouldBlockAnotherWrite(pending, "update-1", state, undefined, "update-1")).toBe(true);
    expect(shouldBlockAnotherWrite(pending, "resolve-1", state, undefined, "update-1")).toBe(true);
  });

  it("keeps the result window out of the foreground set that blocks other tasks", async () => {
    const [app, gate] = await Promise.all([
      source("ui/src/App.tsx"),
      source("ui/src/hooks/useForegroundDialog.ts"),
    ]);
    // A refactor moved the set into one derived hook so a new task surface cannot
    // change one gate without the others; App is left reading the single value.
    const foreground = /useForegroundDialog\(\{([\s\S]*?)\}\)/u.exec(app)?.[1] ?? "";
    const derived = /Boolean\(([\s\S]*?)\);/u.exec(gate)?.[1] ?? "";

    for (const surface of [
      "operationDraftOpen",
      "operationPreviewOpen",
      "credentialDialogOpen",
      "discardConfirmationOpen",
      "aboutOpen",
      "recoveryRestoreOpen",
    ]) {
      expect(foreground, `App must feed ${surface}`).toContain(surface);
      expect(derived, `the gate must include ${surface}`).toContain(surface);
    }
    // The update/commit result window and the presented job are deliberately
    // absent: an unread result must not stand in the way of the next task.
    expect(gate).not.toContain("presentedJob");
    expect(gate).not.toContain("resultWindow");
    expect(app).toMatch(/const foregroundDialogOpen = useForegroundDialog\(\{/u);
    // The same value still gates the toolbar-level progress surface.
    expect(app).toMatch(/visible=\{Boolean\(presentedJob\)[^}]*&& !foregroundDialogOpen\}/u);
  });

  it("serializes one physical copy while leaving independent copies alone", async () => {
    const manager = new OperationJobManager();
    const alpha = hold(manager, "session-a", "update", "C:/work/alpha");

    // Same physical copy: the guard refuses the second write.
    expect(() => hold(manager, "session-a", "commit", "C:/work/alpha")).toThrow(OperationJobConflictError);
    expect(() => hold(manager, "session-b", "commit", "C:/work/alpha")).toThrow(OperationJobConflictError);

    // Different copy in the same session: unrelated work, not a global lock.
    const beta = hold(manager, "session-a", "commit", "C:/work/beta");
    expect(beta.resourceKey).toBe("C:/work/beta");
    expect(manager.list("session-a").map((job) => job.resourceKey).sort())
      .toEqual(["C:/work/alpha", "C:/work/beta"]);

    manager.cancel("session-a", alpha.id);
    manager.cancel("session-a", beta.id);
  });

  it("derives the job's resource key from the working-copy root the server resolved", async () => {
    const server = await source("server/src/http-server.ts");
    const service = await source("server/src/svn-service.ts");

    // The guard is fed the same value the service's own write mutex resolves,
    // so the two layers can never disagree about what contends.
    expect(server).toContain("const requireWorkingCopyRoot = () => {");
    expect(service).toContain("private async withResourceWrite<T>(sessionId: string, resourcePath: string, action: () => Promise<T>): Promise<T> {");
    expect(service).toContain("const resourceKey = await this.canonicalWriteResource(resourcePath);");
    // Every approved write job names a resource; none falls back to a global key.
    const resourceKeys = server.match(/resourceKey: /gu) ?? [];
    expect(resourceKeys.length).toBeGreaterThanOrEqual(5);
    expect(server).not.toMatch(/resourceKey: `?(?:global|session)/u);
  });

  it("gives every generic operation form a server-side declaration", async () => {
    const [dialogs, consequences] = await Promise.all([
      source("ui/src/components/OperationDialogs.tsx"),
      source("server/src/operation-consequences.ts"),
    ]);

    // The form's kind list is the set of operations the generic confirmation
    // presents; each one must reach storeOperationPreview with a plan, either
    // from its own measured planner or from the declared table.
    const formKinds = /type FormOperationKind = Exclude<OperationKind, ([^)]*)>/u.exec(dialogs)?.[1] ?? "";
    expect(formKinds).toContain('"revert"');
    const declared = [...consequences.matchAll(/^  "?([a-z-]+)"?: \{$/gmu)].map((match) => match[1]!);
    const measured = ["commit", "revert", "conflict-edit", "recovery-restore"];
    for (const kind of [
      "checkout", "add", "delete", "move", "rename", "update", "cleanup", "resolve",
      "lock", "unlock", "switch", "relocate", "branch", "tag", "merge",
      "property-set", "property-delete", "ignore", "patch-apply",
    ]) {
      expect(declared.includes(kind) || measured.includes(kind), `${kind} reaches no plan`).toBe(true);
    }
    // The transitional fallback in the dialog still exists for a preview with
    // no plan, but it is now the exception rather than the rule.
    expect(dialogs).toContain("const destructive = preview.plan");
    expect(dialogs).toContain("preview.plan.confirmationTier === \"consequence\"");
  });
});
