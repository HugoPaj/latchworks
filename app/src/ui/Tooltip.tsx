// Rich hover card for toolbar, ribbon, and status-bar controls.
// It opens only once the pointer has rested on a control for INITIAL_DELAY (moving restarts the
// wait), so a user who knows where they are going never sees it. Once one is open, gliding to an
// adjacent control shows its card at once ("warm-up"), so scanning a toolbar stays quick.

import { useCallback, type FocusEvent, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { formatShortcut } from "../model/palette-search.ts";

let lastClosedAt = 0;
let activeCloser: (() => void) | null = null;
const INITIAL_DELAY = 900;
const WARM_WINDOW = 400;

export interface TooltipProps {
  /** Primary command or control name. */
  title: string;
  /** Optional keyboard shortcut badge (e.g. "W", "Ctrl+B"). */
  keys?: string;
  /** Short plain-English description of what the control does. */
  hint?: string;
  /** Optional status or disabled explanation shown in a subtle footer row. */
  note?: string;
  /** Tone for the note row. */
  noteTone?: "muted" | "warn";
  /** Preferred side relative to the anchor. Defaults to "bottom" (flips if clipped). */
  side?: "bottom" | "top" | "left";
  /** Disable tooltip rendering (e.g. while a dropdown menu is open). */
  disabled?: boolean;
  children: ReactNode;
}

export function Tooltip({ title, keys, hint, note, noteTone = "muted", side = "bottom", disabled, children }: TooltipProps) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; ready: boolean }>({ left: 0, top: 0, ready: false });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hide = useCallback((recordWarm = true) => {
    clearTimer();
    setOpen((was) => {
      if (was && recordWarm) lastClosedAt = Date.now();
      return false;
    });
  }, [clearTimer]);

  const show = useCallback(() => {
    if (disabled) return;
    clearTimer();
    const warm = Date.now() - lastClosedAt < WARM_WINDOW;
    const openNow = () => {
      if (activeCloser && activeCloser !== hide) activeCloser();
      activeCloser = hide;
      setPos((p) => ({ ...p, ready: false }));
      setOpen(true);
    };
    if (warm) openNow();
    else timerRef.current = window.setTimeout(openNow, INITIAL_DELAY);
  }, [clearTimer, disabled, hide]);

  // Restart the wait while the pointer is still moving over the control.
  const onMove = useCallback(() => {
    if (open || timerRef.current === null) return;
    show();
  }, [open, show]);

  // Keyboard focus shows the card; focus from a click does not.
  const onFocus = useCallback((e: FocusEvent) => {
    const el = e.target as HTMLElement;
    if (typeof el.matches === "function" && el.matches(":focus-visible")) show();
  }, [show]);

  useEffect(() => {
    if (disabled && open) hide(false);
  }, [disabled, open, hide]);

  useEffect(() => () => {
    clearTimer();
    if (activeCloser === hide) activeCloser = null;
  }, [clearTimer, hide]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide(false);
    };
    const onScroll = () => hide(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, hide]);

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = wrapRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const a = anchor.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const edge = 8;
    const inRibbonItems = !!anchor.closest(".rb-items");
    const gap = inRibbonItems ? 30 : 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left: number;
    let top: number;
    if (side === "left") {
      left = a.left - t.width - gap;
      if (left < edge) left = a.right + gap;
      top = a.top + a.height / 2 - t.height / 2;
      top = Math.max(edge, Math.min(vh - edge - t.height, top));
    } else {
      left = a.left + a.width / 2 - t.width / 2;
      left = Math.max(edge, Math.min(vw - edge - t.width, left));
      const preferTop = side === "top";
      const fitsBottom = a.bottom + gap + t.height <= vh - edge;
      const fitsTop = a.top - gap - t.height >= edge;
      if ((preferTop && fitsTop) || (!preferTop && !fitsBottom && fitsTop)) {
        top = a.top - gap - t.height;
      } else {
        top = a.bottom + gap;
      }
    }
    setPos({ left: Math.round(left), top: Math.round(top), ready: true });
  }, [open, side, title, hint, note, keys]);

  return (
    <span
      ref={wrapRef}
      className="tip-wrap"
      onPointerEnter={show}
      onPointerMove={onMove}
      onPointerLeave={() => hide(true)}
      onPointerDown={() => hide(false)}
      onFocus={onFocus}
      onBlur={() => hide(false)}
    >
      {children}
      {open && typeof document !== "undefined" && createPortal(
        <div
          ref={tipRef}
          role="tooltip"
          className={`lw-tip${pos.ready ? " ready" : ""}`}
          style={{ left: pos.left, top: pos.top }}
        >
          <div className="lw-tip-head">
            <span className="lw-tip-title">{title}</span>
            {keys && <kbd>{formatShortcut(keys)}</kbd>}
          </div>
          {hint && <p className="lw-tip-hint">{hint}</p>}
          {note && <p className={`lw-tip-note${noteTone === "warn" ? " warn" : ""}`}>{note}</p>}
        </div>,
        document.body,
      )}
    </span>
  );
}
