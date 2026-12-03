import { describe, expect, it } from "vitest";
import {
  REMOTE_QA_REAP_LIMIT,
  createRemoteQaNamespaceName,
  parseRemoteQaListXml,
  reapStaleRemoteQaNamespaces,
  selectStaleRemoteQaNamespaces,
  type RemoteQaCommandRunner,
  type RemoteQaListEntry,
} from "../support/remote-qa-namespaces.js";

const remoteRoot = "https://svn.example.test/repository/qa";
const nowMs = Date.parse("2026-07-27T12:00:00.000Z");
const oldNamespace = "svn-tree-workbench-qa-20260725115959-a1b2c3d4";
const currentNamespace = "svn-tree-workbench-qa-20260727110000-b1c2d3e4";
const oldCommit = "2026-07-25T11:59:59.000Z";
const currentCommit = "2026-07-27T11:00:00.000Z";

function listXml(entries: readonly RemoteQaListEntry[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<lists>
  <list path="${remoteRoot}">
${entries.map((entry) => `    <entry kind="${entry.kind}">
      <name>${entry.name}</name>
      <commit revision="1"><date>${entry.committedAt}</date></commit>
    </entry>`).join("\n")}
  </list>
</lists>`;
}

function infoOrListRunner(entries: () => readonly RemoteQaListEntry[]): {
  calls: string[][];
  run: RemoteQaCommandRunner;
} {
  const calls: string[][] = [];
  return {
    calls,
    run: async (args) => {
      calls.push(args);
      if (args[0] === "info") return { stdout: `${remoteRoot}\n` };
      if (args[0] === "list") return { stdout: listXml(entries()) };
      if (args[0] === "delete") return { stdout: "" };
      throw new Error(`Unexpected command: ${args[0]}`);
    },
  };
}

describe("remote QA namespace reaping", () => {
  it("creates only the strict timestamp and lowercase hexadecimal namespace form", () => {
    expect(createRemoteQaNamespaceName(new Date("2026-07-27T01:02:03.000Z"), "a1b2c3d4"))
      .toBe("svn-tree-workbench-qa-20260727010203-a1b2c3d4");
    expect(() => createRemoteQaNamespaceName(new Date("invalid"), "a1b2c3d4")).toThrow(/timestamp/i);
    expect(() => createRemoteQaNamespaceName(new Date(), "A1B2C3D4")).toThrow(/lowercase hexadecimal/i);
  });

  it("selects only direct directory entries whose strict name and commit timestamps both exceed the fixed TTL", () => {
    const entries: RemoteQaListEntry[] = [
      { kind: "dir", name: oldNamespace, committedAt: oldCommit },
      { kind: "file", name: "svn-tree-workbench-qa-20260725115958-a1b2c3d5", committedAt: oldCommit },
      { kind: "dir", name: currentNamespace, committedAt: oldCommit },
      { kind: "dir", name: "svn-tree-workbench-qa-20260725115957-a1b2c3d6", committedAt: currentCommit },
      { kind: "dir", name: "svn-tree-workbench-qa-20261301115957-a1b2c3d7", committedAt: oldCommit },
      { kind: "dir", name: "svn-tree-workbench-qa-20260725115957-A1B2C3D8", committedAt: oldCommit },
      { kind: "dir", name: "../svn-tree-workbench-qa-20260725115957-a1b2c3d9", committedAt: oldCommit },
      { kind: "dir", name: "svn-tree-workbench-qa-20260725115956-a1b2c3da", committedAt: "invalid" },
      { kind: "dir", name: "svn-tree-workbench-qa-20260725115955-a1b2c3db", committedAt: "2026-02-30T00:00:00.000000Z" },
    ];

    expect(selectStaleRemoteQaNamespaces(entries, nowMs)).toEqual([oldNamespace]);
  });

  it("rejects an exact-root identity mismatch before listing or deleting", async () => {
    const calls: string[][] = [];
    const run: RemoteQaCommandRunner = async (args) => {
      calls.push(args);
      return { stdout: "https://svn.example.test/repository/not-qa\n" };
    };

    await expect(reapStaleRemoteQaNamespaces({ remoteRoot, run, nowMs })).rejects.toThrow(/unexpected target/i);
    expect(calls).toEqual([[
      "info",
      "--show-item",
      "url",
      "--non-interactive",
      "--",
      remoteRoot,
    ]]);
  });

  it("lists only immediate children and deletes only the exact planned namespace URL", async () => {
    const fixture = infoOrListRunner(() => [
      { kind: "dir", name: oldNamespace, committedAt: oldCommit },
      { kind: "dir", name: currentNamespace, committedAt: currentCommit },
    ]);

    await expect(reapStaleRemoteQaNamespaces({ remoteRoot, run: fixture.run, nowMs }))
      .resolves.toEqual([oldNamespace]);
    expect(fixture.calls[1]).toEqual([
      "list",
      "--xml",
      "--depth",
      "immediates",
      "--revision",
      "HEAD",
      "--non-interactive",
      "--",
      remoteRoot,
    ]);
    expect(fixture.calls.filter(([command]) => command === "delete")).toEqual([[
      "delete",
      "-m",
      `SVN Tree Workbench stale remote QA cleanup: ${oldNamespace}`,
      "--non-interactive",
      "--",
      `${remoteRoot}/${oldNamespace}`,
    ]]);
  });

  it("fails closed before deletion when the planned candidate count exceeds the cap", async () => {
    const entries = Array.from({ length: REMOTE_QA_REAP_LIMIT + 1 }, (_, index) => ({
      kind: "dir",
      name: `svn-tree-workbench-qa-20260725000000-${index.toString(16).padStart(8, "0")}`,
      committedAt: oldCommit,
    }));
    const fixture = infoOrListRunner(() => entries);

    await expect(reapStaleRemoteQaNamespaces({ remoteRoot, run: fixture.run, nowMs })).rejects.toThrow(/more than 20/i);
    expect(fixture.calls.some(([command]) => command === "delete")).toBe(false);
  });

  it("lets concurrent reapers converge after one removes the same stale namespace without touching active runs", async () => {
    const entries = new Map<string, RemoteQaListEntry>([
      [oldNamespace, { kind: "dir", name: oldNamespace, committedAt: oldCommit }],
      [currentNamespace, { kind: "dir", name: currentNamespace, committedAt: currentCommit }],
    ]);
    const deleteTargets: string[] = [];
    let initialListCalls = 0;
    let releaseInitialLists!: () => void;
    const initialListsReady = new Promise<void>((resolve) => {
      releaseInitialLists = resolve;
    });
    const run: RemoteQaCommandRunner = async (args) => {
      if (args[0] === "info") return { stdout: `${remoteRoot}\n` };
      if (args[0] === "list") {
        initialListCalls += 1;
        if (initialListCalls <= 2) {
          if (initialListCalls === 2) releaseInitialLists();
          await initialListsReady;
          return { stdout: listXml([...entries.values()]) };
        }
        return { stdout: listXml([...entries.values()]) };
      }
      if (args[0] === "delete") {
        const target = args.at(-1)!;
        deleteTargets.push(target);
        if (!entries.delete(oldNamespace)) throw new Error("namespace was already removed");
        return { stdout: "" };
      }
      throw new Error(`Unexpected command: ${args[0]}`);
    };

    await expect(Promise.all([
      reapStaleRemoteQaNamespaces({ remoteRoot, run, nowMs }),
      reapStaleRemoteQaNamespaces({ remoteRoot, run, nowMs }),
    ])).resolves.toEqual([[oldNamespace], [oldNamespace]]);
    expect(deleteTargets).toEqual([
      `${remoteRoot}/${oldNamespace}`,
      `${remoteRoot}/${oldNamespace}`,
    ]);
    expect(entries.has(currentNamespace)).toBe(true);
  });

  it("propagates a delete failure when an exact follow-up listing still contains the candidate", async () => {
    const fixture = infoOrListRunner(() => [
      { kind: "dir", name: oldNamespace, committedAt: oldCommit },
    ]);
    fixture.run = async (args) => {
      fixture.calls.push(args);
      if (args[0] === "info") return { stdout: `${remoteRoot}\n` };
      if (args[0] === "list") {
        return { stdout: listXml([{ kind: "dir", name: oldNamespace, committedAt: oldCommit }]) };
      }
      throw new Error("remote delete denied");
    };

    await expect(reapStaleRemoteQaNamespaces({ remoteRoot, run: fixture.run, nowMs })).rejects.toThrow(/delete denied/i);
    expect(fixture.calls.filter(([command]) => command === "list")).toHaveLength(2);
  });

  it("rejects malformed list XML without attempting any deletion", async () => {
    const calls: string[][] = [];
    const run: RemoteQaCommandRunner = async (args) => {
      calls.push(args);
      if (args[0] === "info") return { stdout: `${remoteRoot}\n` };
      return { stdout: "<lists><list>" };
    };

    await expect(reapStaleRemoteQaNamespaces({ remoteRoot, run, nowMs })).rejects.toThrow(/malformed XML/i);
    expect(() => parseRemoteQaListXml("<lists><list>")).toThrow(/malformed XML/i);
    expect(calls.some(([command]) => command === "delete")).toBe(false);
  });
});
