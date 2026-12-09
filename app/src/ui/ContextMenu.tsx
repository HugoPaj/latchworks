// The one right-click menu of the app: drawn in a portal on the body of the window that owns it
// (so no panel clips it, popped-out windows included), kept on screen, with submenus and full
// keyboard use (arrows, Enter/Space, Escape, Home/End, a letter). Items are data
// (ui/context-menu-logic.ts); a canvas or tree row only says what to show and where.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { edgeIndex, isDivider, letterIndex, menuCommand, placeMenu, placeSubmenu, stepIndex, tidyItems, type MenuAction, type MenuEntry, type MenuItem } from "./context-menu-logic.ts";

export type { MenuItem, MenuAction, MenuEntry } from "./context-menu-logic.ts";
export { tidyItems, isMenuKey } from "./context-menu-logic.ts";

export interface ContextMenuProps {
  /** Where it opens, in the viewport's coordinates (a mouse event's clientX / clientY). */
  x: number;
  y: number;
  items: readonly MenuEntry[];
  onClose: () => void;
  /** Extra class on the root menu, besides `ctx-menu`. */
  className?: string;
  /** Attributes on the root menu, e.g. { "data-layout": "ctx-menu" }. */
  data?: Record<string, string>;
  /** Accessible name of the menu. */
  label?: string;
  /** The document to draw into; the window the menu was opened in (a popped-out window has its own). */
  doc?: Document;
  /** Optional trigger element whose pointerdown should not auto-dismiss (so a toggle button can close cleanly). */
  ignoreOutside?: RefObject<HTMLElement | null>;
}

export function ContextMenu({ x, y, items, onClose, className, data, label, doc, ignoreOutside }: ContextMenuProps) {
  const ownerDoc = doc ?? document;
  const shown = tidyItems(items);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const ignoreRef = useRef(ignoreOutside);
  ignoreRef.current = ignoreOutside;
  const close = useCallback(() => closeRef.current(), []);

  // Dismiss on a press outside every menu, a scroll outside, a resize or the window losing focus;
  // focus goes back to where it was.
  useEffect(() => {
    const win = ownerDoc.defaultView ?? window;
    const before = ownerDoc.activeElement as HTMLElement | null;
    const outside = (t: EventTarget | null) => {
      const el = t as (Element & Node) | null;
      const host = el && el.nodeType === 1 ? el : (el?.parentElement ?? null);
      if (host?.closest?.(".ctx-menu")) return false;
      if (ignoreRef.current?.current && host && ignoreRef.current.current.contains(host)) return false;
      return true;
    };
    const onDown = (e: PointerEvent) => {
      if (outside(e.target)) close();
    };
    const onScroll = (e: Event) => {
      if (outside(e.target)) close();
    };
    const onBlur = () => close();
    win.addEventListener("pointerdown", onDown, true);
    win.addEventListener("scroll", onScroll, true);
    win.addEventListener("resize", onBlur);
    win.addEventListener("blur", onBlur);
    return () => {
      win.removeEventListener("pointerdown", onDown, true);
      win.removeEventListener("scroll", onScroll, true);
      win.removeEventListener("resize", onBlur);
      win.removeEventListener("blur", onBlur);
      if (before && before.isConnected && typeof before.focus === "function") before.focus({ preventScroll: true });
    };
  }, [ownerDoc, close]);

  if (!shown.length) return null;
  return createPortal(<MenuList items={shown} at={{ x, y }} depth={0} onCloseAll={close} className={className} data={data} label={label} doc={ownerDoc} />, ownerDoc.body);
}

interface MenuListProps {
  items: MenuItem[];
  /** A root menu's point, or a submenu's parent item. */
  at: { x: number; y: number } | { item: HTMLElement };
  depth: number;
  onCloseAll: () => void;
  /** A submenu closing itself (ArrowLeft, Escape): focus goes back to its item. */
  onBack?: () => void;
  className?: string;
  data?: Record<string, string>;
  label?: string;
  doc: Document;
  /** Focus the first item on opening (keyboard). */
  focusFirst?: boolean;
}

