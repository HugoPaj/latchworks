// Zoom to box: the view that fits a dragged rectangle of the drawing into the canvas. Pure, so
// the schematic canvas and the unit tests share it (the layout canvas has `zoomBoxView`).

export interface WorldBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** The box with its corners ordered, from two corners dragged in any direction. */
export function boxFromCorners(a: { x: number; y: number }, b: { x: number; y: number }): WorldBox {
  return { x1: Math.min(a.x, b.x), y1: Math.min(a.y, b.y), x2: Math.max(a.x, b.x), y2: Math.max(a.y, b.y) };
}

/**
 * The schematic view (`world = view.x + screen / view.zoom`) that shows `box` centred and as
 * large as fits a canvas of `cw` x `ch` pixels with `margin` pixels around it, clamped to the
 * canvas's zoom limits. Null when the box is under `minPx` screen pixels across at `zoomNow`
 * (a click, not a drag).
 */
export function schematicViewForBox(
  box: WorldBox,
  cw: number,
  ch: number,
  opts: { zoomNow?: number; minZoom?: number; maxZoom?: number; margin?: number; minPx?: number } = {},
): { x: number; y: number; zoom: number } | null {
  const { zoomNow = 1, minZoom = 0.3, maxZoom = 5, margin = 16, minPx = 6 } = opts;
  const bw = box.x2 - box.x1;
  const bh = box.y2 - box.y1;
  if (Math.max(bw, bh) * zoomNow < minPx || cw <= 0 || ch <= 0) return null;
  const fit = Math.min((cw - 2 * margin) / Math.max(bw, 1e-9), (ch - 2 * margin) / Math.max(bh, 1e-9));
  const zoom = Math.max(minZoom, Math.min(maxZoom, Number.isFinite(fit) && fit > 0 ? fit : zoomNow));
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  return { x: cx - cw / 2 / zoom, y: cy - ch / 2 / zoom, zoom };
}
