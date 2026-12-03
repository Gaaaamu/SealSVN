import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseConflictArtifactPathsXml } from "../../server/src/xml.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const scope = path.resolve("C:\\fixture\\wc");
const info: WorkingCopyInfo = {
  scopePath: scope,
  workingCopyRoot: scope,
  repositoryRoot: "file:///repo",
  repositoryUrl: "file:///repo/trunk",
  repositoryUuid: "uuid",
  revision: 2,
};

function entry(entryPath: string, kind: string, conflicts: string): string {
  return `<entry path="${entryPath}" kind="${kind}"><conflict operation="update" type="text">${conflicts}</conflict></entry>`;
}

describe("parseConflictArtifactPathsXml", () => {
  it("reads artifact names only from the XML, relative to the victim", () => {
    const xml = `<?xml version="1.0"?><info>
      ${entry(path.join(scope, "src", "a.txt"), "file", `<prev-base-file>${path.join(scope, "src", "a.txt.merge-left.r1")}</prev-base-file><prev-wc-file>a.txt.working</prev-wc-file><cur-base-file>a.txt.merge-right.r3</cur-base-file>`)}
      ${entry("dir", "dir", "<prop-file>dir_conflicts.prej</prop-file>")}
      ${entry("plain.txt", "file", "")}
    </info>`;
    const parsed = parseConflictArtifactPathsXml(xml, info);
    expect(parsed.get("src/a.txt")).toEqual(["src/a.txt.merge-left.r1", "src/a.txt.working", "src/a.txt.merge-right.r3"]);
    expect(parsed.get("dir")).toEqual(["dir/dir_conflicts.prej"]);
    expect(parsed.has("plain.txt")).toBe(false);
  });

  it("drops an artifact that would fall outside the status scope", () => {
    const xml = `<info>${entry("a.txt", "file", `<prev-wc-file>${path.resolve(scope, "..", "a.txt.mine")}</prev-wc-file>`)}</info>`;
    expect(parseConflictArtifactPathsXml(xml, info).size).toBe(0);
  });

  it("keeps a legitimate '..name' artifact that is inside the scope", () => {
    const xml = `<info>${entry("..config", "file", `<prev-wc-file>${path.join(scope, "..config.mine")}</prev-wc-file><cur-base-file>..config.r2</cur-base-file>`)}</info>`;
    expect(parseConflictArtifactPathsXml(xml, info).get("..config")).toEqual(["..config.mine", "..config.r2"]);
  });
});
