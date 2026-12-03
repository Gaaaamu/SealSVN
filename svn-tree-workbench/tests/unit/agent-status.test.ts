import { describe, expect, it } from "vitest";
import { MAX_AGENT_STATUS_DIRECTORIES, summarizeStatusForAgent } from "../../server/src/agent-status.js";
import type { StatusItem, StatusSnapshot } from "../../server/src/types.js";

const scopePath = "C:\\wc";

function item(path: string, itemStatus: string, extra: Partial<StatusItem> = {}): StatusItem {
  return {
    path,
    absolutePath: `${scopePath}\\${path.replace(/\//g, "\\")}`,
    name: path.split("/").at(-1)!,
    itemStatus,
    propertyStatus: "none",
    contentModified: itemStatus === "modified",
    isVersioned: itemStatus !== "unversioned",
    isDirectory: false,
    treeConflicted: false,
    ...extra,
  };
}

function snapshot(items: StatusItem[]): StatusSnapshot {
  return {
    info: { scopePath, workingCopyRoot: scopePath, repositoryRoot: "svn://r", repositoryUrl: "svn://r/trunk", repositoryUuid: "u", revision: 7 },
    generatedAt: "2026-12-03T00:00:00.000Z",
    hash: "h",
    items,
  };
}

// A 34k-item working copy shaped like a game project: one huge unversioned asset
// tree and a few real source edits.
function largeSnapshot(): StatusSnapshot {
  const items: StatusItem[] = [item("Assets", "unversioned", { isDirectory: true })];
  for (let index = 0; index < 34_000; index += 1) items.push(item(`Assets/Textures/t${String(index).padStart(5, "0")}.png`, "unversioned"));
  items.push(item("Source/Game/Player.cs", "modified"), item("Source/Game/Enemy.cs", "added"), item("Source/Readme.md", "modified"));
  items.push(item("project.json", "modified", { contentModified: false, propertyStatus: "modified" }));
  items.sort((left, right) => left.path.toLowerCase().localeCompare(right.path.toLowerCase()));
  return snapshot(items);
}

describe("agent status summary", () => {
  it("summarizes a large working copy without returning every item or a tree", () => {
    const result = summarizeStatusForAgent(largeSnapshot());

    expect(result.totalCount).toBe(34_005);
    expect(result.matchedCount).toBe(34_005);
    expect(result.counts).toEqual({ unversioned: 34_001, modified: 3, added: 1 });
    expect(result.directories).toEqual([{ path: "Assets", count: 34_001 }, { path: "Source", count: 3 }]);
    expect(result.directItemCount).toBe(1);
    expect(result.items).toHaveLength(100);
    expect(result.nextOffset).toBe(100);
    expect(result).not.toHaveProperty("tree");
    expect(JSON.stringify(result).length).toBeLessThan(20_000);
  });

  it("finds what changed under one folder, case-insensitively and with either slash", () => {
    const result = summarizeStatusForAgent(largeSnapshot(), { under: "source\\" });

    expect(result.filter).toEqual({ under: "source" });
    expect(result.matchedCount).toBe(3);
    expect(result.directories).toEqual([{ path: "Source/Game", count: 2 }]);
    expect(result.directItemCount).toBe(1);
    expect(result.items).toEqual([
      { path: "Source/Game/Enemy.cs", status: "added" },
      { path: "Source/Game/Player.cs", status: "modified" },
      { path: "Source/Readme.md", status: "modified" },
    ]);
    expect(result.nextOffset).toBeUndefined();
  });

  it("accepts an absolute folder inside the scope and rejects one outside it", () => {
    expect(summarizeStatusForAgent(largeSnapshot(), { under: `${scopePath}\\Source\\Game` }).matchedCount).toBe(2);
    expect(summarizeStatusForAgent(largeSnapshot(), { under: scopePath }).matchedCount).toBe(34_005);
    expect(() => summarizeStatusForAgent(largeSnapshot(), { under: "C:\\elsewhere" })).toThrow(/inside the scope/u);
    expect(() => summarizeStatusForAgent(largeSnapshot(), { under: "../x" })).toThrow(/inside the scope/u);
  });

  it("does not match a sibling that only shares a name prefix", () => {
    const result = summarizeStatusForAgent(snapshot([item("Src/a.cs", "modified"), item("Src2/b.cs", "modified")]), { under: "Src" });
    expect(result.items.map((entry) => entry.path)).toEqual(["Src/a.cs"]);
  });

  it("filters by status and pages through the matches", () => {
    const first = summarizeStatusForAgent(largeSnapshot(), { statuses: ["modified", "added"], limit: 2 });
    expect(first.counts).toEqual({ modified: 3, added: 1 });
    expect(first.items.map((entry) => entry.path)).toEqual(["project.json", "Source/Game/Enemy.cs"]);
    expect(first.items[0]).toEqual({ path: "project.json", status: "modified", propertyStatus: "modified", propertiesOnly: true });
    expect(first.nextOffset).toBe(2);

    const second = summarizeStatusForAgent(largeSnapshot(), { statuses: ["modified", "added"], limit: 2, offset: first.nextOffset });
    expect(second.items.map((entry) => entry.path)).toEqual(["Source/Game/Player.cs", "Source/Readme.md"]);
    expect(second.nextOffset).toBeUndefined();
  });

  it("returns only the summary when limit is 0 and caps the folder list", () => {
    const items = Array.from({ length: MAX_AGENT_STATUS_DIRECTORIES + 5 }, (_, index) => item(`d${index}/f.txt`, "modified"));
    const result = summarizeStatusForAgent(snapshot(items), { limit: 0 });
    expect(result.items).toEqual([]);
    expect(result.nextOffset).toBe(0);
    expect(result.directories).toHaveLength(MAX_AGENT_STATUS_DIRECTORIES);
    expect(result.directoryCount).toBe(MAX_AGENT_STATUS_DIRECTORIES + 5);
  });
});
