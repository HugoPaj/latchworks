// The app's own drop-down: a button showing the current choice and a list that opens beside
// it. Written to be used exactly like <Select>: value, onChange(e.target.value) and
// <option>/<optgroup> children. The list is drawn on top of everything, so it is never
// cut off by a scrolling panel or a dialog, and it looks the same on every operating system.

import { Children, Fragment, isValidElement, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface Item { value: string; label: ReactNode; text: string; disabled: boolean; group?: string }

const textOf = (n: ReactNode): string => (n == null || typeof n === "boolean" ? "" : typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(textOf).join("") : isValidElement<{ children?: ReactNode }>(n) ? textOf(n.props.children) : "");

/** Reads <option> and <optgroup> children into a flat list. */
function itemsOf(children: ReactNode, group?: string): Item[] {
  const out: Item[] = [];
  for (const child of Children.toArray(children)) {
    if (!isValidElement<{ children?: ReactNode; value?: string | number; disabled?: boolean; label?: string }>(child)) continue;
    if (child.type === Fragment) out.push(...itemsOf(child.props.children, group));
    else if (child.type === "optgroup") out.push(...itemsOf(child.props.children, child.props.label));
    else if (child.type === "option") {
      const text = textOf(child.props.children);
      out.push({ value: String(child.props.value ?? text), label: child.props.children, text, disabled: !!child.props.disabled, ...(group ? { group } : {}) });
    }
  }
  return out;
}

export interface SelectChange { target: { value: string }; currentTarget: { value: string } }

export function Select(props: {
  value: string | number;
  onChange: (e: SelectChange) => void;
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  title?: string;
  id?: string;
  style?: CSSProperties;
  "aria-label"?: string;
  [data: `data-${string}`]: string | undefined;
}) {
  const { value, onChange, children, className, ...rest } = props;
  const items = itemsOf(children);
  const current = items.findIndex((o) => o.value === String(value));
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });

  const show = () => {
    if (props.disabled || !items.length) return;
    setActive(current >= 0 ? current : items.findIndex((o) => !o.disabled));
    setOpen(true);
  };
  const close = () => {
    setOpen(false);
    setPlace(null);
  };
  const choose = (k: number) => {
    const o = items[k];
    if (!o || o.disabled) return;
    close();
    button.current?.focus();
    if (o.value !== String(value)) onChange({ target: { value: o.value }, currentTarget: { value: o.value } });
  };
  /** The next choice that can be picked, going up or down from one. */
  const step = (from: number, by: 1 | -1) => {
    for (let k = from + by; k >= 0 && k < items.length; k += by) if (!items[k].disabled) return k;
    return from;
  };

  // Below the button when there is room, above it otherwise; never off the window.
  const position = () => {
    if (!button.current || !list.current) return;
    const win = button.current.ownerDocument.defaultView ?? window;
    const b = button.current.getBoundingClientRect();
    // The button was scrolled out of sight: there is nothing left to hang the list on.
    if (b.bottom < 0 || b.top > win.innerHeight) return close();
    const edge = 8;
    const wanted = Math.min(list.current.scrollHeight + 2, 340);
    const below = win.innerHeight - b.bottom - edge - 4;
    const above = b.top - edge - 4;
    const up = below < Math.min(wanted, 160) && above > below;
    const height = Math.max(80, Math.min(wanted, up ? above : below));
    const width = Math.max(b.width, Math.min(list.current.scrollWidth + 2, win.innerWidth - 2 * edge));
    setPlace({
      left: Math.max(edge, Math.min(b.left, win.innerWidth - edge - width)),
      top: up ? b.top - 4 - height : b.bottom + 4,
      minWidth: b.width,
      maxWidth: win.innerWidth - 2 * edge,
      maxHeight: height,
    });
  };
  useLayoutEffect(() => {
    if (open) position();
  }, [open, items.length]);

  useEffect(() => {
    if (!open) return;
    const win = button.current?.ownerDocument.defaultView ?? window;
    const away = (e: PointerEvent) => !button.current?.contains(e.target as Node) && !list.current?.contains(e.target as Node) && close();
    // The list follows its button when the panel or dialog behind it scrolls.
    const moved = (e: Event) => !(e.target instanceof Node && list.current?.contains(e.target)) && position();
    win.addEventListener("pointerdown", away, true);
    win.addEventListener("scroll", moved, true);
    win.addEventListener("resize", close);
    win.addEventListener("blur", close);
    return () => {
      win.removeEventListener("pointerdown", away, true);
      win.removeEventListener("scroll", moved, true);
      win.removeEventListener("resize", close);
      win.removeEventListener("blur", close);
    };
  }, [open]);

  useEffect(() => {
    if (open && place) list.current?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }, [open, active, place !== null]);

  const onKey = (e: React.KeyboardEvent) => {
    const k = e.key;
    if (!open) {
      if (k === "ArrowDown" || k === "ArrowUp" || k === "Enter" || k === " ") {
        e.preventDefault();
        show();
      }
      return;
    }
    // While the list is open the keys belong to it, not to the dialog or the canvas behind.
    e.stopPropagation();
    if (k === "Escape" || k === "Tab") {
      if (k === "Escape") e.preventDefault();
      close();
    } else if (k === "ArrowDown" || k === "ArrowUp") {
      e.preventDefault();
      setActive((a) => step(a, k === "ArrowDown" ? 1 : -1));
    } else if (k === "Home" || k === "End") {
      e.preventDefault();
      setActive(k === "Home" ? step(-1, 1) : step(items.length, -1));
    } else if (k === "Enter" || k === " ") {
      e.preventDefault();
      choose(active);
    } else if (k.length === 1) {
      // Typing jumps to the first choice that starts with what was typed.
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + k.toLowerCase(), at: now };
      const hit = items.findIndex((o) => !o.disabled && o.text.toLowerCase().startsWith(typed.current.text));
      if (hit >= 0) setActive(hit);
    }
  };

  return (
    <>
      <button
        {...rest}
        ref={button}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        data-value={String(value)}
        className={`select${className ? ` ${className}` : ""}${open ? " open" : ""}`}
        onClick={() => (open ? close() : show())}
        onKeyDown={onKey}
      >
        <span className="select-value">{current >= 0 ? items[current].label : " "}</span>
      </button>
      {open && createPortal(
        <div ref={list} className="select-menu" role="listbox" style={place ?? { visibility: "hidden", left: 0, top: 0 }} onMouseDown={(e) => e.preventDefault()}>
          {items.map((o, k) => (
            <Fragment key={`${o.value}-${k}`}>
              {o.group && o.group !== items[k - 1]?.group && <div className="select-group">{o.group}</div>}
              <div
                role="option"
                aria-selected={k === current}
                aria-disabled={o.disabled}
                data-value={o.value}
                data-group={o.group}
                className={`select-option${k === active ? " active" : ""}${k === current ? " on" : ""}${o.disabled ? " disabled" : ""}${o.group ? " grouped" : ""}`}
                onMouseMove={() => !o.disabled && k !== active && setActive(k)}
                onClick={() => choose(k)}
              >
                <span className="select-check">{k === current ? "✓" : ""}</span>
                {o.label}
              </div>
            </Fragment>
          ))}
        </div>,
        button.current?.ownerDocument.body ?? document.body,
      )}
    </>
  );
}
