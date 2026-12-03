export interface RepositoryCheckRequest {
  controller: AbortController;
  requestId: number;
  snapshotGeneration: number;
}

export interface RepositoryCheckPublicationState {
  requestId: number;
  snapshotGeneration: number;
}

export function repositoryCheckRequestIsCurrent(
  current: RepositoryCheckPublicationState,
  request: RepositoryCheckRequest,
): boolean {
  return current.requestId === request.requestId
    && current.snapshotGeneration === request.snapshotGeneration
    && !request.controller.signal.aborted;
}
