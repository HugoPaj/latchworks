// Accessible modal dialog primitive: role="dialog", aria-modal="true", Tab focus trap,
// Escape-to-close, and focus restoration to the previously focused element on unmount.

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Icon } from "./Icon.tsx";
import { closePopoutWindow, openPopoutWindow, PopoutPortal } from "./PopoutWindow.tsx";
import { actions } from "../store.ts";

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

function focusableInside(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getClientRects().length > 0 && !el.closest("[aria-hidden='true']"),
  );
}

export interface DialogProps {
  /** Heading shown in `.dialog-head`; omit when rendering custom header markup or `bare`. */
  title?: string;
  /** Accessible name (`aria-label`); defaults to `title`. */
  ariaLabel?: string;
  wide?: boolean;
  className?: string;
  scrimClassName?: string;
  /** Renders only the dialog surface (e.g. full-screen `.cmp`) without `.scrim` / `.dialog`. */
  bare?: boolean;
  /** Clicking the backdrop calls `onClose`; defaults to true when `onClose` is given. */
  closeOnBackdrop?: boolean;
  /** Modeless floating tool window: no backdrop blur or click-blocking scrim, draggable, and pop-out capable. */
  floating?: boolean;
  /** Window name used when popped out to a separate OS window. */
  windowName?: string;
  onClose?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

export function Dialog({
  title,
  ariaLabel,
  wide,
  className,
  scrimClassName,
  bare,
  closeOnBackdrop = true,
  floating = false,
  windowName,
  onClose,
  onKeyDown,
  children,
}: DialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [popoutWin, setPopoutWin] = useState<Window | null>(null);
  const popoutRef = useRef<Window | null>(null);
  popoutRef.current = popoutWin;
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } | null>(null);

  useEffect(() => () => closePopoutWindow(popoutRef.current), []);

  const handlePopoutClose = useCallback(() => {
    setPopoutWin(null);
    onClose?.();
  }, [onClose]);

  const handlePopoutDock = useCallback(() => {
    setPopoutWin(null);
  }, []);

  const popOut = () => {
    const rect = dialogRef.current?.getBoundingClientRect();
    const w = openPopoutWindow({
      name: windowName ?? `lw-${(title ?? "tool").toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      title: title ?? ariaLabel ?? "Tool",
      width: Math.round(rect ? rect.width + 24 : wide ? 860 : 520),
      height: Math.round(rect ? Math.max(440, rect.height + 48) : 640),
    });
    if (!w) {
      actions.toast("Allow pop-ups to open this panel in a separate window.");
      return;
    }
    setPopoutWin(w);
  };

  useEffect(() => {
    if (floating || popoutWin) return;
    const prev = document.activeElement as HTMLElement | null;
    const node = dialogRef.current;
    if (node && (!document.activeElement || !node.contains(document.activeElement))) {
      const first = focusableInside(node)[0];
      (first ?? node).focus({ preventScroll: true });
    }
    return () => {
      if (prev && typeof prev.focus === "function" && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [floating, popoutWin]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.key === "Escape" && onClose) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (!floating && e.key === "Tab") {
      const node = dialogRef.current;
      if (!node) return;
      const items = focusableInside(node);
      if (!items.length) {
        e.preventDefault();
        node.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (active === first || !active || !node.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !active || !node.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const isHeadInteractive = (target: EventTarget | null) =>
    target instanceof HTMLElement && !!target.closest("button, input, select, textarea, a, [role='button']");

  const onHeadPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isHeadInteractive(e.target)) return;
    const head = e.currentTarget.getBoundingClientRect();
    const baseLeft = head.left - offset.x;
    const baseRight = head.right - offset.x;
    const baseTop = head.top - offset.y;
    const baseBottom = head.bottom - offset.y;
    const rawMinX = -baseRight + 64;
    const rawMaxX = window.innerWidth - baseLeft - 64;
    const rawMinY = -baseTop + 8;
    const rawMaxY = window.innerHeight - baseBottom - 8;
    const minX = rawMinX <= rawMaxX ? rawMinX : 0;
    const maxX = rawMinX <= rawMaxX ? rawMaxX : 0;
    const minY = rawMinY <= rawMaxY ? rawMinY : 0;
    const maxY = rawMinY <= rawMaxY ? rawMaxY : 0;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
      minX,
      maxX,
      minY,
      maxY,
    };
    setDragging(true);
  };

  const onHeadPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    setOffset({
      x: Math.min(d.maxX, Math.max(d.minX, d.origX + (e.clientX - d.startX))),
      y: Math.min(d.maxY, Math.max(d.minY, d.origY + (e.clientY - d.startY))),
    });
  };

  const onHeadPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || e.pointerId !== dragRef.current.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  };

  if (popoutWin) {
    return (
      <PopoutPortal win={popoutWin} title={title ?? ariaLabel ?? "Tool"} onDock={handlePopoutDock} onClose={handlePopoutClose}>
        {children}
      </PopoutPortal>
    );
  }

  const canDrag = floating && !bare && !!title;
  const panel = (
    <div
      ref={dialogRef}
      className={bare ? className : `dialog${wide ? " wide" : ""}${floating ? " floating" : ""}${className ? ` ${className}` : ""}`}
      role="dialog"
      aria-modal={floating ? undefined : "true"}
      aria-label={ariaLabel ?? title}
      tabIndex={-1}
      style={canDrag && (offset.x !== 0 || offset.y !== 0) ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
      onKeyDown={handleKeyDown}
    >
      {!bare && title && (
        <div
          className={`dialog-head${canDrag ? ` draggable${dragging ? " dragging" : ""}` : ""}`}
          onPointerDown={canDrag ? onHeadPointerDown : undefined}
          onPointerMove={canDrag ? onHeadPointerMove : undefined}
          onPointerUp={canDrag ? onHeadPointerEnd : undefined}
          onPointerCancel={canDrag ? onHeadPointerEnd : undefined}
          onDoubleClick={canDrag ? (e) => !isHeadInteractive(e.target) && setOffset({ x: 0, y: 0 }) : undefined}
        >
          <h2>{title}</h2>
          <div className="dialog-head-actions">
            {floating && (
              <button className="icon small" onClick={popOut} title="Open in separate window" aria-label="Open in separate window">
                <Icon name="popout" size={13} />
              </button>
            )}
            {onClose && (
              <button className="x" onClick={onClose} aria-label="Close">
                ×
              </button>
            )}
          </div>
        </div>
      )}
      {children}
    </div>
  );

  if (bare) return panel;

  if (floating) {
    return (
      <div className={`float-layer${scrimClassName ? ` ${scrimClassName}` : ""}`}>
        {panel}
      </div>
    );
  }

  return (
    <div
      className={`scrim${scrimClassName ? ` ${scrimClassName}` : ""}`}
      onMouseDown={onClose && closeOnBackdrop ? (e) => e.target === e.currentTarget && onClose() : undefined}
    >
      {panel}
    </div>
  );
}
