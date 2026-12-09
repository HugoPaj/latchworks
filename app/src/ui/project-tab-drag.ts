// Pure geometry of dragging a project tab (ui/ProjectTabBar.tsx): where it lands along the strip,
// and when it has been pulled far enough out to open in a window of its own.

/** How far above or below the strip a tab is pulled before letting go opens it in a new window. */
export const TEAR_OFF_PX = 38;

/** Where the dragged tab would go among the others: how many of their centres lie left of x. */
export function insertionIndex(centers: readonly number[], x: number): number {
  return centers.filter((c) => c < x).length;
}

/** Whether a drag at (x, y) has left the strip far enough (or the window) to tear the tab off. */
export function isTearOff(p: { x: number; y: number }, strip: { top: number; bottom: number }, view: { width: number; height: number }): boolean {
  if (p.x < 0 || p.y < 0 || p.x >= view.width || p.y >= view.height) return true;
  return p.y > strip.bottom + TEAR_OFF_PX || p.y < strip.top - TEAR_OFF_PX;
}
