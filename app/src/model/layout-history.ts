// The layout editor's undo history, bounded twice: at most `maxSteps` undo (and redo) steps per
// cell, and at most `maxShapes` shapes kept across every cell's stacks, so 50 snapshots of a
// filled chip with 100 000 shapes cannot hold gigabytes. When over the budget, the steps least
// likely to be wanted go first: the redo steps of other cells, then their oldest undo steps, then
// the open cell's furthest redo steps, then its oldest undo steps. The open cell always keeps its
// most recent undo step and its nearest redo step, so Undo (and Redo right after it) never stops
// working, however large one snapshot is.
// Pure: layout-store.ts applies it on every edit, undo and redo.

import type { LayoutCell } from "../../../core/layout.ts";

export interface LayoutHistoryLimits {
  /** Undo (and redo) steps kept per cell. */
  maxSteps: number;
  /** Shapes kept across every cell's undo and redo stacks (see `layoutHistoryCost`). */
  maxShapes: number;
}

export const LAYOUT_HISTORY_LIMITS: LayoutHistoryLimits = { maxSteps: 50, maxShapes: 2_000_000 };

/** Per cell id, oldest first for `past` and nearest first for `future` (as layout-store.ts keeps them). */
export interface LayoutHistory {
  past: Record<string, LayoutCell[]>;
  future: Record<string, LayoutCell[]>;
}

/** What one layout holds itself: its shapes, devices, pins, labels and placements (at least 1). */
export function ownHistoryCost(layout: LayoutCell): number {
  return Math.max(1, layout.shapes.length + layout.devices.length + layout.pins.length + layout.labels.length + (layout.refs?.length ?? 0));
}

/** The placed sub-cell definitions a layout carries, each once, however deep or often placed. */
function libraryCells(layout: LayoutCell, out = new Set<LayoutCell>()): Set<LayoutCell> {
  for (const c of Object.values(layout.library ?? {})) {
    if (out.has(c)) continue;
    out.add(c);
    libraryCells(c, out);
  }
  return out;
}

/**
 * A snapshot's footprint in shapes: its own and those of the sub-cells it places, each sub-cell
 * definition counted once. Snapshots of one cell share their unchanged library cells, so the
 * history's total counts a library cell once however many snapshots hold it.
 */
export function layoutHistoryCost(layout: LayoutCell): number {
  let n = ownHistoryCost(layout);
  for (const c of libraryCells(layout)) n += ownHistoryCost(c);
  return n;
}

/** The shapes a whole history holds, with each shared library cell counted once. */
export function historyShapes(h: LayoutHistory): number {
  return new Tally(h).total;
}

/** Running count of a history's footprint, with a reference count per library cell. */
class Tally {
  total = 0;
  private refs = new Map<LayoutCell, number>();
  constructor(h: LayoutHistory) {
    for (const stacks of [h.past, h.future]) for (const list of Object.values(stacks)) for (const l of list) this.add(l);
  }
  add(l: LayoutCell) {
    this.total += ownHistoryCost(l);
    for (const c of libraryCells(l)) {
      const n = this.refs.get(c) ?? 0;
      if (n === 0) this.total += ownHistoryCost(c);
      this.refs.set(c, n + 1);
    }
  }
  remove(l: LayoutCell) {
    this.total -= ownHistoryCost(l);
    for (const c of libraryCells(l)) {
      const n = (this.refs.get(c) ?? 1) - 1;
      if (n === 0) {
        this.refs.delete(c);
        this.total -= ownHistoryCost(c);
      } else this.refs.set(c, n);
    }
  }
}

/**
 * Caps every stack at `maxSteps`, then drops steps until the history fits `maxShapes`, in the
 * order the module comment gives. Stacks it does not change keep their identity.
 */
