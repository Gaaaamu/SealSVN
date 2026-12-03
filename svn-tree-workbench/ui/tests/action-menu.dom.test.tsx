import { fireEvent, screen, waitFor } from "@testing-library/preact";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ActionMenu, ContextMenu } from "../src/components/primitives";
import { renderWorkbench } from "./render-workbench";

describe("ActionMenu runtime focus", () => {
  it("opens from ArrowUp and focuses the last enabled item", async () => {
    const user = userEvent.setup();
    renderWorkbench(() => <ActionMenu label="SVN Actions" items={[
      { id: "first", label: "First", icon: "add", onSelect: vi.fn() },
      { id: "disabled", label: "Disabled", icon: "lock", disabled: true, onSelect: vi.fn() },
      { id: "last", label: "Last", icon: "check", onSelect: vi.fn() },
    ]} />, { api: {}, session: {} });
    const trigger = screen.getByRole("button", { name: "SVN Actions" });
    trigger.focus();

    await user.keyboard("{ArrowUp}");

    expect(screen.getByRole("menu", { name: "SVN Actions" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Last" })));
  });
});


describe("ActionMenu overlay isolation", () => {
  it("keeps menu actions outside clipping ancestors and restores keyboard focus", async () => {
    const user = userEvent.setup();
    const select = vi.fn();
    renderWorkbench(() => <div data-testid="clipping-parent" style={{ overflow: "hidden", height: 40 }}>
      <ActionMenu label="Gear actions" icon="gear" iconOnly items={[
        { id: "disabled", label: "Unavailable", icon: "lock", disabled: true, onSelect: vi.fn() },
        { id: "run", label: "Available action", icon: "check", onSelect: select },
      ]} />
    </div>, { api: {}, session: {} });
    const trigger = screen.getByRole("button", { name: "Gear actions" });
    await user.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.parentElement).toBe(document.body);
    expect(screen.getByTestId("clipping-parent").contains(menu)).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Available action" })));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Available action" }));
    expect(select).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
    await user.click(trigger);
    await user.click(document.body);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});


describe("ContextMenu viewport lifecycle", () => {
  it("escapes transformed clipping ancestors and closes when the viewport changes", () => {
    const onClose = vi.fn();
    renderWorkbench(() => <div style={{ overflow: "hidden", transform: "translateX(10px)" }}>
      <ContextMenu x={1000} y={700} label="Row actions" onClose={onClose} items={[
        { id: "run", label: "Row action", icon: "check", onSelect: vi.fn() },
      ]} />
    </div>, { api: {}, session: {} });
    expect(screen.getByRole("menu").parentElement).toBe(document.body);
    fireEvent(window, new Event("resize"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ActionMenu notice dot", () => {
  it("marks the trigger and the item that needs attention, and announces why", async () => {
    const user = userEvent.setup();
    renderWorkbench(() => <ActionMenu label="Help" indicator="New version available" items={[
      { id: "guide", label: "Guide", icon: "terminal", onSelect: vi.fn() },
      { id: "about", label: "About", icon: "info", indicator: "New version available", onSelect: vi.fn() },
    ]} />, { api: {}, session: {} });

    const trigger = screen.getByRole("button", { name: /Help/u });
    expect(trigger.querySelectorAll(".notice-dot")).toHaveLength(1);
    await user.click(trigger);
    expect(screen.getByRole("menuitem", { name: /About/u }).querySelector(".notice-dot")?.getAttribute("aria-label")).toBe("New version available");
    expect(screen.getByRole("menuitem", { name: "Guide" }).querySelector(".notice-dot")).toBeNull();
  });
});
