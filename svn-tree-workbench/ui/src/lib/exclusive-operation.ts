export interface ExclusiveOperationLease {
  readonly key: string;
}

export async function withExclusiveOperationLease<T>(
  lease: ExclusiveOperationLease,
  release: (lease: ExclusiveOperationLease) => unknown,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } finally {
    release(lease);
  }
}

export class ExclusiveOperationGate {
  private lease: ExclusiveOperationLease | undefined;

  acquire(key: string): ExclusiveOperationLease | undefined {
    if (this.lease) return undefined;
    const lease = Object.freeze({ key });
    this.lease = lease;
    return lease;
  }

  release(lease: ExclusiveOperationLease): boolean {
    if (this.lease !== lease) return false;
    this.lease = undefined;
    return true;
  }

  owns(lease: ExclusiveOperationLease): boolean {
    return this.lease === lease;
  }

  isBusy(): boolean {
    return Boolean(this.lease);
  }
}
