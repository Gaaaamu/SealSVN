import type { ComponentChildren, JSX } from "preact";
import { createPortal, memo } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  findAdjacentTabbableElement,
  findFocusTargetAtEdge,
  type FocusEdge,
} from "../lib/focus-navigation";
import { BrushCleaning, FolderDown, GitBranch, GitMerge } from "lucide-preact";
import type { SelectionState } from "../lib/tree";
import { documentTranslator } from "../i18n/index";

const semanticIconAliases: Readonly<Record<string, string>> = {
  "working-copy": "folder-opened",
  "commit-upload": "cloud-upload",
  "repository-check": "search",
  properties: "table",
  "repository-tools": "gear",
  cancel: "close",
};

const semanticLucideIcons = {
  checkout: FolderDown,
  cleanup: BrushCleaning,
  "branch-tag": GitBranch,
  "merge-revisions": GitMerge,
} as const;

export function Icon({ name }: { name: string }) {
  const LucideIcon = semanticLucideIcons[name as keyof typeof semanticLucideIcons];
  if (LucideIcon) return <LucideIcon class="ui-icon" aria-hidden="true" strokeWidth={2} />;
  const codiconName = semanticIconAliases[name] ?? name;
  return <i class={`codicon codicon-${codiconName}`} aria-hidden="true" />;
}

interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: string;
  tone?: "default" | "primary" | "danger";
  compact?: boolean;
  pressed?: boolean;
  loading?: boolean;
  children: ComponentChildren;
}

export function Button({ icon, tone = "default", compact = false, pressed, loading = false, children, className = "", ...props }: ButtonProps) {
  const displayedIcon = loading ? "loading" : icon;
  return (
    <button
      class={`button button--${tone} ${compact ? "button--compact" : ""} ${pressed ? "button--pressed" : ""} ${loading ? "button--loading" : ""} ${className}`}
      aria-pressed={pressed}
      aria-busy={loading || undefined}
      {...props}
    >
      {displayedIcon ? <Icon name={displayedIcon} /> : null}
      <span>{children}</span>
    </button>
  );
}

interface IconButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  icon: string;
  label: string;
}

