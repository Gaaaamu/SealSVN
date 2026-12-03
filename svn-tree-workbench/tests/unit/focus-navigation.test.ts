import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  findAdjacentDialogTabbableElement,
  findAdjacentTabbableElement,
  findFocusTargetAtEdge,
} from "../../ui/src/lib/focus-navigation.js";

interface FakeElementOptions {
  disabled?: boolean;
  hidden?: boolean;
  inert?: boolean;
  rendered?: boolean;
  tabIndex?: number;
}

function fakeElement(options: FakeElementOptions = {}): HTMLElement {
  return {
    tabIndex: options.tabIndex ?? 0,
    getClientRects: () => (
      options.rendered === false ? [] : [{}]
    ) as unknown as DOMRectList,
    matches: () => options.disabled === true,
    closest: () => options.inert === true ? ({} as Element) : null,
  } as unknown as HTMLElement;
}

function fakeContainer(contained: Set<HTMLElement>): HTMLElement {
  return {
    contains: (element: Node | null) => contained.has(element as HTMLElement),
  } as unknown as HTMLElement;
}

describe("ActionMenu focus navigation", () => {
  it("chooses the requested enabled-item edge when a menu opens", () => {
    const firstEnabledItem = fakeElement();
    const lastEnabledItem = fakeElement();
    const enabledItems = [firstEnabledItem, lastEnabledItem];

    expect(findFocusTargetAtEdge(enabledItems, "first")).toBe(firstEnabledItem);
    expect(findFocusTargetAtEdge(enabledItems, "last")).toBe(lastEnabledItem);
    expect(findFocusTargetAtEdge([], "first")).toBeUndefined();
    expect(findFocusTargetAtEdge([], "last")).toBeUndefined();
  });

  it("skips menu descendants and non-tabbable rendered candidates", () => {
    const trigger = fakeElement();
    const menuItem = fakeElement();
    const hiddenChevron = fakeElement({ hidden: true });
    const inertButton = fakeElement({ inert: true });
    const disabledButton = fakeElement({ disabled: true });
    const negativeTabIndex = fakeElement({ tabIndex: -2 });
    const nextButton = fakeElement();
    const visibility = new Map<HTMLElement, string>([
      [hiddenChevron, "hidden"],
    ]);

    expect(findAdjacentTabbableElement(
      trigger,
      fakeContainer(new Set([trigger, menuItem])),
      false,
      [
        trigger,
        menuItem,
        hiddenChevron,
        inertButton,
        disabledButton,
        negativeTabIndex,
        nextButton,
      ],
      (element) => visibility.get(element) ?? "visible",
    )).toBe(nextButton);
  });

  it("moves backwards and returns undefined at a document boundary", () => {
    const previousButton = fakeElement();
    const trigger = fakeElement();
    const container = fakeContainer(new Set([trigger]));

    expect(findAdjacentTabbableElement(
      trigger,
      container,
      true,
      [previousButton, trigger],
      () => "visible",
    )).toBe(previousButton);
    expect(findAdjacentTabbableElement(
      trigger,
      container,
      true,
      [trigger],
      () => "visible",
    )).toBeUndefined();
  });

  it("moves forward and backward relative to the dialog anchor while excluding menu and disabled controls", () => {
    const previousButton = fakeElement();
    const disabledPrevious = fakeElement({ disabled: true });
    const transcript = fakeElement();
    const disabledNext = fakeElement({ disabled: true });
    const menuItem = fakeElement();
    const nextButton = fakeElement();
    const candidates = [
      previousButton,
      disabledPrevious,
      transcript,
      disabledNext,
      menuItem,
      nextButton,
    ];
    const dialog = fakeContainer(new Set(candidates));
    const menu = fakeContainer(new Set([menuItem]));

    expect(findAdjacentDialogTabbableElement(
      transcript,
      dialog,
      menu,
      false,
      candidates,
      () => "visible",
    )).toBe(nextButton);
    expect(findAdjacentDialogTabbableElement(
      transcript,
      dialog,
      menu,
      true,
      candidates,
      () => "visible",
    )).toBe(previousButton);
  });

  it("returns undefined when a dialog has no non-menu candidate beside its anchor", () => {
    const transcript = fakeElement();
    const menuItem = fakeElement();
    const disabledButton = fakeElement({ disabled: true });
    const candidates = [transcript, menuItem, disabledButton];
    const dialog = fakeContainer(new Set(candidates));
    const menu = fakeContainer(new Set([menuItem]));

    expect(findAdjacentDialogTabbableElement(
      transcript,
      dialog,
      menu,
      false,
      candidates,
      () => "visible",
    )).toBeUndefined();
    expect(findAdjacentDialogTabbableElement(
      transcript,
      dialog,
      menu,
      true,
      candidates,
      () => "visible",
    )).toBeUndefined();
  });

  it("closes the quick-resolve menu before moving Tab focus outside it in every eligibility state", async () => {
    const source = await readFile(
      path.resolve("ui/src/components/OperationProgressDialog.tsx"),
      "utf8",
    );
    const handler = source.match(
      /const handleContextMenuKeyDown = [\s\S]*?\n  \};/u,
    )?.[0] ?? "";
    const tabBranch = handler.match(
      /if \(event\.key === "Tab"\) \{[\s\S]*?\n    \}/u,
    )?.[0] ?? "";
    const menuMarkup = source.slice(source.indexOf("{contextMenu ? ("));

    expect(tabBranch).toContain("event.preventDefault()");
    expect(tabBranch).toContain("event.stopPropagation()");
    expect(tabBranch).toContain("findAdjacentDialogTabbableElement(");
    expect(tabBranch).toContain("closeContextMenu()");
    expect(tabBranch).toContain("(nextFocus ?? transcript ?? dialog)?.focus()");
    expect(tabBranch.indexOf("closeContextMenu()")).toBeLessThan(
      tabBranch.indexOf("(nextFocus ?? transcript ?? dialog)?.focus()"),
    );
    expect(handler.indexOf('event.key === "Tab"')).toBeLessThan(
      handler.indexOf('event.key === "Escape"'),
    );
    expect(handler.indexOf('event.key === "Tab"')).toBeLessThan(
      handler.indexOf("const menuItems"),
    );
    expect(menuMarkup).toContain(
      'disabled={eligibility.state !== "available" || Boolean(inlineResolve) || operationBusy}',
    );
    expect(menuMarkup).toMatch(
      /disabled=\{operationBusy\}[\s\S]*?<span>\{t\("operationProgress\.reviewInEditor"\)\}<\/span>/u,
    );
  });
});
