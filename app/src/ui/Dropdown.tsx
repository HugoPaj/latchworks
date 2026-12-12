// A button that opens a small menu below it. Closes on outside click, Escape or choosing.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Tooltip } from "./Tooltip.tsx";

export function Dropdown(props: {
  button: ReactNode;
  className?: string;
  title?: string;
  ariaLabel?: string;
  footerItems?: string[];
  tip?: { title: string; hint?: string; keys?: string; note?: string; side?: "bottom" | "top" | "left" };
  align?: "left" | "right";
  tutId?: string;
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const win = ref.current?.ownerDocument.defaultView ?? window;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    win.addEventListener("pointerdown", away);
    win.addEventListener("keydown", key);
    return () => {
      win.removeEventListener("pointerdown", away);
      win.removeEventListener("keydown", key);
    };
  }, [open]);
  // A menu that would run past the edge of the window is moved back inside it; one taller
  // than the room below its button scrolls.
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    const win = el.ownerDocument.defaultView ?? window;
    const fit = () => {
      el.style.marginLeft = "";
      el.style.maxHeight = "";
      const r = el.getBoundingClientRect();
      const edge = 8;
      const over = r.right - (win.innerWidth - edge);
      const dx = over > 0 ? -Math.min(over, Math.max(0, r.left - edge)) : r.left < edge ? edge - r.left : 0;
      if (dx) el.style.marginLeft = `${dx}px`;
      if (r.bottom > win.innerHeight - edge) {
        el.style.maxHeight = `${Math.max(120, win.innerHeight - edge - r.top)}px`;
        el.style.overflowY = "auto";
      }
    };
    fit();
    // Inside a scrolling panel the menu may open below the fold: bring it into view. Only a
    // container the user can scroll moves (scrollIntoView would also shift an overflow-hidden
    // one, such as a dock pane, and leave a gap under its content).
    revealInScroller(el, win);
    win.addEventListener("resize", fit);
    return () => win.removeEventListener("resize", fit);
  }, [open]);
  const btn = (
    <button
      className={`${props.className ?? ""}${open ? " open" : ""}`}
      title={props.tip ? undefined : props.title}
      aria-label={props.ariaLabel}
      data-tut-id={props.tutId}
      data-footer-items={props.footerItems?.join(" ")}
      aria-haspopup="menu"
      aria-expanded={open}
      disabled={props.disabled}
      onClick={() => setOpen(!open)}
    >
      {props.button}
    </button>
  );
  return (
    <span className="menu-wrap" ref={ref}>
      {props.tip ? <Tooltip {...props.tip} disabled={open}>{btn}</Tooltip> : btn}
      {open && <div ref={menu} className={`menu${props.align === "right" ? " right" : ""}`} role="menu">{props.children(() => setOpen(false))}</div>}
    </span>
  );
}

/** Scrolls the nearest scrollable ancestor (overflow auto or scroll) just enough to show `el`. */
function revealInScroller(el: HTMLElement, win: Window) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = win.getComputedStyle(p).overflowY;
    if ((oy !== "auto" && oy !== "scroll") || p.scrollHeight <= p.clientHeight) continue;
    const r = el.getBoundingClientRect(), c = p.getBoundingClientRect();
    if (r.bottom > c.bottom) p.scrollTop += Math.min(r.bottom - c.bottom, r.top - c.top);
    else if (r.top < c.top) p.scrollTop -= c.top - r.top;
    return;
  }
}
