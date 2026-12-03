export type LogListRequestKind = "initial" | "page";

export interface LogListRequestTicket {
  kind: LogListRequestKind;
  generation: number;
  controller: AbortController;
}

export interface LogListRequestGate {
  generation: number;
  active: LogListRequestTicket | undefined;
}

export function createLogListRequestGate(): LogListRequestGate {
  return { generation: 0, active: undefined };
}

export function logListRequestIsCurrent(
  gate: LogListRequestGate,
  ticket: LogListRequestTicket,
): boolean {
  return gate.generation === ticket.generation && !ticket.controller.signal.aborted;
}

export function beginLogListRequest(
  gate: LogListRequestGate,
  kind: LogListRequestKind,
): LogListRequestTicket | undefined {
  if (
    kind === "page"
    && gate.active?.kind === "initial"
    && logListRequestIsCurrent(gate, gate.active)
  ) {
    return undefined;
  }
  gate.active?.controller.abort();
  const ticket: LogListRequestTicket = {
    kind,
    generation: gate.generation + 1,
    controller: new AbortController(),
  };
  gate.generation = ticket.generation;
  gate.active = ticket;
  return ticket;
}

export function finishLogListRequest(
  gate: LogListRequestGate,
  ticket: LogListRequestTicket,
): void {
  if (gate.active === ticket) gate.active = undefined;
}

export function invalidateLogListRequests(gate: LogListRequestGate): void {
  gate.generation += 1;
  gate.active?.controller.abort();
  gate.active = undefined;
}
