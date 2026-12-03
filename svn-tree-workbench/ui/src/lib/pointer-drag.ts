export interface PointerDragController {
  start(onMove: (event: PointerEvent) => void): void;
  stop(): void;
  dispose(): void;
}

type PointerDragEventTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export function createPointerDragController(target: PointerDragEventTarget): PointerDragController {
  let removeActiveListeners: (() => void) | undefined;

  const stop = () => {
    const removeListeners = removeActiveListeners;
    removeActiveListeners = undefined;
    removeListeners?.();
  };

  const start = (onMove: (event: PointerEvent) => void) => {
    stop();

    const move = (event: Event) => onMove(event as PointerEvent);
    const finish = () => stop();

    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", finish);
    target.addEventListener("pointercancel", finish);
    removeActiveListeners = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", finish);
      target.removeEventListener("pointercancel", finish);
    };
  };

  return {
    start,
    stop,
    dispose: stop,
  };
}
