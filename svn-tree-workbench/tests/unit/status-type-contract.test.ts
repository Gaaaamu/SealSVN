import { describe, expect, it } from "vitest";
import type {
  AddPreview as ServerAddPreview,
  CommitPreview as ServerCommitPreview,
  RefreshOverview as ServerRefreshOverview,
  StatusSnapshot as ServerStatusSnapshot,
  TreeNode as ServerTreeNode,
} from "../../server/src/types.js";
import type {
  AddPreview as UiAddPreview,
  CommitPreview as UiCommitPreview,
  StatusSnapshotPayload as UiStatusSnapshotPayload,
  TreeNode as UiTreeNode,
} from "../../ui/src/types.js";

type IsExactly<Left, Right> =
  (<Candidate>() => Candidate extends Left ? 1 : 2) extends
  (<Candidate>() => Candidate extends Right ? 1 : 2)
    ? (<Candidate>() => Candidate extends Right ? 1 : 2) extends
      (<Candidate>() => Candidate extends Left ? 1 : 2)
      ? true
      : false
    : false;

const statusShapesMatch: IsExactly<ServerStatusSnapshot, UiStatusSnapshotPayload> = true;
const refreshLocalShapesMatch: IsExactly<ServerRefreshOverview["local"]["snapshot"], UiStatusSnapshotPayload> = true;
const treeShapesMatch: IsExactly<ServerTreeNode, UiTreeNode> = true;
const commitPreviewShapesMatch: IsExactly<ServerCommitPreview, UiCommitPreview> = true;
const addPreviewShapesMatch: IsExactly<ServerAddPreview, UiAddPreview> = true;

describe("status response type contract", () => {
  it("keeps the server status payload and the UI snapshot without its tree structurally identical", () => {
    expect(statusShapesMatch).toBe(true);
    expect(refreshLocalShapesMatch).toBe(true);
    expect(treeShapesMatch).toBe(true);
  });
});

describe("preview response type contracts", () => {
  // OperationPreview is intentionally not locked here: the server OperationKind
  // union includes "conflict-edit" while the UI union does not, so the two
  // OperationPreview types are not structurally identical by design.
  it("keeps CommitPreview and AddPreview structurally identical across server and UI", () => {
    expect(commitPreviewShapesMatch).toBe(true);
    expect(addPreviewShapesMatch).toBe(true);
  });
});
