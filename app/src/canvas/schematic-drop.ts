// Dragging a cell from the browser onto the schematic. The drag follows the pointer itself rather
// than HTML drag and drop, which the desktop window's file drop handler takes over on Windows.

import { canUseAsBlock } from "../../../core/model/edit.ts";
import { cellPorts, type Env } from "../../../core/model/symbols.ts";
import type { Cell, Part } from "../../../core/model/types.ts";

/** Why `cell` cannot be dropped into `host`, or null when it can. */
export function cellDropProblem(host: Cell, cell: Cell, env: Env): string | null {
  if (cell.id === host.id) return `${cell.name} cannot be placed inside itself`;
  if (cellPorts(cell).length === 0) return `${cell.name} has no pins: add pins to its schematic, layout or a view first`;
  if (!canUseAsBlock(host, cell, env)) return `${cell.name} already contains ${host.name}`;
  return null;
}

/** The part a cell is placed as. */
export const cellBlockProto = (cellId: string): Omit<Part, "id" | "name" | "x" | "y"> => ({ kind: "block", cell: cellId, rot: 0, flip: false });

/** How far the pointer moves before a press on a row becomes a drag, in pixels. */
export const DRAG_THRESHOLD = 4;

/** The schematic canvas, while it is shown: where a dragged cell lands. */
export interface CellDropTarget {
  /** The pointer is at a viewport point: true when it is over the sheet (the target shows the block there). */
  over(cellId: string, clientX: number, clientY: number): { inside: boolean; problem: string | null };
  /** The pointer left the sheet or the drag ended elsewhere. */
  leave(): void;
  /** Places the cell at a viewport point over the sheet. */
  drop(cellId: string, clientX: number, clientY: number): void;
}

let target: CellDropTarget | null = null;

/** The canvas registers itself; the returned function unregisters it. */
export function registerCellDropTarget(t: CellDropTarget): () => void {
  target = t;
  return () => {
    if (target === t) target = null;
  };
}

/**
 * Starts tracking a press on a cell row. Past `DRAG_THRESHOLD` it is a drag: the block floats over
 * the schematic and is placed where the button is let go; the click that would open the cell is
 * swallowed. `refused` is told why a drop over the sheet could not be placed.
 */
export function pressCellRow(
  e: { button: number; clientX: number; clientY: number; pointerId: number; view?: unknown },
  cellId: string,
  refused: (why: string) => void,
) {
  if (e.button !== 0 || (e.view && e.view !== window)) return;
  const x0 = e.clientX;
  const y0 = e.clientY;
  let dragging = false;
  let cancelled = false;
  let problem: string | null = null;
  let inside = false;
  const prevCursor = document.body.style.cursor;
  const unbindAll = () => {
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", end, true);
    window.removeEventListener("pointercancel", end, true);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", onBlur);
    document.body.style.cursor = prevCursor;
  };
  const abort = () => {
    unbindAll();
    if (dragging && !cancelled) target?.leave();
    cancelled = true;
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    if (ev.pointerType === "mouse" && (ev.buttons & 1) === 0) {
      abort();
      return;
    }
    if (!dragging && Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_THRESHOLD) return;
    dragging = true;
    const r = target?.over(cellId, ev.clientX, ev.clientY) ?? { inside: false, problem: null };
    inside = r.inside;
    problem = r.problem;
    document.body.style.cursor = inside && problem ? "not-allowed" : inside ? "copy" : "grabbing";
  };
  const end = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    unbindAll();
    if (!dragging) return;
    // The release ends a drag, not a click on whatever is under it.
    const swallow = (c: MouseEvent) => (c.stopPropagation(), c.preventDefault());
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    if (cancelled) return;
    if (ev.type === "pointerup" && inside && !problem) target?.drop(cellId, ev.clientX, ev.clientY);
    else {
      target?.leave();
      if (ev.type === "pointerup" && inside && problem) refused(problem);
    }
  };
  const key = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || !dragging || cancelled) return;
    ev.stopPropagation();
    cancelled = true;
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("keydown", key, true);
    document.body.style.cursor = prevCursor;
    target?.leave();
  };
  const onBlur = () => abort();
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", end, true);
  window.addEventListener("pointercancel", end, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", onBlur);
}
