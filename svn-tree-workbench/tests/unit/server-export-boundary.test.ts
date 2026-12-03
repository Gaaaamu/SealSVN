import { describe, expect, it } from "vitest";
import * as conflicts from "../../server/src/conflicts.js";
import * as windowsEncoding from "../../server/src/windows-encoding.js";
import * as svnRunner from "../../server/src/svn-runner.js";
import * as workingCopyRegistry from "../../server/src/working-copy-registry.js";

describe("server module export boundaries", () => {
  it("keeps internal helpers private while preserving real cross-module APIs", () => {
    expect(conflicts).not.toHaveProperty("detectConflictEol");
    expect(conflicts).not.toHaveProperty("createConflictStateToken");
    expect(conflicts).not.toHaveProperty("loadConflictDocument");
    expect(windowsEncoding).not.toHaveProperty("decodeText");

    expect(svnRunner).toHaveProperty("findSvnExecutable");
    expect(workingCopyRegistry).toHaveProperty("defaultWorkingCopyRegistryDirectory");
  });
});
