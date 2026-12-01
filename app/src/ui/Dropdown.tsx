// A button that opens a small menu below it. Closes on outside click, Escape or choosing.

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function Dropdown(props: { button: ReactNode; className?: string; title?: string; align?: "left" | "right"; tutId?: string; disabled?: boolean; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  // A menu that would run past the edge of the window is moved back inside it; one taller
  // than the room below its button scrolls.
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    const fit = () => {
      el.style.marginLeft = "";
      el.style.maxHeight = "";
      const r = el.getBoundingClientRect();
      const edge = 8;
      const over = r.right - (window.innerWidth - edge);
      const dx = over > 0 ? -Math.min(over, Math.max(0, r.left - edge)) : r.left < edge ? edge - r.left : 0;
      if (dx) el.style.marginLeft = `${dx}px`;
      if (r.bottom > window.innerHeight - edge) {
        el.style.maxHeight = `${Math.max(120, window.innerHeight - edge - r.top)}px`;
        el.style.overflowY = "auto";
      }
    };
    fit();
    // Inside a scrolling panel the menu may open below the fold: bring it into view.
    el.scrollIntoView({ block: "nearest" });
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  return (
    <span className="menu-wrap" ref={ref}>
      <button className={`${props.className ?? ""}${open ? " open" : ""}`} title={props.title} data-tut-id={props.tutId} aria-haspopup="menu" aria-expanded={open} disabled={props.disabled} onClick={() => setOpen(!open)}>
        {props.button}
      </button>
      {open && <div ref={menu} className={`menu${props.align === "right" ? " right" : ""}`} role="menu">{props.children(() => setOpen(false))}</div>}
    </span>
  );
}
