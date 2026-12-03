import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SessionCapacityError,
  SessionManager,
} from "../../server/src/session-manager.js";
import type { SvnService } from "../../server/src/svn-service.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

function info(root: string): WorkingCopyInfo {
  return {
    scopePath: root,
    workingCopyRoot: root,
    repositoryRoot: "file:///repository",
    repositoryUrl: `file:///repository/${path.basename(root)}`,
    repositoryUuid: "uuid",
    revision: 1,
  };
}

describe("working-copy session families", () => {
  it("serializes concurrent activation so one local copy gets one child session", async () => {
    const first = info(path.resolve("C:/test/first"));
    const second = info(path.resolve("C:/test/second"));
    let releaseSecondBase: (() => void) | undefined;
    const secondBaseReady = new Promise<void>((resolve) => {
      releaseSecondBase = resolve;
    });
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => {
        if (target.workingCopyRoot === second.workingCopyRoot) await secondBaseReady;
        return path.dirname(target.workingCopyRoot);
      },
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(fakeService);
    const source = await sessions.createWithInfo(first);
    sessions.configureWindow(source, "first", [
      { id: "first", scopePath: first.scopePath },
      { id: "second", scopePath: second.scopePath },
    ]);

    const left = sessions.activateWorkingCopy(source, "second", second);
    const right = sessions.activateWorkingCopy(source, "second", second);
    releaseSecondBase!();
    const [firstActivation, secondActivation] = await Promise.all([left, right]);

    expect(firstActivation.token).toBe(secondActivation.token);
    expect(firstActivation.id).toBe(secondActivation.id);
    expect(firstActivation.token).not.toBe(source.token);
    sessions.clear();
  });

  it("inherits explicit host read-only and recalculates per-root policy for each child", async () => {
    const first = info(path.resolve("C:/test/source"));
    const protectedTarget = info(path.resolve("C:/test/protected"));
    const writableTarget = info(path.resolve("C:/test/writable"));
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: (target: WorkingCopyInfo) =>
        target.workingCopyRoot === protectedTarget.workingCopyRoot,
      clearSession: () => undefined,
    } as unknown as SvnService;

    const writableFamily = new SessionManager(fakeService);
    const writableSource = await writableFamily.createWithInfo(first);
    writableFamily.configureWindow(writableSource, "source", [
      { id: "source", scopePath: first.scopePath },
      { id: "protected", scopePath: protectedTarget.scopePath },
      { id: "writable", scopePath: writableTarget.scopePath },
    ]);
    expect((await writableFamily.activateWorkingCopy(
      writableSource,
      "protected",
      protectedTarget,
    )).readOnly).toBe(true);
    expect((await writableFamily.activateWorkingCopy(
      writableSource,
      "writable",
      writableTarget,
    )).readOnly).toBe(false);

    const readOnlyFamily = new SessionManager(fakeService);
    const readOnlySource = await readOnlyFamily.createWithInfo(first, true);
    readOnlyFamily.configureWindow(readOnlySource, "source", [
      { id: "source", scopePath: first.scopePath },
      { id: "writable", scopePath: writableTarget.scopePath },
    ]);
    expect((await readOnlyFamily.activateWorkingCopy(
      readOnlySource,
      "writable",
      writableTarget,
    )).readOnly).toBe(true);
    writableFamily.clear();
    readOnlyFamily.clear();
  });

  it("suspends an inactive child session until metadata revocation commits or rolls back", async () => {
    const first = info(path.resolve("C:/test/revocation-source"));
    const second = info(path.resolve("C:/test/revocation-target"));
    const disposedSessionIds: string[] = [];
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(
      fakeService,
      (sessionId) => disposedSessionIds.push(sessionId),
    );
    const source = await sessions.createWithInfo(first);
    sessions.configureWindow(source, "source", [
      { id: "source", scopePath: first.scopePath },
      { id: "target", scopePath: second.scopePath },
    ]);
    const target = await sessions.activateWorkingCopy(source, "target", second);

    const rolledBack = sessions.beginWorkingCopyRevocation(source, "target");
    expect(sessions.get(target.token)).toBeUndefined();
    expect(sessions.get(source.token)).toBe(source);
    sessions.cancelWorkingCopyRevocation(source, rolledBack);
    expect(sessions.get(target.token)).toBe(target);
    expect(disposedSessionIds).toEqual([]);

    const committed = sessions.beginWorkingCopyRevocation(source, "target");
    sessions.commitWorkingCopyRevocation(source, committed);
    expect(sessions.get(target.token)).toBeUndefined();
    expect(sessions.allowedWorkingCopyIds(source)).not.toContain("target");
    expect(disposedSessionIds).toEqual([target.id]);
    sessions.clear();
  });

  it("keeps idle sessions alive until the host service explicitly disposes them", async () => {
    const sourceInfo = info(path.resolve("C:/test/idle-session-source"));
    const targetInfo = info(path.resolve("C:/test/idle-session-target"));
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(fakeService);
    const source = await sessions.createWithInfo(sourceInfo);
    sessions.configureWindow(source, "source", [
      { id: "source", scopePath: sourceInfo.scopePath },
      { id: "target", scopePath: targetInfo.scopePath },
    ]);
    const target = await sessions.activateWorkingCopy(source, "target", targetInfo);
    source.lastSeenAt = new Date(0).toISOString();
    target.lastSeenAt = new Date(0).toISOString();

    expect(sessions.get(source.token)).toBe(source);
    expect(sessions.get(target.token)).toBe(target);
    sessions.clear();
    expect(sessions.get(source.token)).toBeUndefined();
    expect(sessions.get(target.token)).toBeUndefined();
  });

  it("protects suspended and source sessions from capacity eviction until revocation rolls back", async () => {
    const sourceInfo = info(path.resolve("C:/test/revocation-capacity-source"));
    const targetInfo = info(path.resolve("C:/test/revocation-capacity-target"));
    const protectedSessionIds = new Set<string>();
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(
      fakeService,
      () => undefined,
      (sessionId) => !protectedSessionIds.has(sessionId),
    );
    const source = await sessions.createWithInfo(sourceInfo);
    sessions.configureWindow(source, "source", [
      { id: "source", scopePath: sourceInfo.scopePath },
      { id: "target", scopePath: targetInfo.scopePath },
    ]);
    const target = await sessions.activateWorkingCopy(source, "target", targetInfo);
    for (let index = 0; index < 30; index += 1) {
      const filler = await sessions.createWithInfo(info(path.resolve(`C:/test/revocation-filler-${index}`)));
      protectedSessionIds.add(filler.id);
    }

    const revocation = sessions.beginWorkingCopyRevocation(source, "target");
    await expect(
      sessions.createWithInfo(info(path.resolve("C:/test/revocation-over-capacity"))),
    ).rejects.toBeInstanceOf(SessionCapacityError);
    sessions.cancelWorkingCopyRevocation(source, revocation);

    expect(sessions.get(source.token)).toBe(source);
    expect(sessions.get(target.token)).toBe(target);
    sessions.clear();
  });

  it("keeps source protection reference-counted across overlapping revocations", async () => {
    const sourceInfo = info(path.resolve("C:/test/revocation-overlap-source"));
    const firstTargetInfo = info(path.resolve("C:/test/revocation-overlap-first"));
    const secondTargetInfo = info(path.resolve("C:/test/revocation-overlap-second"));
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(fakeService);
    const source = await sessions.createWithInfo(sourceInfo);
    sessions.configureWindow(source, "source", [
      { id: "source", scopePath: sourceInfo.scopePath },
      { id: "first", scopePath: firstTargetInfo.scopePath },
      { id: "second", scopePath: secondTargetInfo.scopePath },
    ]);
    const firstTarget = await sessions.activateWorkingCopy(source, "first", firstTargetInfo);
    await sessions.activateWorkingCopy(source, "second", secondTargetInfo);
    const firstRevocation = sessions.beginWorkingCopyRevocation(source, "first");
    const secondRevocation = sessions.beginWorkingCopyRevocation(source, "second");
    sessions.cancelWorkingCopyRevocation(source, firstRevocation);
    expect(sessions.get(firstTarget.token)).toBe(firstTarget);
    expect(sessions.get(source.token)).toBe(source);

    sessions.cancelWorkingCopyRevocation(source, secondRevocation);
    expect(sessions.get(source.token)).toBe(source);
    sessions.clear();
  });

  it("never evicts active sessions when the global session capacity is reached", async () => {
    const activeSessionIds = new Set<string>();
    const disposedSessionIds: string[] = [];
    const fakeService = {
      checkoutBaseForWorkingCopy: async (target: WorkingCopyInfo) => path.dirname(target.workingCopyRoot),
      isWorkingCopyWriteProtected: () => false,
      clearSession: () => undefined,
    } as unknown as SvnService;
    const sessions = new SessionManager(
      fakeService,
      (sessionId) => disposedSessionIds.push(sessionId),
      (sessionId) => !activeSessionIds.has(sessionId),
    );
    for (let index = 0; index < 32; index += 1) {
      const session = await sessions.createWithInfo(info(path.resolve(`C:/test/copy-${index}`)));
      activeSessionIds.add(session.id);
    }

    await expect(
      sessions.createWithInfo(info(path.resolve("C:/test/over-capacity"))),
    ).rejects.toBeInstanceOf(SessionCapacityError);
    expect(disposedSessionIds).toEqual([]);
    sessions.clear();
  });
});
