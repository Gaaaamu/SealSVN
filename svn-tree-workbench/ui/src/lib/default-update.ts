import type { OperationRequest } from "../types.js";

/**
 * One place decides what the fixed-parameter Update means, so the toolbar click
 * and the advanced form cannot drift apart.
 *
 * The execution preference is deliberately separate from the Incoming Changes
 * "check externals" switch: checking what an external contains is a read, while
 * including externals in an update is a write. Sharing one flag would let a
 * user widen a write by toggling a read, so the write keeps its own value.
 */
export function defaultUpdateExecutionIncludesExternals(
  shellPreference: boolean | undefined,
): boolean {
  return shellPreference ?? true;
}

export interface DefaultUpdateContext {
  hasWorkingCopy: boolean;
  readOnly: boolean;
  foregroundDialogOpen: boolean;
  executionIncludesExternals: boolean;
}

export type DefaultUpdateDecision =
  | { kind: "run"; request: OperationRequest }
  | { kind: "blocked"; reason: "no-working-copy" | "read-only" | "dialog-open" };

/**
 * The default Update: current scope, HEAD, working-copy depth, and the stored
 * externals execution preference. It stays a single click with no extra
 * confirmation, and it never collects paths, so it cannot silently widen the
 * scope to a selection the user made elsewhere.
 */
export function decideDefaultUpdate(context: DefaultUpdateContext): DefaultUpdateDecision {
  if (!context.hasWorkingCopy) return { kind: "blocked", reason: "no-working-copy" };
  if (context.readOnly) return { kind: "blocked", reason: "read-only" };
  if (context.foregroundDialogOpen) return { kind: "blocked", reason: "dialog-open" };
  return {
    kind: "run",
    request: {
      kind: "update",
      revision: "HEAD",
      depth: "working",
      includeExternals: defaultUpdateExecutionIncludesExternals(context.executionIncludesExternals),
    },
  };
}