export function IconButton({ icon, label, className = "", ...props }: IconButtonProps) {
  return (
    <button class={`icon-button ${className}`} aria-label={label} title={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export function ToolbarSearch({
  value,
  onChange,
  placeholder,
  clearLabel,
  inputTestId,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  clearLabel?: string;
  inputTestId?: string;
}) {
  const t = documentTranslator();
  return (
    <label class="toolbar-search">
      <Icon name="search" />
      <input data-testid={inputTestId} aria-label={placeholder} value={value} onInput={(event) => onChange(event.currentTarget.value)} placeholder={placeholder} />
      {value ? <IconButton icon="close" label={clearLabel ?? t("common.clearFilter")} onClick={() => onChange("")} /> : null}
    </label>
  );
}

export function TriStateCheckbox({
  state,
  label,
  onChange,
  testId,
}: {
  state: SelectionState;
  label: string;
  onChange: (checked: boolean) => void;
  testId?: string;
}) {
  const reference = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (reference.current) reference.current.indeterminate = state === "mixed";
  }, [state]);
  return (
    <input
      ref={reference}
      data-testid={testId}
      class="tree-checkbox"
      type="checkbox"
      checked={state === "checked"}
      aria-label={label}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}

export function Spinner({ label }: { label?: string }) {
  const t = documentTranslator();
  return (
    <span class="spinner" role="status">
      <Icon name="loading" />
      <span>{label ?? t("common.loading")}</span>
    </span>
  );
}

export interface ActionMenuItem {
  id: string;
  label: string;
  icon: string;
  showIcon?: boolean;
  disabled?: boolean;
  /** Explains a disabled item, e.g. which selected paths block the action. */
  title?: string;
  tone?: "default" | "danger";
  separatorBefore?: boolean;
  /** Shows a notice dot; the text is announced to assistive technology. */
  indicator?: string;
  onSelect: () => void;
}

function NoticeDot({ label }: { label: string }) {
  return <span class="notice-dot" role="img" aria-label={label} title={label} />;
}

export const ActionMenu = memo(function ActionMenu({
  label,
  icon,
  items,
  compact = false,
  iconOnly = false,
  align = "end",
  indicator,
}: {
  label: string;
  icon?: string;
  items: ActionMenuItem[];
  compact?: boolean;
  iconOnly?: boolean;
  align?: "start" | "end";
  /** Shows a notice dot on the trigger, e.g. when an item inside needs attention. */
  indicator?: string;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number; maxHeight: number }>();
  const hasVisibleItemIcons = items.some((item) => item.showIcon);
  const reference = useRef<HTMLDivElement>(null);
  const menuReference = useRef<HTMLDivElement>(null);
  const triggerReference = useRef<HTMLButtonElement>(null);
  const openingFocusEdge = useRef<FocusEdge>("first");
  const openingFocusApplied = useRef(false);
  useLayoutEffect(() => {
    if (!open) { setPosition(undefined); return; }
    const place = () => {
      const trigger = triggerReference.current;
      const menu = menuReference.current;
      if (!trigger || !menu) return;
      const anchor = trigger.getBoundingClientRect();
      const bounds = menu.getBoundingClientRect();
      const below = Math.max(0, window.innerHeight - anchor.bottom - 7);
      const above = Math.max(0, anchor.top - 7);
      const openBelow = menu.scrollHeight <= below || below >= above;
      const maxHeight = openBelow ? below : above;
      const height = Math.min(menu.scrollHeight + 2, maxHeight);
      setPosition({
        left: Math.max(4, Math.min(align === "start" ? anchor.left : anchor.right - bounds.width, window.innerWidth - bounds.width - 4)),
        top: openBelow ? anchor.bottom + 3 : Math.max(4, anchor.top - height - 3),
        maxHeight,
      });
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (triggerReference.current) observer?.observe(triggerReference.current);
    const onScroll = (event: Event) => {
      if (!menuReference.current?.contains(event.target as Node)) place();
    };
    window.addEventListener("resize", place);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [open, align, items]);
  useLayoutEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!reference.current?.contains(event.target as Node) && !menuReference.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  useLayoutEffect(() => {
    if (!open) { openingFocusApplied.current = false; return; }
    if (!position || openingFocusApplied.current) return;
    openingFocusApplied.current = true;
    const enabledItems = [...(menuReference.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    findFocusTargetAtEdge(enabledItems, openingFocusEdge.current)?.focus();
  }, [open, Boolean(position)]);
  const onKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.isComposing) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        openingFocusEdge.current = event.key === "ArrowUp" ? "last" : "first";
        setOpen(true);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      triggerReference.current?.focus({ preventScroll: true });
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const trigger = triggerReference.current;
      const menu = menuReference.current;
      const adjacentElement = trigger && menu
        ? findAdjacentTabbableElement(trigger, menu, event.shiftKey)
        : undefined;
      setOpen(false);
      (adjacentElement ?? trigger)?.focus();
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      const menuItems = [...(menuReference.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
      if (!menuItems.length) return;
      event.preventDefault();
      const currentIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      const nextIndex = event.key === "Home"
        ? 0
        : event.key === "End"
          ? menuItems.length - 1
          : event.key === "ArrowDown"
            ? (currentIndex + 1 + menuItems.length) % menuItems.length
            : (currentIndex - 1 + menuItems.length) % menuItems.length;
      menuItems[nextIndex]?.focus();
    }
  };
  return (
    <div ref={reference} class={`action-menu action-menu--${align}`} onKeyDown={onKeyDown}>
      <button
        ref={triggerReference}
        class={`${compact ? "action-menu__trigger action-menu__trigger--compact" : "action-menu__trigger"}${iconOnly ? " action-menu__trigger--icon-only" : ""}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={iconOnly ? label : undefined}
        title={iconOnly ? label : undefined}
        onClick={() => setOpen((value) => {
          if (!value) openingFocusEdge.current = "first";
          return !value;
        })}
      >
        {icon ? <Icon name={icon} /> : null}
        <span class={iconOnly ? "sr-only" : ""}>{label}</span>
        {indicator ? <NoticeDot label={indicator} /> : null}
        {!iconOnly ? <Icon name="chevron-down" /> : null}
      </button>
      {open ? createPortal(
        <div
          ref={menuReference}
          class={`action-menu__popover${hasVisibleItemIcons ? " action-menu--with-item-icons" : ""}`}
          role="menu"
          aria-label={label}
          onKeyDown={onKeyDown}
          style={position ? { left: `${position.left}px`, top: `${position.top}px`, maxHeight: `${position.maxHeight}px` } : { visibility: "hidden" }}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              class={`action-menu__item action-menu__item--${item.tone ?? "default"}${item.separatorBefore ? " action-menu__item--separated" : ""}`}
              disabled={item.disabled}
              title={item.title}
              onClick={() => {
                setOpen(false);
                triggerReference.current?.focus({ preventScroll: true });
                item.onSelect();
              }}
            >
              {item.showIcon ? <span class="action-menu__item-icon"><Icon name={item.icon} /></span> : null}
              <span class="action-menu__item-label">{item.label}</span>
              {item.indicator ? <NoticeDot label={item.indicator} /> : null}
            </button>
          ))}
        </div>,
        document.body,
      ) : null}
    </div>
  );
});

// Fixed-position context menu for row-level actions. The caller freezes the
// action targets when the menu opens; this component only renders and
// dispatches them, so later selection changes cannot retarget the action.
export function ContextMenu({
  x,
  y,
  label,
  items,
  onClose,
}: {
  x: number;
  y: number;
  label: string;
  items: ActionMenuItem[];
  onClose: () => void;
}) {
  const reference = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const element = reference.current;
    if (!element) return;
    const bounds = element.getBoundingClientRect();
    setPosition({
      left: Math.max(4, Math.min(x, window.innerWidth - bounds.width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - bounds.height - 4)),
    });
  }, [x, y, items]);
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (!reference.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", close);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", close);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);
  useEffect(() => {
    const enabledItems = [...(reference.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    findFocusTargetAtEdge(enabledItems, "first")?.focus();
  }, []);
  return createPortal(
    <div
      ref={reference}
      class="context-menu"
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
      role="menu"
      aria-label={label}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (event.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          return;
        }
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
          const menuItems = [...(reference.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
          if (!menuItems.length) return;
          event.preventDefault();
          const currentIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
          const nextIndex = event.key === "Home"
            ? 0
            : event.key === "End"
              ? menuItems.length - 1
              : event.key === "ArrowDown"
                ? (currentIndex + 1 + menuItems.length) % menuItems.length
                : (currentIndex - 1 + menuItems.length) % menuItems.length;
          menuItems[nextIndex]?.focus();
        }
      }}
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          class={`action-menu__item action-menu__item--${item.tone ?? "default"}${item.separatorBefore ? " action-menu__item--separated" : ""}`}
          disabled={item.disabled}
          title={item.title}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          <span class="action-menu__item-label">{item.label}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}
