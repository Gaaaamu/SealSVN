export type PreviewRequestChannel = "branch" | "merge" | "property" | "patch" | "changes";

export type PreviewRequestGenerations = Record<PreviewRequestChannel, number>;

export interface PreviewRequestTicket<TContext = string> {
  channel: PreviewRequestChannel;
  generation: number;
  contextSnapshot: TContext;
}

export interface PreviewRequestResult<TValue, TContext = string> {
  ticket: PreviewRequestTicket<TContext>;
  value: TValue;
}

export function createPreviewRequestGenerations(): PreviewRequestGenerations {
  return { branch: 0, merge: 0, property: 0, patch: 0, changes: 0 };
}

export function beginPreviewRequest<TContext>(
  generations: PreviewRequestGenerations,
  channel: PreviewRequestChannel,
  contextSnapshot: TContext,
): PreviewRequestTicket<TContext> {
  const generation = generations[channel] + 1;
  generations[channel] = generation;
  return { channel, generation, contextSnapshot };
}

export function invalidatePreviewRequest(
  generations: PreviewRequestGenerations,
  channel?: PreviewRequestChannel,
): void {
  if (channel) {
    generations[channel] += 1;
    return;
  }
  for (const item of Object.keys(generations) as PreviewRequestChannel[]) generations[item] += 1;
}

export function previewRequestIsCurrent<TContext>(
  generations: PreviewRequestGenerations,
  ticket: PreviewRequestTicket<TContext>,
  contextSnapshot: TContext,
): boolean {
  return generations[ticket.channel] === ticket.generation
    && Object.is(ticket.contextSnapshot, contextSnapshot);
}

export function currentPreviewValue<TValue, TContext>(
  generations: PreviewRequestGenerations,
  result: PreviewRequestResult<TValue, TContext> | undefined,
  contextSnapshot: TContext,
): TValue | undefined {
  return result && previewRequestIsCurrent(generations, result.ticket, contextSnapshot)
    ? result.value
    : undefined;
}
