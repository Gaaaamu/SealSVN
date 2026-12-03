import { describe, expect, it } from "vitest";
import {
  isWorkingCopyActivityActive,
  shouldPollWorkingCopyActivity,
} from "../../ui/src/lib/working-copy-activity.js";
import type { OperationJobState, WorkingCopyEntry } from "../../ui/src/types.js";

function entry(id: string, state?: OperationJobState): WorkingCopyEntry {
  return {
    id,
    label: id,
    scopePath: `C:\\${id}`,
    workingCopyRoot: `C:\\${id}`,
    repositoryRoot: "svn://example.test/repo",
    repositoryUrl: `svn://example.test/repo/${id}`,
    repositoryUuid: "repo",
    pinned: false,
    createdAt: "2026-07-24T00:00:00.000Z",
    lastOpenedAt: "2026-07-24T00:00:00.000Z",
    sessionOpen: true,
    ...(state
      ? {
          activity: {
            jobId: `${id}-job`,
            kind: "update",
            state,
            createdAt: "2026-07-24T00:00:01.000Z",
          },
        }
      : {}),
  };
}

describe("working-copy activity presentation", () => {
  it("polls while the manager is open or a known job is active", () => {
    expect(shouldPollWorkingCopyActivity(true, [])).toBe(true);
    expect(shouldPollWorkingCopyActivity(false, [entry("copy-a", "running")])).toBe(true);
    expect(shouldPollWorkingCopyActivity(false, [entry("copy-a", "succeeded")])).toBe(false);
    expect(isWorkingCopyActivityActive(entry("copy-a", "cancelling"))).toBe(true);
    expect(isWorkingCopyActivityActive(entry("copy-a", "failed"))).toBe(false);
  });

});
