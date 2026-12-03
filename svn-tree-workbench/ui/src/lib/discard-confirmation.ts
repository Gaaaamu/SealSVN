import { useEffect, useMemo, useState } from "preact/hooks";

type DiscardConfirmationListener = () => void;

export interface DiscardConfirmationRequest {
  title: string;
  description: string;
  confirmLabel: string;
}

type PendingDiscardConfirmation = {
  request: DiscardConfirmationRequest;
  resolve: (confirmed: boolean) => void;
};

/**
 * Coordinates one discard prompt across every dirty-state navigation guard.
 * The caller remains responsible for owning and clearing its dirty state.
 */
export class DiscardConfirmationController {
  private pending: PendingDiscardConfirmation | undefined;
  private readonly listeners = new Set<DiscardConfirmationListener>();
  private disposed = false;

  request = (request: DiscardConfirmationRequest): Promise<boolean> => {
    if (this.disposed || this.pending) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending = { request, resolve };
      this.notify();
    });
  };

  confirm = (): boolean => this.settle(true);

  cancel = (): boolean => this.settle(false);

  settle = (confirmed: boolean): boolean => {
    const pending = this.pending;
    if (!pending) return false;
    this.pending = undefined;
    this.notify();
    pending.resolve(confirmed);
    return true;
  };

  isPending = (): boolean => this.pending !== undefined;

  current = (): DiscardConfirmationRequest | undefined => this.pending?.request;

  subscribe = (listener: DiscardConfirmationListener): (() => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) this.notify();
    this.listeners.clear();
    pending?.resolve(false);
  };

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface DiscardConfirmation {
  current?: DiscardConfirmationRequest;
  request: (request: DiscardConfirmationRequest) => Promise<boolean>;
  confirm: () => boolean;
  cancel: () => boolean;
}

/**
 * Own this hook once at the common parent of every guarded navigation intent.
 */
export function useDiscardConfirmation(): DiscardConfirmation {
  const controller = useMemo(() => new DiscardConfirmationController(), []);
  const [pending, setPending] = useState(controller.isPending());

  useEffect(() => {
    const unsubscribe = controller.subscribe(() => setPending(controller.isPending()));
    return () => {
      unsubscribe();
      controller.dispose();
    };
  }, [controller]);

  const current = pending ? controller.current() : undefined;
  const actions = {
    request: controller.request,
    confirm: controller.confirm,
    cancel: controller.cancel,
  };
  return current ? { current, ...actions } : actions;
}
