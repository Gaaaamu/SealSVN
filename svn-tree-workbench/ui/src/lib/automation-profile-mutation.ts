export interface AutomationProfileMutationTicket {
  readonly contextId: string;
  readonly operation: string;
}

export class AutomationProfileMutationGate {
  private contextId: string | undefined;
  private activeTicket: AutomationProfileMutationTicket | undefined;

  synchronizeContext(contextId: string): boolean {
    if (this.contextId === contextId) return false;
    this.contextId = contextId;
    this.activeTicket = undefined;
    return true;
  }

  acquire(contextId: string, operation: string): AutomationProfileMutationTicket | undefined {
    this.synchronizeContext(contextId);
    if (this.activeTicket) return undefined;
    const ticket = Object.freeze({ contextId, operation });
    this.activeTicket = ticket;
    return ticket;
  }

  owns(ticket: AutomationProfileMutationTicket, contextId: string): boolean {
    return (
      this.contextId === contextId
      && ticket.contextId === contextId
      && this.activeTicket === ticket
    );
  }

  release(ticket: AutomationProfileMutationTicket, contextId: string): boolean {
    if (!this.owns(ticket, contextId)) return false;
    this.activeTicket = undefined;
    return true;
  }

  isBusy(contextId: string): boolean {
    return this.contextId === contextId && Boolean(this.activeTicket);
  }
}