export function trimLayoutHistory(h: LayoutHistory, activeId: string, limits: LayoutHistoryLimits = LAYOUT_HISTORY_LIMITS): LayoutHistory {
  const steps = Math.max(1, limits.maxSteps);
  const past: Record<string, LayoutCell[]> = { ...h.past };
  const future: Record<string, LayoutCell[]> = { ...h.future };
  for (const [id, list] of Object.entries(past)) if (list.length > steps) past[id] = list.slice(-steps);
  for (const [id, list] of Object.entries(future)) if (list.length > steps) future[id] = list.slice(0, steps);

  const tally = new Tally({ past, future });
  if (tally.total <= limits.maxShapes) return { past, future };

  const others = (stacks: Record<string, LayoutCell[]>) => Object.keys(stacks).filter((id) => id !== activeId && stacks[id].length > 0);
  // The cell whose stack holds the most goes first among other cells: the fewest steps lost for the room made.
  const biggest = (stacks: Record<string, LayoutCell[]>, ids: string[]) =>
    ids.reduce((a, b) => (stacks[b].reduce((n, l) => n + ownHistoryCost(l), 0) > stacks[a].reduce((n, l) => n + ownHistoryCost(l), 0) ? b : a));
  const dropFuture = (id: string) => {
    const list = future[id];
    tally.remove(list[list.length - 1]);
    future[id] = list.slice(0, -1);
  };
  const dropPast = (id: string) => {
    const list = past[id];
    tally.remove(list[0]);
    past[id] = list.slice(1);
  };

  for (let ids = others(future); tally.total > limits.maxShapes && ids.length; ids = others(future)) dropFuture(biggest(future, ids));
  for (let ids = others(past); tally.total > limits.maxShapes && ids.length; ids = others(past)) dropPast(biggest(past, ids));
  while (tally.total > limits.maxShapes && (future[activeId]?.length ?? 0) > 1) dropFuture(activeId);
  while (tally.total > limits.maxShapes && (past[activeId]?.length ?? 0) > 1) dropPast(activeId);
  return { past, future };
}

/** An edit on cell `id`: `prev` becomes its newest undo step, its redo steps go, and the history is trimmed. */
export function pushLayoutHistory(h: LayoutHistory, id: string, prev: LayoutCell | undefined, limits: LayoutHistoryLimits = LAYOUT_HISTORY_LIMITS): LayoutHistory {
  const past = prev ? { ...h.past, [id]: [...(h.past[id] ?? []), prev] } : h.past;
  return trimLayoutHistory({ past, future: { ...h.future, [id]: [] } }, id, limits);
}

/** Undo on cell `id`: its newest undo step becomes the layout and `cur` the nearest redo step. Null with nothing to undo. */
export function undoLayoutHistory(h: LayoutHistory, id: string, cur: LayoutCell | undefined, limits: LayoutHistoryLimits = LAYOUT_HISTORY_LIMITS): { layout: LayoutCell; history: LayoutHistory } | null {
  const stack = h.past[id] ?? [];
  if (!stack.length) return null;
  const layout = stack[stack.length - 1];
  const past = { ...h.past, [id]: stack.slice(0, -1) };
  const future = cur ? { ...h.future, [id]: [cur, ...(h.future[id] ?? [])] } : h.future;
  return { layout, history: trimLayoutHistory({ past, future }, id, limits) };
}

/** Redo on cell `id`: its nearest redo step becomes the layout and `cur` the newest undo step. Null with nothing to redo. */
export function redoLayoutHistory(h: LayoutHistory, id: string, cur: LayoutCell | undefined, limits: LayoutHistoryLimits = LAYOUT_HISTORY_LIMITS): { layout: LayoutCell; history: LayoutHistory } | null {
  const stack = h.future[id] ?? [];
  if (!stack.length) return null;
  const layout = stack[0];
  const past = cur ? { ...h.past, [id]: [...(h.past[id] ?? []), cur] } : h.past;
  const future = { ...h.future, [id]: stack.slice(1) };
  return { layout, history: trimLayoutHistory({ past, future }, id, limits) };
}
