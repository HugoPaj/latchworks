// Draws the other people of a live session on the sheet: an outline around what each has
// selected, and their pointer with their name, in their own colour.

import { partBox, type Env } from "../../../core/model/symbols.ts";
import type { Cell } from "../../../core/model/types.ts";
import { useCollab } from "./session.ts";

const DOING: Record<string, string> = { wire: "wiring", place: "placing", probe: "probing" };

/** `ctx` is set up in sheet coordinates; `zoom` is screen pixels per sheet unit. */
export function drawPresence(ctx: CanvasRenderingContext2D, cell: Cell, env: Env, cellId: string, zoom: number) {
  const peers = useCollab.getState().peers;
  if (peers.length === 0) return;
  const px = 1 / zoom;
  for (const peer of peers) {
    if (peer.cell !== cellId) continue;
    ctx.strokeStyle = peer.color;
    ctx.fillStyle = peer.color;

    // Selection: a dashed frame around parts, a soft underlay on wires.
    if (peer.selection.parts.length || peer.selection.wires.length) {
      const parts = new Set(peer.selection.parts);
      const wires = new Set(peer.selection.wires);
      ctx.lineWidth = 1.2 * px;
      ctx.setLineDash([4 * px, 3 * px]);
      let labelled = false;
      for (const part of cell.parts) {
        if (!parts.has(part.id)) continue;
        const b = partBox(part, env);
        ctx.strokeRect(b.x1 - 4, b.y1 - 4, b.x2 - b.x1 + 8, b.y2 - b.y1 + 8);
        if (!labelled) {
          labelled = true;
          ctx.setLineDash([]);
          tag(ctx, peer.name, b.x1 - 4, b.y1 - 4 - 15 * px, px, peer.color);
          ctx.setLineDash([4 * px, 3 * px]);
          ctx.strokeStyle = peer.color;
        }
      }
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      for (const w of cell.wires) {
        if (!wires.has(w.id)) continue;
        ctx.beginPath();
        ctx.moveTo(w.x1, w.y1);
        ctx.lineTo(w.x2, w.y2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // Pointer: an arrow of constant screen size, with the name beside it.
    if (peer.pointer) {
      const { x, y } = peer.pointer;
      ctx.fillStyle = peer.color;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x, y + 15 * px);
      ctx.lineTo(x + 4 * px, y + 11.5 * px);
      ctx.lineTo(x + 10.5 * px, y + 11 * px);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1 * px;
      ctx.lineJoin = "round";
      ctx.stroke();
      const doing = DOING[peer.tool];
      tag(ctx, doing ? `${peer.name} · ${doing}` : peer.name, x + 11 * px, y + 14 * px, px, peer.color);
    }
  }
}

function tag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, px: number, color: string) {
  ctx.font = `600 ${10.5 * px}px Inter, system-ui, sans-serif`;
  const w = ctx.measureText(text).width + 10 * px;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(x, y, w, 15 * px, 4 * px);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 5 * px, y + 7.5 * px + 0.5 * px);
}
