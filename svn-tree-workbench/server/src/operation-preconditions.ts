import { createHash } from "node:crypto";
import type {
  ParsedPatch,
  PatchPath,
  SvnPropertyTarget,
} from "./inspection-tools.js";
import type {
  ConflictResolutionChoice,
  OperationRequest,
  WorkingCopyInfo,
} from "./types.js";

type CheckoutRequest = Extract<OperationRequest, { kind: "checkout" }>;
type WorkingCopyIdentity = Pick<
  WorkingCopyInfo,
  "repositoryUuid" | "workingCopyRoot" | "scopePath" | "repositoryRoot" | "repositoryUrl"
>;

export interface UpdatePreconditionTarget {
  workingCopyRoot: string;
  repositoryUrl: string;
  repositoryUuid: string;
  revision: number;
  absolutePaths: readonly string[];
  includeExternals: boolean;
}

export interface ResolvePreconditionTarget {
  path: string;
  absolutePath: string;
  ownerScopePath: string;
  ownerWorkingCopyRoot: string;
  ownerRepositoryRoot: string;
  ownerRepositoryUrl: string;
  ownerRepositoryUuid: string;
  stateToken: string;
}

export type MoveDestinationPreconditionState = {
  destinationPath: string;
  parentPath: string;
  parentRepositoryUrl: string;
  parentRevision: number;
  parentWorkingCopyRoot: string;
} & (
  | { sourceRealPath: string; caseOnlySourcePath: string }
  | { sourceRealPath?: never; caseOnlySourcePath?: never }
);

export interface CheckoutPreconditionInput {
  repositoryUrl: string;
  revision: string;
  depth: string;
  includeExternals: boolean;
}

function jsonHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function checkoutPreconditionInput(request: CheckoutRequest): CheckoutPreconditionInput {
  if (
    request.revision === undefined ||
    request.depth === undefined ||
    request.includeExternals === undefined
  ) {
    throw new Error("Checkout precondition input is not normalized.");
  }
  return {
    repositoryUrl: request.repositoryUrl,
    revision: request.revision,
    depth: request.depth,
    includeExternals: request.includeExternals,
  };
}

export function checkoutPreconditionHash(
  destinationHash: string,
  request: CheckoutPreconditionInput,
): string {
  return jsonHash({
    destination: destinationHash,
    repositoryUrl: request.repositoryUrl,
    revision: request.revision,
    depth: request.depth,
    includeExternals: request.includeExternals,
  });
}

/**
 * What an update approval binds: working-copy identity, the exact targets and
 * their pinned revisions, and the external set (which decides where session
 * credentials may go). Local file state is intentionally not part of it:
 * `svn update` merges local edits itself, so an edit or a rewritten
 * unversioned file between preview and execute changes nothing the user
 * approved, and binding it only cancelled updates while an editor was open.
 */
export function updatePreconditionHash(input: {
  info: WorkingCopyIdentity;
  paths: readonly string[];
  targets: readonly UpdatePreconditionTarget[];
  externalRoots: readonly string[];
  depth: string;
  includeExternals: boolean;
}): string {
  return jsonHash({
    uuid: input.info.repositoryUuid,
    root: input.info.workingCopyRoot,
    scope: input.info.scopePath,
    paths: input.paths,
    targets: input.targets.map((target) => ({
      workingCopyRoot: target.workingCopyRoot,
      repositoryUrl: target.repositoryUrl,
      repositoryUuid: target.repositoryUuid,
      revision: target.revision,
      absolutePaths: target.absolutePaths,
      includeExternals: target.includeExternals,
    })),
    externalRoots: input.externalRoots,
    depth: input.depth,
    includeExternals: input.includeExternals,
  });
}

export function cleanupPreconditionHash(info: WorkingCopyIdentity): string {
  return jsonHash({
    uuid: info.repositoryUuid,
    root: info.workingCopyRoot,
    scope: info.scopePath,
  });
}

export function resolvePreconditionHash(input: {
  accept: ConflictResolutionChoice;
  primaryInfo: WorkingCopyIdentity;
  targets: readonly ResolvePreconditionTarget[];
}): string {
  return jsonHash({
    accept: input.accept,
    primaryScopePath: input.primaryInfo.scopePath,
    primaryWorkingCopyRoot: input.primaryInfo.workingCopyRoot,
    primaryRepositoryRoot: input.primaryInfo.repositoryRoot,
    primaryRepositoryUrl: input.primaryInfo.repositoryUrl,
    primaryRepositoryUuid: input.primaryInfo.repositoryUuid,
    targets: input.targets.map((target) => ({
      path: target.path,
      absolutePath: target.absolutePath,
      ownerScopePath: target.ownerScopePath,
      ownerWorkingCopyRoot: target.ownerWorkingCopyRoot,
      ownerRepositoryRoot: target.ownerRepositoryRoot,
      ownerRepositoryUrl: target.ownerRepositoryUrl,
      ownerRepositoryUuid: target.ownerRepositoryUuid,
      stateToken: target.stateToken,
    })),
  });
}

