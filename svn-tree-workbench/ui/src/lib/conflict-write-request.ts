import type { ConflictResolutionMode } from "../types.js";

export interface ConflictWriteRequest {
  path: string;
  token: string;
  result: string;
  mode: ConflictResolutionMode;
  acknowledgeAdditionalAspects: boolean;
  acknowledgeMarkers: boolean;
}

export interface ConflictWriteIntent {
  request: Readonly<ConflictWriteRequest>;
  draftVersion: number;
}

export interface CurrentConflictWriteContext {
  selectedPath: string;
  documentPath?: string;
  documentToken?: string;
  draftVersion: number;
  canWrite: boolean;
}

export function createConflictWriteIntent(
  request: ConflictWriteRequest,
  draftVersion: number,
): Readonly<ConflictWriteIntent> {
  return Object.freeze({
    request: Object.freeze({ ...request }),
    draftVersion,
  });
}

export function conflictWriteIntentIsCurrent(
  intent: Readonly<ConflictWriteIntent>,
  current: CurrentConflictWriteContext,
): boolean {
  return current.canWrite
    && current.selectedPath === intent.request.path
    && current.documentPath === intent.request.path
    && current.documentToken === intent.request.token
    && current.draftVersion === intent.draftVersion;
}

export type ConflictWriteRequestKind = "preview" | "execute";

export interface ConflictWriteRequestTicket {
  kind: ConflictWriteRequestKind;
  generation: number;
}

export interface ConflictWriteRequestGate {
  generation: number;
  active: ConflictWriteRequestTicket | undefined;
  disposed: boolean;
}

export function createConflictWriteRequestGate(): ConflictWriteRequestGate {
  return { generation: 0, active: undefined, disposed: false };
}

export function beginConflictWriteRequest(
  gate: ConflictWriteRequestGate,
  kind: ConflictWriteRequestKind,
): ConflictWriteRequestTicket | undefined {
  if (gate.disposed) return undefined;
  const ticket = { kind, generation: gate.generation + 1 };
  gate.generation = ticket.generation;
  gate.active = ticket;
  return ticket;
}

export function conflictWriteRequestIsCurrent(
  gate: ConflictWriteRequestGate,
  ticket: ConflictWriteRequestTicket,
): boolean {
  return !gate.disposed && gate.generation === ticket.generation;
}

/**
 * Releases request-owned busy state without invalidating a completed ticket.
 * Authentication retries may reuse that ticket until another intent
 * supersedes it or the component invalidates its current context.
 */
export function finishConflictWriteRequest(
  gate: ConflictWriteRequestGate,
  ticket: ConflictWriteRequestTicket,
): boolean {
  if (gate.active !== ticket) return false;
  gate.active = undefined;
  return conflictWriteRequestIsCurrent(gate, ticket);
}

export function invalidateConflictWriteRequests(gate: ConflictWriteRequestGate): void {
  gate.generation += 1;
  gate.active = undefined;
}

export function disposeConflictWriteRequestGate(gate: ConflictWriteRequestGate): void {
  invalidateConflictWriteRequests(gate);
  gate.disposed = true;
}
