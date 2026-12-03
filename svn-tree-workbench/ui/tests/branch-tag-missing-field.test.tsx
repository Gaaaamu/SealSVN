import { describe, expect, it } from "vitest";
import { branchTagMissingKey } from "../src/components/RepositoryToolsView";

const complete = { sourceUrl: "file:///repo/trunk", revision: "", target: "branches/feature", message: "Branch for feature" };

describe("Branch / Tag review hint", () => {
  it("names the first missing field in form order", () => {
    expect(branchTagMissingKey({ sourceUrl: "", revision: "x", target: "", message: "" })).toBe("repositoryTools.branchNeedsSource");
    expect(branchTagMissingKey({ ...complete, revision: "-1" })).toBe("repositoryTools.branchNeedsRevision");
    expect(branchTagMissingKey({ ...complete, target: "" })).toBe("repositoryTools.branchNeedsTarget");
    expect(branchTagMissingKey({ ...complete, target: "branches/../trunk" })).toBe("repositoryTools.branchNeedsTarget");
    expect(branchTagMissingKey({ ...complete, message: "  " })).toBe("repositoryTools.branchNeedsMessage");
  });

  it("has nothing to say once the request is complete, with or without a revision", () => {
    expect(branchTagMissingKey(complete)).toBeUndefined();
    expect(branchTagMissingKey({ ...complete, revision: "42" })).toBeUndefined();
  });
});
