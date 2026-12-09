// Pure parts of the context menu (ui/ContextMenu.tsx): the item model, where a menu or submenu
// goes so it stays on screen, and which item the arrow keys move to. No DOM here.

import type { IconName } from "./Icon.tsx";

export interface MenuAction {
  type?: "item";
  /** Stable hook for tests and styles, written as `data-menu-id`. */
  id?: string;
  label: string;
  /** Shown right-aligned, e.g. "Ctrl+D". Taken from the command when `commandId` is set. */
  shortcut?: string;
  /** A command of shortcuts.ts: gives the shortcut, and runs it when there is no `onClick`. */
  commandId?: string;
  icon?: IconName;
  /** A colour chip drawn before the label (a trace's colour). */
  swatch?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Why the item is off; shown as its tooltip. */
  disabledReason?: string;
  danger?: boolean;
  /** A toggle: true or false draws (or leaves out) the check mark. */
  checked?: boolean;
  submenu?: MenuItem[];
  /** Extra attributes on the item's button, e.g. { "data-digital": "set-as-top" }. */
  data?: Record<string, string>;
  /** Tooltip of an enabled item. */
  title?: string;
}
export interface MenuDivider {
  type: "divider";
}
export type MenuItem = MenuAction | MenuDivider;

export const isDivider = (i: MenuItem): i is MenuDivider => i.type === "divider";

/** What a menu's item list may hold: items, and falsy entries for items shown only sometimes. */
export type MenuEntry = MenuItem | false | null | undefined | "" | 0;

/** What a command offers a menu item; registered by shortcuts.ts so this file imports nothing heavy. */
export interface CommandInfo {
  keys?: string;
  run: () => void;
}
let lookup: (id: string) => CommandInfo | undefined = () => undefined;
export function registerMenuCommands(fn: (id: string) => CommandInfo | undefined) {
  lookup = fn;
}
export const menuCommand = (id: string | undefined) => (id ? lookup(id) : undefined);

/** Drops leading, trailing and doubled dividers (left behind by items shown only sometimes). */
export function tidyItems(items: readonly MenuEntry[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const it of items) {
    if (!it) continue;
    if (isDivider(it) && (!out.length || isDivider(out[out.length - 1]))) continue;
    out.push(it.type !== "divider" && it.submenu ? { ...it, submenu: tidyItems(it.submenu) } : it);
  }
  while (out.length && isDivider(out[out.length - 1])) out.pop();
  return out;
}

export interface Size {
  w: number;
  h: number;
}
const MARGIN = 6;

/** A root menu at (x, y) in the viewport: moved back on screen, or flipped to open up or left. */
export function placeMenu(x: number, y: number, menu: Size, view: Size): { left: number; top: number } {
  let left = x;
  let top = y;
  if (left + menu.w > view.w - MARGIN) left = x - menu.w >= MARGIN ? x - menu.w : view.w - menu.w - MARGIN;
  if (top + menu.h > view.h - MARGIN) top = y - menu.h >= MARGIN ? y - menu.h : view.h - menu.h - MARGIN;
  return { left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) };
}

/** A submenu beside its item: to the right, or to the left when there is no room; kept on screen vertically. */
export function placeSubmenu(item: { left: number; right: number; top: number }, menu: Size, view: Size): { left: number; top: number } {
  const left = item.right - 2 + menu.w <= view.w - MARGIN ? item.right - 2 : Math.max(MARGIN, item.left - menu.w + 2);
  const top = Math.max(MARGIN, Math.min(item.top - 5, view.h - menu.h - MARGIN));
  return { left, top };
}

/** The next item the arrow keys land on, skipping dividers; wraps around. -1 when nothing can take focus. */
export function stepIndex(items: MenuItem[], from: number, dir: 1 | -1): number {
  const n = items.length;
  if (!n) return -1;
  let i = from;
  for (let k = 0; k < n; k++) {
    i = i < 0 ? (dir > 0 ? 0 : n - 1) : (i + dir + n) % n;
    if (!isDivider(items[i])) return i;
  }
  return -1;
}

/** The first or last item (Home / End). */
export const edgeIndex = (items: MenuItem[], end: "first" | "last") => stepIndex(items, -1, end === "first" ? 1 : -1);

/** The item whose label starts with the typed letter, after the current one (type-ahead). */
export function letterIndex(items: MenuItem[], from: number, letter: string): number {
  const n = items.length;
  const l = letter.toLowerCase();
  for (let k = 1; k <= n; k++) {
    const i = (from + k + n) % n;
    const it = items[i];
    if (!isDivider(it) && it.label.toLowerCase().startsWith(l)) return i;
  }
  return -1;
}

/** True when the key should open the context menu of the focused canvas or row. */
export const isMenuKey = (e: { key: string; shiftKey: boolean }) => e.key === "ContextMenu" || (e.shiftKey && e.key === "F10");
