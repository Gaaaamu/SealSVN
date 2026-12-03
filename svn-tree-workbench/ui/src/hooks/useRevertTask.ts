import { useCallback, useEffect, useRef, useState } from "preact/hooks";

export interface RevertTaskController {
  /** Present while a revert preview failed; cleared when the task re-checks. */
  failure: { message: string; detail?: string } | undefined;
  /** Keeps a stale-preview failure inside the task instead of raising a toast. */
  reportPreviewFailure: (failure: { message: string; detail?: string }) => void;
  clear: () => void;
  /** Application-menu entry; the caller owns the route and copy. */
  openFromMenu: () => void;
}

/**
 * owns the revert task's confirmation state and entry point. Revert
 * opens straight into RevertDialog with the frozen selection, so its preview
 * failure has to stay inside the task — a stale preview is re-checked in place
 * rather than collapsing the task into the generic operation form.
 */
export function useRevertTask(openFromMenu: () => void): RevertTaskController {
  const [failure, setFailure] = useState<{ message: string; detail?: string }>();
  const menuHandler = useRef(openFromMenu);
  // The handler closes over app state that changes every render, so the stable
  // wrapper reads the latest one without re-creating the controller.
  useEffect(() => {
    menuHandler.current = openFromMenu;
  }, [openFromMenu]);

  const reportPreviewFailure = useCallback((next: { message: string; detail?: string }) => {
    setFailure(next);
  }, []);

  const clear = useCallback(() => setFailure(undefined), []);

  return {
    failure,
    reportPreviewFailure,
    clear,
    openFromMenu: useCallback(() => menuHandler.current(), []),
  };
}
