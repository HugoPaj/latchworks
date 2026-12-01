// Review comments on the sheet: a small numbered marker beside each part or net that has open
// comments (model/comments.ts). Drawn in sheet coordinates after everything else.

import type { Connectivity } from "../../../core/model/connectivity.ts";
import { partBox, type Env } from "../../../core/model/symbols.ts";
import type { Cell, Project } from "../../../core/model/types.ts";

/** Where the markers go: one per commented part or net, with its count of open threads. */
export function commentPins(project: Project, cell: Cell, env: Env, conn: Connectivity): { x: number; y: number; n: number }[] {
  const open = (project.comments ?? []).filter((c) => !c.resolved && !c.replyTo && c.anchor.cell === cell.id);
  const at = new Map<string, { x: number; y: number; n: number }>();
  for (const c of open) {
    const a = c.anchor;
    let key = "";
    let pos: { x: number; y: number } | null = null;
    if (a.kind === "part") {
      const part = cell.parts.find((p) => p.id === a.part);
      if (!part) continue;
      let b = { x2: part.x + 20, y1: part.y - 20 };
      try {
        b = partBox(part, env);
      } catch {}
      key = `p:${part.id}`;
      pos = { x: b.x2 + 4, y: b.y1 - 4 };
    } else if (a.kind === "net") {
      const net = conn.byName.get(a.net);
      const wire = net ? cell.wires.find((w) => conn.byWire.get(w.id) === net) : undefined;
      if (!wire) continue;
      key = `n:${a.net}`;
      pos = { x: (wire.x1 + wire.x2) / 2, y: (wire.y1 + wire.y2) / 2 - 8 };
    }
    if (!pos) continue;
    const had = at.get(key);
    if (had) had.n++;
    else at.set(key, { ...pos, n: 1 });
  }
  return [...at.values()];
}

export function drawCommentPins(ctx: CanvasRenderingContext2D, pins: { x: number; y: number; n: number }[], zoom: number, color: string) {
  if (!pins.length) return;
  const px = 1 / zoom;
  ctx.save();
  ctx.font = `${10 * px}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const p of pins) {
    const r = 8 * px;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(p.x - r, p.y + r);
    ctx.lineTo(p.x - r, p.y - r * 0.4);
    ctx.arc(p.x, p.y - r * 0.4, r, Math.PI, 0);
    ctx.lineTo(p.x + r, p.y + r);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.fillText(String(p.n), p.x, p.y - r * 0.1);
  }
  ctx.restore();
}
