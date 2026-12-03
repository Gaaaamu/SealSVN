export interface AsyncPublicationTicket<TContext = unknown> {
  context: TContext;
  generation: number;
}

export interface AsyncPublicationGate<TContext = unknown> {
  context: TContext;
  generation: number;
  active: AsyncPublicationTicket<TContext> | undefined;
  disposed: boolean;
}

export function createAsyncPublicationGate<TContext>(
  context: TContext,
): AsyncPublicationGate<TContext> {
  return {
    context,
    generation: 0,
    active: undefined,
    disposed: false,
  };
}

/**
 * Called during render so a new external context invalidates old async work
 * before effects have a chance to run.
 */
export function syncAsyncPublicationContext<TContext>(
  gate: AsyncPublicationGate<TContext>,
  context: TContext,
): void {
  if (Object.is(gate.context, context)) return;
  gate.context = context;
  gate.generation += 1;
  gate.active = undefined;
}

export function beginAsyncPublication<TContext>(
  gate: AsyncPublicationGate<TContext>,
): AsyncPublicationTicket<TContext> | undefined {
  if (gate.disposed) return undefined;
  const ticket = {
    context: gate.context,
    generation: gate.generation + 1,
  };
  gate.generation = ticket.generation;
  gate.active = ticket;
  return ticket;
}

export function asyncPublicationIsCurrent<TContext>(
  gate: AsyncPublicationGate<TContext>,
  ticket: AsyncPublicationTicket<TContext>,
): boolean {
  return !gate.disposed
    && gate.generation === ticket.generation
    && Object.is(gate.context, ticket.context);
}

/**
 * Only the active request may release request-owned busy state.
 */
export function finishAsyncPublication<TContext>(
  gate: AsyncPublicationGate<TContext>,
  ticket: AsyncPublicationTicket<TContext>,
): boolean {
  if (gate.active !== ticket) return false;
  gate.active = undefined;
  return asyncPublicationIsCurrent(gate, ticket);
}

export function disposeAsyncPublicationGate<TContext>(
  gate: AsyncPublicationGate<TContext>,
): void {
  gate.generation += 1;
  gate.active = undefined;
  gate.disposed = true;
}
