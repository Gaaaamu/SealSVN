import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  checkoutPreconditionHash,
  checkoutPreconditionInput,
  cleanupPreconditionHash,
  ignorePreconditionHash,
  mergePreconditionHash,
  movePreconditionHash,
  patchPreconditionHash,
  propertyDeletePreconditionHash,
  propertySetPreconditionHash,
  relocatePreconditionHash,
  resolvePreconditionHash,
  switchPreconditionHash,
  updatePreconditionHash,
} from "../../server/src/operation-preconditions.js";
import type { WorkingCopyInfo } from "../../server/src/types.js";

const info: WorkingCopyInfo = {
  scopePath: "C:\\wc\\scope",
  workingCopyRoot: "C:\\wc",
  repositoryRoot: "https://example.test/repo",
  repositoryUrl: "https://example.test/repo/trunk",
  repositoryUuid: "uuid-1",
  revision: 42,
};

function jsonHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

describe("operation precondition contracts", () => {
  it("pins the checkout precondition shape", () => {
    const request = {
      kind: "checkout" as const,
      repositoryUrl: "https://example.test/repo/trunk",
      destination: "C:\\checkout",
      revision: "42",
      depth: "infinity",
      includeExternals: true,
    };
    expect(checkoutPreconditionHash("destination-state", checkoutPreconditionInput(request))).toBe(jsonHash({
      destination: "destination-state",
      repositoryUrl: request.repositoryUrl,
      revision: request.revision,
      depth: request.depth,
      includeExternals: request.includeExternals,
    }));
  });

  it("rejects a checkout request that has not been normalized for preview", () => {
    expect(() => checkoutPreconditionInput({
      kind: "checkout",
      repositoryUrl: "https://example.test/repo/trunk",
      destination: "C:\\checkout",
    })).toThrow("Checkout precondition input is not normalized.");
  });

  it("pins the update precondition shape and target projection", () => {
    const targets = [{
      workingCopyRoot: "C:\\wc",
      repositoryUrl: "https://example.test/repo/trunk",
      repositoryUuid: "uuid-1",
      revision: 43,
      absolutePaths: ["C:\\wc\\scope"],
      includeExternals: true,
      presentationOnly: "not hashed",
    }];
    expect(updatePreconditionHash({
      info,
      paths: ["."],
      targets,
      externalRoots: ["C:\\wc\\external"],
      depth: "working",
      includeExternals: true,
    })).toBe(jsonHash({
      uuid: info.repositoryUuid,
      root: info.workingCopyRoot,
      scope: info.scopePath,
      paths: ["."],
      targets: [{
        workingCopyRoot: "C:\\wc",
        repositoryUrl: "https://example.test/repo/trunk",
        repositoryUuid: "uuid-1",
        revision: 43,
        absolutePaths: ["C:\\wc\\scope"],
        includeExternals: true,
      }],
      externalRoots: ["C:\\wc\\external"],
      depth: "working",
      includeExternals: true,
    }));
  });

  it("pins the cleanup precondition shape", () => {
    expect(cleanupPreconditionHash(info)).toBe(jsonHash({
      uuid: info.repositoryUuid,
      root: info.workingCopyRoot,
      scope: info.scopePath,
    }));
  });

  it("pins the conflict resolve precondition shape", () => {
    const targets = [{
      path: "conflicted.txt",
      absolutePath: "C:\\wc\\scope\\conflicted.txt",
      ownerScopePath: info.scopePath,
      ownerWorkingCopyRoot: info.workingCopyRoot,
      ownerRepositoryRoot: info.repositoryRoot,
      ownerRepositoryUrl: info.repositoryUrl,
      ownerRepositoryUuid: info.repositoryUuid,
      stateToken: "conflict-state",
      presentationOnly: "not hashed",
    }];
    expect(resolvePreconditionHash({ accept: "working", primaryInfo: info, targets })).toBe(jsonHash({
      accept: "working",
      primaryScopePath: info.scopePath,
      primaryWorkingCopyRoot: info.workingCopyRoot,
      primaryRepositoryRoot: info.repositoryRoot,
      primaryRepositoryUrl: info.repositoryUrl,
      primaryRepositoryUuid: info.repositoryUuid,
      targets: [{
        path: "conflicted.txt",
        absolutePath: "C:\\wc\\scope\\conflicted.txt",
        ownerScopePath: info.scopePath,
        ownerWorkingCopyRoot: info.workingCopyRoot,
        ownerRepositoryRoot: info.repositoryRoot,
        ownerRepositoryUrl: info.repositoryUrl,
        ownerRepositoryUuid: info.repositoryUuid,
        stateToken: "conflict-state",
      }],
    }));
  });

  it("pins the move and rename precondition shape", () => {
    const destinationState = {
      destinationPath: "C:\\wc\\scope\\moved.txt",
      parentPath: "C:\\wc\\scope",
      parentRepositoryUrl: info.repositoryUrl,
      parentRevision: 42,
      parentWorkingCopyRoot: info.workingCopyRoot,
      presentationOnly: "not hashed",
    };
    const canonicalDestinationState = {
      destinationPath: "C:\\wc\\scope\\moved.txt",
      parentPath: "C:\\wc\\scope",
      parentRepositoryUrl: info.repositoryUrl,
      parentRevision: 42,
      parentWorkingCopyRoot: info.workingCopyRoot,
    };
    expect(movePreconditionHash({
      info,
      sourceFingerprint: "source-state",
      destinationState,
      intermediateState: undefined,
    })).toBe(jsonHash({
      uuid: info.repositoryUuid,
      root: info.workingCopyRoot,
      scope: info.scopePath,
      sourceFingerprint: "source-state",
      destinationState: canonicalDestinationState,
      intermediateState: undefined,
    }));

    const caseOnlyDestinationState = {
      destinationPath: "C:\\wc\\scope\\FILE.txt",
      sourceRealPath: "C:\\wc\\scope\\file.txt",
      parentPath: "C:\\wc\\scope",
      parentRepositoryUrl: info.repositoryUrl,
      parentRevision: 42,
      parentWorkingCopyRoot: info.workingCopyRoot,
      caseOnlySourcePath: "C:\\wc\\scope\\file.txt",
      presentationOnly: "not hashed",
    };
    expect(movePreconditionHash({
      info,
      sourceFingerprint: "case-source-state",
      destinationState: caseOnlyDestinationState,
      intermediateState: destinationState,
    })).toBe(jsonHash({
      uuid: info.repositoryUuid,
      root: info.workingCopyRoot,
      scope: info.scopePath,
      sourceFingerprint: "case-source-state",
      destinationState: {
        destinationPath: "C:\\wc\\scope\\FILE.txt",
        sourceRealPath: "C:\\wc\\scope\\file.txt",
        parentPath: "C:\\wc\\scope",
        parentRepositoryUrl: info.repositoryUrl,
        parentRevision: 42,
        parentWorkingCopyRoot: info.workingCopyRoot,
        caseOnlySourcePath: "C:\\wc\\scope\\file.txt",
      },
      intermediateState: canonicalDestinationState,
    }));
  });

  it("pins the switch precondition shape", () => {
    const input = {
      info,
      localPath: "C:\\wc\\scope",
      localUrl: "https://example.test/repo/trunk",
      localKind: "dir",
      localFingerprint: "local-state",
      targetUrl: "https://example.test/repo/branches/release",
      targetRoot: info.repositoryRoot,
      targetKind: "dir",
      revision: 50,
      depth: "working",
      includeExternals: false,
    };
    expect(switchPreconditionHash(input)).toBe(jsonHash({
      uuid: info.repositoryUuid,
      root: info.workingCopyRoot,
      scope: info.scopePath,
      localPath: input.localPath,
      localUrl: input.localUrl,
      localKind: input.localKind,
      localFingerprint: input.localFingerprint,
      targetUrl: input.targetUrl,
      targetRoot: input.targetRoot,
      targetKind: input.targetKind,
      revision: input.revision,
      depth: input.depth,
      includeExternals: input.includeExternals,
    }));
  });

  it("pins the relocate precondition shape", () => {
    expect(relocatePreconditionHash({
      info,
      targetRoot: "https://mirror.test/repo",
      targetUuid: "uuid-1",
      localFingerprint: "local-state",
    })).toBe(jsonHash({
      uuid: info.repositoryUuid,
      workingCopyRoot: info.workingCopyRoot,
      scope: info.scopePath,
      repositoryRoot: info.repositoryRoot,
      repositoryUrl: info.repositoryUrl,
      targetRoot: "https://mirror.test/repo",
      targetUuid: "uuid-1",
      localFingerprint: "local-state",
    }));
  });

  it("pins the merge precondition shape", () => {
    expect(mergePreconditionHash({
      planStateToken: "plan-state",
      targetState: "target-state",
      dryRunHash: "dry-run-state",
      conflicted: false,
    })).toBe(jsonHash({
      plan: "plan-state",
      targetState: "target-state",
      dryRun: "dry-run-state",
      conflicted: false,
    }));
  });

  it("pins both property precondition shapes", () => {
    const currentProperties = [[{
      target: "C:\\wc\\scope\\file.txt",
      properties: [{
        name: "svn:mime-type",
        encoding: "utf8" as const,
        value: "text/plain",
        byteLength: 10,
        empty: false,
        presentationOnly: "not hashed",
      }],
      presentationOnly: "not hashed",
    }]];
    const canonicalProperties = [[{
      target: "C:\\wc\\scope\\file.txt",
      properties: [{
        name: "svn:mime-type",
        encoding: "utf8",
        value: "text/plain",
        byteLength: 10,
        empty: false,
      }],
    }]];
    expect(propertyDeletePreconditionHash({
      localState: "local-state",
      propertyName: "svn:mime-type",
      currentProperties,
    })).toBe(jsonHash({
      localState: "local-state",
      propertyName: "svn:mime-type",
      currentProperties: canonicalProperties,
    }));
    expect(propertySetPreconditionHash({
      localState: "local-state",
      propertyName: "svn:mime-type",
      currentProperties,
      valueSha256: "value-state",
      valueEncoding: "utf8",
    })).toBe(jsonHash({
      localState: "local-state",
      propertyName: "svn:mime-type",
      currentProperties: canonicalProperties,
      valueSha256: "value-state",
      valueEncoding: "utf8",
    }));
  });

  it("pins the patch precondition shape", () => {
    const paths = [{
      source: "file.txt",
      path: "file.txt",
      absolutePath: "C:\\wc\\scope\\file.txt",
      presentationOnly: "not hashed",
    }];
    expect(patchPreconditionHash({
      patchSha256: "patch-state",
      paths,
      localState: "local-state",
      dryRunHash: "dry-run-state",
    })).toBe(jsonHash({
      patch: "patch-state",
      paths: [{ source: "file.txt", path: "file.txt", absolutePath: "C:\\wc\\scope\\file.txt" }],
      localState: "local-state",
      dryRun: "dry-run-state",
    }));
  });

  it("pins the ignore precondition framing and group projection", () => {
    const groups = [{
      parentPath: "C:\\wc\\scope",
      currentValue: "*.tmp\n",
      ignoredForHash: "future presentation-only field",
    }];
    const expectedPayload = `selection-state\0${JSON.stringify([{
      parentPath: "C:\\wc\\scope",
      currentValue: "*.tmp\n",
    }])}`;
    expect(ignorePreconditionHash("selection-state", groups)).toBe(
      createHash("sha256").update(expectedPayload).digest("hex"),
    );
  });
});