function MenuList({ items, at, depth, onCloseAll, onBack, className, data, label, doc, focusFirst }: MenuListProps) {
  const ref = useRef<HTMLDivElement>(null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState<{ index: number; viaKeys: boolean } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const hoverTimer = useRef(0);

  const anchorItem = "item" in at ? at.item : null;
  const ax = "item" in at ? 0 : at.x;
  const ay = "item" in at ? 0 : at.y;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const win = doc.defaultView ?? window;
    const view = { w: win.innerWidth, h: win.innerHeight };
    const size = { w: el.offsetWidth, h: el.offsetHeight };
    const next = anchorItem
      ? (() => {
          const r = anchorItem.getBoundingClientRect();
          return placeSubmenu({ left: r.left, right: r.right, top: r.top }, size, view);
        })()
      : placeMenu(ax, ay, size, view);
    setPos((p) => (p && p.left === next.left && p.top === next.top ? p : next));
  }, [anchorItem, ax, ay, doc, items]);

  // Keyboard users land on the first item; a root menu takes focus so its keys work at once.
  useEffect(() => {
    if (focusFirst) focusAt(edgeIndex(items, "first"));
    else ref.current?.focus({ preventScroll: true });
    return () => clearTimeout(hoverTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const focusAt = (i: number) => {
    if (i < 0) return;
    setActive(i);
    buttons.current[i]?.focus({ preventScroll: true });
  };

  const activate = (i: number, viaKeys: boolean) => {
    const it = items[i];
    if (!it || isDivider(it) || it.disabled) return;
    if (it.submenu?.length) {
      setOpen({ index: i, viaKeys });
      return;
    }
    const cmd = menuCommand(it.commandId);
    onCloseAll();
    (it.onClick ?? cmd?.run)?.();
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const it = items[active];
    switch (e.key) {
      case "ArrowDown":
        focusAt(stepIndex(items, active, 1));
        break;
      case "ArrowUp":
        focusAt(stepIndex(items, active, -1));
        break;
      case "Home":
        focusAt(edgeIndex(items, "first"));
        break;
      case "End":
        focusAt(edgeIndex(items, "last"));
        break;
      case "ArrowRight":
        if (it && !isDivider(it) && it.submenu?.length && !it.disabled) setOpen({ index: active, viaKeys: true });
        break;
      case "ArrowLeft":
        if (depth > 0) onBack?.();
        break;
      case "Enter":
      case " ":
        if (active >= 0) activate(active, true);
        break;
      case "Escape":
        if (depth > 0) onBack?.();
        else onCloseAll();
        break;
      case "Tab":
        onCloseAll();
        break;
      default:
        if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) focusAt(letterIndex(items, active, e.key));
        else return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const extra = data ?? {};
  // The submenu is the menu's sibling, not its child: the opening animation's transform would
  // otherwise make it fixed to the menu instead of the window, and its keys stay its own.
  return (
    <>
    <div
      ref={ref}
      className={`ctx-menu${className ? ` ${className}` : ""}`}
      role="menu"
      aria-label={label}
      aria-orientation="vertical"
      tabIndex={-1}
      data-depth={depth}
      style={{ position: "fixed", left: pos?.left ?? ("item" in at ? -9999 : at.x), top: pos?.top ?? ("item" in at ? -9999 : at.y), visibility: pos ? undefined : "hidden" }}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      onMouseDown={(e) => e.stopPropagation()}
      {...extra}
    >
      {items.map((it, i) => {
        if (isDivider(it)) return <hr key={`d${i}`} role="separator" />;
        const cmd = menuCommand(it.commandId);
        const shortcut = it.shortcut ?? cmd?.keys;
        const hasSub = !!it.submenu?.length;
        const role = it.checked !== undefined ? "menuitemcheckbox" : "menuitem";
        return (
          <button
            key={it.id ?? `${it.label}-${i}`}
            ref={(b) => {
              buttons.current[i] = b;
            }}
            type="button"
            role={role}
            className={`ctx-item${it.danger ? " danger" : ""}${active === i ? " active" : ""}${open?.index === i ? " open" : ""}`}
            tabIndex={active === i ? 0 : -1}
            aria-disabled={it.disabled || undefined}
            aria-checked={it.checked !== undefined ? it.checked : undefined}
            aria-haspopup={hasSub ? "menu" : undefined}
            aria-expanded={hasSub ? open?.index === i : undefined}
            title={it.disabled ? it.disabledReason : it.title}
            data-menu-id={it.id}
            {...(it.data ?? {})}
            onMouseEnter={() => {
              setActive(i);
              buttons.current[i]?.focus({ preventScroll: true });
              clearTimeout(hoverTimer.current);
              if (hasSub && !it.disabled) setOpen({ index: i, viaKeys: false });
              else if (open) hoverTimer.current = window.setTimeout(() => setOpen(null), 120);
            }}
            onClick={() => activate(i, false)}
          >
            <span className="ctx-check" aria-hidden>{it.checked ? <Icon name="check" size={13} /> : it.icon ? <Icon name={it.icon} size={14} /> : null}</span>
            {it.swatch && <span className="ctx-swatch" aria-hidden style={{ background: it.swatch }} />}
            <span className="ctx-label">{it.label}</span>
            {shortcut && !hasSub && <kbd>{shortcut}</kbd>}
            {hasSub && <span className="ctx-arrow" aria-hidden>›</span>}
          </button>
        );
      })}
    </div>
      {open && buttons.current[open.index] && (
        <MenuList
          key={open.index}
          items={(items[open.index] as MenuAction).submenu!}
          at={{ item: buttons.current[open.index]! }}
          depth={depth + 1}
          onCloseAll={onCloseAll}
          onBack={() => {
            const i = open.index;
            setOpen(null);
            focusAt(i);
          }}
          doc={doc}
          focusFirst={open.viaKeys}
        />
      )}
    </>
  );
}

/** Opens a context menu from the keyboard (Shift+F10, the Menu key) at the middle of an element. */
export function menuPointFor(el: Element): { x: number; y: number } {
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + Math.min(r.width / 2, 40)), y: Math.round(r.top + Math.min(r.height / 2, 24)) };
}
