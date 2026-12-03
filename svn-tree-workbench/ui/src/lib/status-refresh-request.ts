export interface StatusRefreshRequest {
  generation: number;
  controller: AbortController;
}

export interface StatusRefreshRequestGate {
  generation: number;
  active: StatusRefreshRequest | undefined;
}

export function createStatusRefreshRequestGate(): StatusRefreshRequestGate {
  return { generation: 0, active: undefined };
}

export function beginStatusRefreshRequest(
  gate: StatusRefreshRequestGate,
): StatusRefreshRequest {
  gate.active?.controller.abort();
  const request = {
    generation: gate.generation + 1,
    controller: new AbortController(),
  };
  gate.generation = request.generation;
  gate.active = request;
  return request;
}

export function statusRefreshRequestIsCurrent(
  gate: StatusRefreshRequestGate,
  request: StatusRefreshRequest,
): boolean {
  return gate.active === request
    && gate.generation === request.generation
    && !request.controller.signal.aborted;
}

export function finishStatusRefreshRequest(
  gate: StatusRefreshRequestGate,
  request: StatusRefreshRequest,
): boolean {
  if (!statusRefreshRequestIsCurrent(gate, request)) return false;
  gate.active = undefined;
  return true;
}

export function invalidateStatusRefreshRequests(
  gate: StatusRefreshRequestGate,
): void {
  gate.generation += 1;
  gate.active?.controller.abort();
  gate.active = undefined;
}
