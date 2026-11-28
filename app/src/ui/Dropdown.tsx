// A button that opens a small menu below it. Closes on outside click, Escape or choosing.

import { useEffect, useRef, useState, type ReactNode } from "react";

export function Dropdown(props: { button: ReactNode; className?: string; title?: string; align?: "left" | "right"; tutId?: string; children: (close: () => void) => ReactNode }) {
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
  return (
    <span className="menu-wrap" ref={ref}>
      <button className={`${props.className ?? ""}${open ? " open" : ""}`} title={props.title} data-tut-id={props.tutId} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {props.button}
      </button>
      {open && <div className={`menu${props.align === "right" ? " right" : ""}`} role="menu">{props.children(() => setOpen(false))}</div>}
    </span>
  );
}
