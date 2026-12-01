// A small, static drawing of a schematic: the previews on the start page and in the
// New cell dialog. Uses the same part drawing as the sheet, fitted to the box.

import { useEffect, useRef } from "react";
import type { Pdk } from "../../../core/pdk.ts";
import { junctions } from "../../../core/model/connectivity.ts";
import { partBox } from "../../../core/model/symbols.ts";
import { drawPart, type Colors } from "../model/symbols-draw.ts";
import type { Cell, Project } from "../../../core/model/types.ts";
import { useApp } from "../store.ts";

function themeColors(): Colors & { wire: string } {
  const s = getComputedStyle(document.documentElement);
  const v = (n: string) => s.getPropertyValue(n).trim();
  return { ink: v("--ink"), dim: v("--ink-dim"), accent: v("--accent"), pin: v("--pin"), bg: v("--sheet"), good: v("--good"), wire: v("--wire") };
}

/**
 * The context as seen by the part drawing: strokes widened by `boost` so they stay about
 * a pixel wide when the sheet is shrunk, and text left out (unreadable at thumbnail size).
 */
function thumbContext(ctx: CanvasRenderingContext2D, boost: number): CanvasRenderingContext2D {
  return new Proxy(ctx, {
    get(t, p) {
      if (p === "fillText" || p === "strokeText") return () => {};
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
    set(t, p, v) {
      return Reflect.set(t, p, p === "lineWidth" ? (v as number) * boost : v, t);
    },
  });
}

export function CellThumb(props: { cell: Cell; pdk: Pdk; width?: number; height?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useApp((s) => s.theme);
  const w = props.width ?? 240;
  const h = props.height ?? 132;

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const col = themeColors();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const { cell, pdk } = props;
    const project: Project = { format: "latchworks.project/0", name: "", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    const env = { pdk, project };
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    const grow = (ax: number, ay: number, bx: number, by: number) => {
      x1 = Math.min(x1, ax, bx);
      y1 = Math.min(y1, ay, by);
      x2 = Math.max(x2, ax, bx);
      y2 = Math.max(y2, ay, by);
    };
    for (const wr of cell.wires) grow(wr.x1, wr.y1, wr.x2, wr.y2);
    for (const p of cell.parts) {
      const b = partBox(p, env);
      grow(b.x1, b.y1, b.x2, b.y2);
    }
    if (!Number.isFinite(x1)) return;
    const pad = 10;
    const k = Math.min((w - 2 * pad) / Math.max(x2 - x1, 1), (h - 2 * pad) / Math.max(y2 - y1, 1), 1.2);
    ctx.translate(w / 2 - ((x1 + x2) / 2) * k, h / 2 - ((y1 + y2) / 2) * k);
    ctx.scale(k, k);

    const boost = Math.max(1, 1.15 / (1.6 * k));
    ctx.strokeStyle = col.wire;
    ctx.lineWidth = 1.6 * boost;
    ctx.lineCap = "round";
    for (const wr of cell.wires) {
      ctx.beginPath();
      ctx.moveTo(wr.x1, wr.y1);
      ctx.lineTo(wr.x2, wr.y2);
      ctx.stroke();
    }
    ctx.fillStyle = col.wire;
    for (const j of junctions(cell)) {
      ctx.beginPath();
      ctx.arc(j.x, j.y, 2.6 * boost, 0, Math.PI * 2);
      ctx.fill();
    }
    const thin = thumbContext(ctx, boost);
    for (const p of cell.parts) drawPart(thin, p, env, col);
  }, [props.cell, props.pdk, w, h, theme]);

  return <canvas ref={ref} className="cell-thumb" style={{ width: w, height: h }} aria-hidden />;
}
