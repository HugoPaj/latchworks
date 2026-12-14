// Layout intent on the sheet: a small tag beside each device in a matched group ("MG1", with
// the group's A or B swatch) or a symmetric pair (a mirror glyph and the partner, "M2"), and under
// each net with a rule ("2 µm · shield gnd"). Dots when zoomed out, nothing far out. A click on one selects its group,
// pair or net. Placement and hit-testing are pure (model/schematic-constraints.ts).

import type { Connectivity } from "../../../core/model/connectivity.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell } from "../../../core/model/types.ts";
import { BADGE_FONT_PX, BADGE_METRICS, constraintBadges, layoutBadges, type BadgeRect, type ConstraintBadge } from "../model/schematic-constraints.ts";

let cache: { cell: Cell; conn: Connectivity; badges: ConstraintBadge[] } | null = null;

/** The open cell's badges (recomputed only when the cell or its nets change). */
export function badgesOf(cell: Cell, env: Env, conn: Connectivity): ConstraintBadge[] {
  if (!cell.layoutConstraints?.length) return [];
  if (!cache || cache.cell !== cell || cache.conn !== conn) cache = { cell, conn, badges: constraintBadges(cell, env, conn) };
  return cache.badges;
}

/** The rectangles last drawn, for the click that follows. */
let drawn: { rects: BadgeRect[]; zoom: number } = { rects: [], zoom: 1 };
export const drawnBadges = () => drawn;

const FONT = `550 ${BADGE_FONT_PX}px Inter, system-ui, sans-serif`;

interface Tokens {
  panel: string;
  line: string;
  ink: string;
  select: string;
  a: string;
  b: string;
}
let tokens: { theme: string; t: Tokens } | null = null;
function readTokens(): Tokens {
  // The theme chosen, or the system's when it follows the system.
  const theme = `${document.documentElement.dataset.theme ?? ""}:${typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches}`;
  if (tokens && tokens.theme === theme) return tokens.t;
  const s = getComputedStyle(document.documentElement);
  const v = (n: string) => s.getPropertyValue(n).trim();
  const t = { panel: v("--panel"), line: v("--line-strong"), ink: v("--ink-dim"), select: v("--sheet-select"), a: v("--match-a"), b: v("--match-b") };
  tokens = { theme, t };
  return t;
}

/** Draws the badges in sheet coordinates (the context carries the view transform). */
export function drawConstraintBadges(ctx: CanvasRenderingContext2D, badges: ConstraintBadge[], zoom: number, selected: { parts: string[]; wires: string[] }) {
  if (!badges.length) {
    drawn = { rects: [], zoom };
    return;
  }
  ctx.save();
  ctx.font = FONT;
  // Text widths in screen pixels: the font is set in sheet units below, so measure at zoom 1.
  const rects = layoutBadges(badges, zoom, (text) => ctx.measureText(text).width);
  drawn = { rects, zoom };
  if (!rects.length) return ctx.restore();
  const t = readTokens();
  const px = 1 / zoom;
  const sel = new Set(selected.parts);
  const selW = new Set(selected.wires);
  const isOn = (b: ConstraintBadge) => (b.parts.length ? b.parts.every((p) => sel.has(p)) : b.wires.length > 0 && b.wires.every((w) => selW.has(w)));
  ctx.font = `550 ${BADGE_FONT_PX * px}px Inter, system-ui, sans-serif`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (const r of rects) {
    const b = r.badge;
    const on = isOn(b);
    if (r.dot) {
      ctx.beginPath();
      ctx.arc((r.x1 + r.x2) / 2, (r.y1 + r.y2) / 2, (r.x2 - r.x1) / 2, 0, Math.PI * 2);
      ctx.fillStyle = b.tone === "a" ? t.a : b.tone === "b" ? t.b : on ? t.select : t.ink;
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.roundRect(r.x1, r.y1, r.x2 - r.x1, r.y2 - r.y1, 4 * px);
    ctx.fillStyle = t.panel;
    ctx.fill();
    ctx.lineWidth = px;
    ctx.strokeStyle = on ? t.select : t.line;
    ctx.stroke();
    let x = r.x1 + BADGE_METRICS.pad * px;
    const mid = (r.y1 + r.y2) / 2;
    if (b.tone === "a" || b.tone === "b") {
      const s = BADGE_METRICS.swatch * px;
      ctx.fillStyle = b.tone === "a" ? t.a : t.b;
      ctx.beginPath();
      ctx.roundRect(x, mid - s / 2, s, s, 1.5 * px);
      ctx.fill();
      x += s + 3 * px;
    } else if (b.tone === "mirror") {
      // Two halves facing an axis, as the Mirror icon draws them.
      const s = BADGE_METRICS.swatch * px;
      const h = s / 2;
      ctx.fillStyle = on ? t.select : t.ink;
      ctx.beginPath();
      ctx.moveTo(x, mid - h);
      ctx.lineTo(x + h - 0.6 * px, mid);
      ctx.lineTo(x, mid + h);
      ctx.moveTo(x + s, mid - h);
      ctx.lineTo(x + h + 0.6 * px, mid);
      ctx.lineTo(x + s, mid + h);
      ctx.fill();
      x += s + 3 * px;
    }
    ctx.fillStyle = on ? t.select : t.ink;
    ctx.fillText(b.label, x, mid + 0.5 * px);
  }
  ctx.restore();
}
