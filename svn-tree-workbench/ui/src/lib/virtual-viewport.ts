export interface VirtualViewportSnapshot {
  scrollTop: number;
  viewportHeight: number;
}

export type ResizeObserverConstructor = new (
  callback: ResizeObserverCallback,
) => Pick<ResizeObserver, "disconnect" | "observe">;

export function readVirtualViewport(
  element: Pick<HTMLElement, "clientHeight" | "scrollTop">,
): VirtualViewportSnapshot {
  return {
    scrollTop: Math.max(element.scrollTop, 0),
    viewportHeight: Math.max(element.clientHeight, 0),
  };
}

export function observeVirtualViewport(
  element: HTMLElement,
  onChange: (snapshot: VirtualViewportSnapshot) => void,
  Observer: ResizeObserverConstructor | undefined = typeof ResizeObserver === "undefined"
    ? undefined
    : ResizeObserver,
): () => void {
  const update = () => onChange(readVirtualViewport(element));
  update();

  if (!Observer) return () => undefined;

  const observer = new Observer(update);
  observer.observe(element);
  return () => observer.disconnect();
}
