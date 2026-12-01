// The Smith chart of the result viewer: the static chart of complex S-parameters and the hover
// marker with its impedance read-out, drawn on the viewer's two canvases.

import { variableLabel, type ResultSet } from "../model/results.ts";
import { gammaToZ, returnLossDb, smithReactanceCircle, smithResistanceCircle, vswr } from "../../../core/rf.ts";
import { traceColor } from "./colors.ts";
import { fmtValue } from "./waveview.ts";
import { FONT } from "./wave-axes.ts";

export interface SmithPoint {
  label: string;
  color: string;
  freq: number;
  re: number;
  im: number;
  px: number;
  py: number;
}

/** Renders the static Smith chart for complex S-parameters and returns hit-testable points for the overlay. */
export function drawSmithChart(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  set: ResultSet,
  vars: string[],
  colors: { sheet: string; ink: string; dim: string; grid: string; frame: string; accent: string },
): SmithPoint[] {
  c.fillStyle = colors.sheet;
  c.fillRect(0, 0, w, h);
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.max(40, Math.min(w, h) / 2 - 34);
  const toX = (re: number) => cx + re * R;
  const toY = (im: number) => cy - im * R;

  // Clip grid lines inside the unit circle |Gamma| <= 1.
  c.save();
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.clip();

  c.strokeStyle = colors.grid;
  c.lineWidth = 1;
  // Real axis
  c.beginPath();
  c.moveTo(cx - R, cy);
  c.lineTo(cx + R, cy);
  c.stroke();

  // Constant resistance circles
  for (const r of [0.2, 0.5, 1, 2, 5]) {
    const circ = smithResistanceCircle(r);
    c.beginPath();
    c.arc(toX(circ.cx), toY(circ.cy), circ.radius * R, 0, Math.PI * 2);
    c.stroke();
  }
  // Constant reactance circles
  for (const x of [0.2, 0.5, 1, 2, 5]) {
    for (const sgn of [1, -1]) {
      const circ = smithReactanceCircle(sgn * x);
      c.beginPath();
      c.arc(toX(circ.cx), toY(circ.cy), circ.radius * R, 0, Math.PI * 2);
      c.stroke();
    }
  }
  c.restore();

  // Unit circle border and reference labels
  c.strokeStyle = colors.frame;
  c.lineWidth = 1.4;
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.stroke();

  c.fillStyle = colors.dim;
  c.font = `10px ${FONT}`;
  c.textAlign = "center";
  c.textBaseline = "top";
  for (const r of [0.5, 1, 2]) {
    const g = (r - 1) / (r + 1);
    c.fillText(`${r}`, toX(g), cy + 4);
  }
  c.textAlign = "right";
  c.textBaseline = "middle";
  c.fillText("0 Ω", cx - R - 6, cy);
  c.textAlign = "left";
  c.fillText("∞", cx + R + 6, cy);
  c.textAlign = "center";
  c.textBaseline = "bottom";
  c.fillText("+j50 Ω", cx, cy - R - 4);
  c.textBaseline = "top";
  c.fillText("−j50 Ω", cx, cy + R + 4);

  // Plot every shown complex S-parameter trajectory
  const fam = set.families[0];
  const points: SmithPoint[] = [];
  if (fam) {
    vars.forEach((name, idx) => {
      const col = fam.columns.get(name);
      if (!col?.im || name === "nf" || name === "nfmin") return;
      const stroke = traceColor(idx);
      const label = variableLabel(name);
      c.strokeStyle = stroke;
      c.lineWidth = 1.8;
      c.beginPath();
      for (let i = 0; i < col.re.length; i++) {
        const px = toX(col.re[i]);
        const py = toY(col.im[i]);
        if (i === 0) c.moveTo(px, py);
        else c.lineTo(px, py);
        points.push({ label, color: stroke, freq: fam.x[i], re: col.re[i], im: col.im[i], px, py });
      }
      c.stroke();
      // Mark start (circle) and stop (square) frequency
      if (col.re.length > 0) {
        c.fillStyle = stroke;
        c.beginPath();
        c.arc(toX(col.re[0]), toY(col.im[0]), 3.5, 0, Math.PI * 2);
        c.fill();
        const last = col.re.length - 1;
        c.fillRect(toX(col.re[last]) - 3, toY(col.im[last]) - 3, 6, 6);
      }
    });
  }

  // Legend top-left
  c.font = `600 10.5px ${FONT}`;
  c.textAlign = "left";
  c.textBaseline = "top";
  let ly = 10;
  vars.forEach((name, idx) => {
    if (!fam?.columns.get(name)?.im || name === "nf" || name === "nfmin") return;
    c.fillStyle = traceColor(idx);
    c.fillText(`● ${variableLabel(name)}`, 12, ly);
    ly += 15;
  });

  return points;
}

/** Draws the Smith hover marker and impedance readout on the lightweight overlay canvas. */
export function drawSmithHover(
  c: CanvasRenderingContext2D,
  w: number,
  points: SmithPoint[],
  colors: { sheet: string; ink: string; frame: string },
  pointer: { x: number; y: number } | null,
) {
  if (!pointer || !points.length) return;
  let bestHit: SmithPoint | null = null;
  let bestDist = 18;
  for (const pt of points) {
    const dist = Math.hypot(pt.px - pointer.x, pt.py - pointer.y);
    if (dist < bestDist) {
      bestDist = dist;
      bestHit = pt;
    }
  }
  if (!bestHit) return;

  c.beginPath();
  c.arc(bestHit.px, bestHit.py, 5, 0, Math.PI * 2);
  c.fillStyle = colors.sheet;
  c.fill();
  c.strokeStyle = bestHit.color;
  c.lineWidth = 2;
  c.stroke();

  const z = gammaToZ(bestHit.re, bestHit.im, 50);
  const magDb = 20 * Math.log10(Math.max(Math.hypot(bestHit.re, bestHit.im), 1e-300));
  const ang = (Math.atan2(bestHit.im, bestHit.re) * 180) / Math.PI;
  const rl = returnLossDb(bestHit.re, bestHit.im);
  const swr = vswr(bestHit.re, bestHit.im);
  const lines = [
    `${bestHit.label} @ ${fmtValue(bestHit.freq, "Hz", 4)}`,
    `|S| = ${magDb.toFixed(2)} dB ∠ ${ang.toFixed(1)}°`,
    `Z = ${z.re.toFixed(1)} ${z.im >= 0 ? "+" : "−"} j${Math.abs(z.im).toFixed(1)} Ω`,
    `RL = ${rl.toFixed(2)} dB · VSWR = ${Number.isFinite(swr) ? swr.toFixed(2) : "∞"}`,
  ];
  c.font = `600 10.5px ${FONT}`;
  const boxW = Math.max(...lines.map((l) => c.measureText(l).width)) + 16;
  const boxH = lines.length * 14 + 10;
  const bx = w - boxW - 12;
  const by = 10;
  c.fillStyle = colors.sheet;
  c.strokeStyle = colors.frame;
  c.lineWidth = 1;
  c.beginPath();
  c.roundRect(bx, by, boxW, boxH, 6);
  c.fill();
  c.stroke();
  c.fillStyle = colors.ink;
  c.textAlign = "left";
  c.textBaseline = "top";
  lines.forEach((l, k) => c.fillText(l, bx + 8, by + 6 + k * 14));
}

