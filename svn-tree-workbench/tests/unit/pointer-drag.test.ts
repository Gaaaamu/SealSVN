import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPointerDragController } from "../../ui/src/lib/pointer-drag.js";

function createPointerTarget() {
  const listeners = new Map<string, Set<EventListener>>();
  const target = {
    addEventListener(type: string, listener: EventListener) {
      const registered = listeners.get(type) ?? new Set<EventListener>();
      registered.add(listener);
      listeners.set(type, registered);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
  } as Pick<EventTarget, "addEventListener" | "removeEventListener">;

  return {
    target,
    emit(type: string) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener({ type } as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

describe("pointer drag controller", () => {
  it("replaces the active drag before starting another one", () => {
    const events = createPointerTarget();
    const firstMove = vi.fn();
    const secondMove = vi.fn();
    const controller = createPointerDragController(events.target);

    controller.start(firstMove);
    events.emit("pointermove");
    controller.start(secondMove);
    events.emit("pointermove");

    expect(firstMove).toHaveBeenCalledOnce();
    expect(secondMove).toHaveBeenCalledOnce();
    expect(events.listenerCount("pointermove")).toBe(1);
    expect(events.listenerCount("pointerup")).toBe(1);
    expect(events.listenerCount("pointercancel")).toBe(1);
  });

  it.each(["pointerup", "pointercancel"])("cleans every listener on %s", (finishEvent) => {
    const events = createPointerTarget();
    const move = vi.fn();
    const controller = createPointerDragController(events.target);
    controller.start(move);

    events.emit(finishEvent);
    events.emit("pointermove");

    expect(move).not.toHaveBeenCalled();
    expect(events.listenerCount("pointermove")).toBe(0);
    expect(events.listenerCount("pointerup")).toBe(0);
    expect(events.listenerCount("pointercancel")).toBe(0);
  });

  it("cleans the active drag when disposed", () => {
    const events = createPointerTarget();
    const move = vi.fn();
    const controller = createPointerDragController(events.target);
    controller.start(move);

    controller.dispose();
    events.emit("pointermove");

    expect(move).not.toHaveBeenCalled();
    expect(events.listenerCount("pointermove")).toBe(0);
    expect(events.listenerCount("pointerup")).toBe(0);
    expect(events.listenerCount("pointercancel")).toBe(0);
  });

  it("wires every ChangesView splitter through one disposable controller", async () => {
    const changes = await readFile(path.resolve("ui/src/components/ChangesView.tsx"), "utf8");

    expect(changes).toContain("useMemo(() => createPointerDragController(window), [])");
    expect(changes).toContain("pointerDragController.dispose()");
    expect(changes).not.toContain('window.addEventListener("pointermove"');
    // The staging view keeps two splitters: between the areas and above the composer.
    expect(changes.match(/pointerDragController\.start\(move\)/gu)).toHaveLength(2);
  });
});
