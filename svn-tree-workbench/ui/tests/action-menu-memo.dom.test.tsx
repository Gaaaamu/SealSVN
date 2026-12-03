import { fireEvent, render } from "@testing-library/preact";
import { options } from "preact";
import { useMemo, useState } from "preact/hooks";
import { describe, expect, it, vi } from "vitest";
import { ActionMenu } from "../src/components/primitives";

describe("ActionMenu render isolation", () => {
  it("does not rerender a stable menu subtree for an unrelated tick", () => {
    const onRender = vi.fn();
    const preactOptions = options as unknown as { __r?: (vnode: { type: unknown }) => void };
    const previousRender = preactOptions.__r;
    preactOptions.__r = (vnode) => {
      previousRender?.(vnode);
      if (vnode.type === ActionMenu) onRender();
    };
    function Probe() {
      const [tick, setTick] = useState(0);
      const items = useMemo(() => [{
        id: "stable",
        label: "Stable action",
        icon: "info",
        onSelect: () => undefined,
      }], []);
      return (
        <>
          <button type="button" onClick={() => setTick((value) => value + 1)}>Tick {tick}</button>
          <ActionMenu label="Stable menu" items={items} />
        </>
      );
    }

    try {
      const view = render(<Probe />);
      expect(onRender).toHaveBeenCalledTimes(1);
      fireEvent.click(view.getByRole("button", { name: /tick/i }));
      expect(onRender).toHaveBeenCalledTimes(1);
    } finally {
      preactOptions.__r = previousRender;
    }
  });
});
