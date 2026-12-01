// Accessible modal dialog primitive: role="dialog", aria-modal="true", Tab focus trap,
// Escape-to-close, and focus restoration to the previously focused element on unmount.

import { useEffect, useRef, type KeyboardEvent, type ReactNode } from "react";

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
  onClose,
  onKeyDown,
  children,
}: DialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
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
  }, []);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.key === "Escape" && onClose) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "Tab") {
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

  const panel = (
    <div
      ref={dialogRef}
      className={bare ? className : `dialog${wide ? " wide" : ""}${className ? ` ${className}` : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel ?? title}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {!bare && title && (
        <div className="dialog-head">
          <h2>{title}</h2>
          {onClose && (
            <button className="x" onClick={onClose} aria-label="Close">
              ×
            </button>
          )}
        </div>
      )}
      {children}
    </div>
  );

  if (bare) return panel;

  return (
    <div
      className={`scrim${scrimClassName ? ` ${scrimClassName}` : ""}`}
      onMouseDown={onClose && closeOnBackdrop ? (e) => e.target === e.currentTarget && onClose() : undefined}
    >
      {panel}
    </div>
  );
}
