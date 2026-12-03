import type { WriteApprovalRequest } from "./types.js";

export interface WriteApprovalGate {
  approve(request: WriteApprovalRequest): Promise<void>;
}

/**
 * The service-created preview and the UI's explicit final action are the only
 * user confirmation. Keep this as a gate implementation so every execute
 * route retains one uniform preview -> confirmation -> job pipeline.
 */
export class ReviewedWriteApprovalGate implements WriteApprovalGate {
  async approve(_request: WriteApprovalRequest): Promise<void> {
    // The final action is handled by the UI before this execute route is sent.
  }
}

export class WriteApprovalDeniedError extends Error {
  constructor(message = "Local write approval was declined.") {
    super(message);
    this.name = "WriteApprovalDeniedError";
  }
}

export class WriteApprovalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteApprovalUnavailableError";
  }
}