export function movePreconditionHash(input: {
  info: WorkingCopyIdentity;
  sourceFingerprint: string;
  destinationState: MoveDestinationPreconditionState;
  intermediateState: MoveDestinationPreconditionState | undefined;
}): string {
  return jsonHash({
    uuid: input.info.repositoryUuid,
    root: input.info.workingCopyRoot,
    scope: input.info.scopePath,
    sourceFingerprint: input.sourceFingerprint,
    destinationState: moveDestinationStateValue(input.destinationState),
    intermediateState: input.intermediateState
      ? moveDestinationStateValue(input.intermediateState)
      : undefined,
  });
}

export function switchPreconditionHash(input: {
  info: WorkingCopyIdentity;
  localPath: string;
  localUrl: string;
  localKind: string;
  localFingerprint: string;
  targetUrl: string;
  targetRoot: string;
  targetKind: string;
  revision: number;
  depth: string;
  includeExternals: boolean;
}): string {
  return jsonHash({
    uuid: input.info.repositoryUuid,
    root: input.info.workingCopyRoot,
    scope: input.info.scopePath,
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
  });
}

export function relocatePreconditionHash(input: {
  info: WorkingCopyIdentity;
  targetRoot: string;
  targetUuid: string;
  localFingerprint: string;
}): string {
  return jsonHash({
    uuid: input.info.repositoryUuid,
    workingCopyRoot: input.info.workingCopyRoot,
    scope: input.info.scopePath,
    repositoryRoot: input.info.repositoryRoot,
    repositoryUrl: input.info.repositoryUrl,
    targetRoot: input.targetRoot,
    targetUuid: input.targetUuid,
    localFingerprint: input.localFingerprint,
  });
}

export function mergePreconditionHash(input: {
  planStateToken: string;
  targetState: string;
  dryRunHash: string;
  conflicted: boolean;
}): string {
  return jsonHash({
    plan: input.planStateToken,
    targetState: input.targetState,
    dryRun: input.dryRunHash,
    conflicted: input.conflicted,
  });
}

export function propertyDeletePreconditionHash(input: {
  localState: string;
  propertyName: string;
  currentProperties: readonly (readonly SvnPropertyTarget[])[];
}): string {
  return jsonHash({
    localState: input.localState,
    propertyName: input.propertyName,
    currentProperties: propertyTargetsValue(input.currentProperties),
  });
}

export function propertySetPreconditionHash(input: {
  localState: string;
  propertyName: string;
  currentProperties: readonly (readonly SvnPropertyTarget[])[];
  valueSha256: string;
  valueEncoding: "utf8" | "base64";
}): string {
  return jsonHash({
    localState: input.localState,
    propertyName: input.propertyName,
    currentProperties: propertyTargetsValue(input.currentProperties),
    valueSha256: input.valueSha256,
    valueEncoding: input.valueEncoding,
  });
}

export function patchPreconditionHash(input: {
  patchSha256: string;
  paths: ParsedPatch["paths"];
  localState: string;
  dryRunHash: string;
}): string {
  return jsonHash({
    patch: input.patchSha256,
    paths: input.paths.map(patchPathValue),
    localState: input.localState,
    dryRun: input.dryRunHash,
  });
}

function moveDestinationStateValue(state: MoveDestinationPreconditionState): object {
  return "sourceRealPath" in state
    ? {
        destinationPath: state.destinationPath,
        sourceRealPath: state.sourceRealPath,
        parentPath: state.parentPath,
        parentRepositoryUrl: state.parentRepositoryUrl,
        parentRevision: state.parentRevision,
        parentWorkingCopyRoot: state.parentWorkingCopyRoot,
        caseOnlySourcePath: state.caseOnlySourcePath,
      }
    : {
        destinationPath: state.destinationPath,
        parentPath: state.parentPath,
        parentRepositoryUrl: state.parentRepositoryUrl,
        parentRevision: state.parentRevision,
        parentWorkingCopyRoot: state.parentWorkingCopyRoot,
      };
}

function propertyTargetsValue(targetGroups: readonly (readonly SvnPropertyTarget[])[]): object[][] {
  return targetGroups.map((targets) => targets.map((target) => ({
    target: target.target,
    properties: target.properties.map((property) => ({
      name: property.name,
      encoding: property.encoding,
      value: property.value,
      byteLength: property.byteLength,
      empty: property.empty,
    })),
  })));
}

function patchPathValue(target: PatchPath): object {
  return {
    source: target.source,
    path: target.path,
    ...(target.absolutePath === undefined ? {} : { absolutePath: target.absolutePath }),
  };
}

export function ignorePreconditionHash(
  selectionStateHash: string,
  groups: readonly { parentPath: string; currentValue: string }[],
): string {
  return createHash("sha256")
    .update(`${selectionStateHash}\0${JSON.stringify(groups.map(({ parentPath, currentValue }) => ({
      parentPath,
      currentValue,
    })))}`)
    .digest("hex");
}
