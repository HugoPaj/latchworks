// The Smith chart of the result viewer: the static chart of complex S-parameters (every sweep
// or corner family, an optional admittance grid, source / load stability circles and
// constant-noise-figure circles at a marker frequency) and the hover marker with its
// impedance read-out, drawn on the viewer's two canvases.

import { variableLabel, type Family, type ResultSet } from "../model/results.ts";
import {
  gammaToZ,
  loadStabilityCircle,
  noiseCircle,
  returnLossDb,
  smithReactanceCircle,
  smithResistanceCircle,
  sourceStabilityCircle,
  vswr,
  type Complex,
  type StabilityCircle,
} from "../../../core/rf.ts";
import { traceColor } from "./colors.ts";
import { fmtValue } from "./waveview.ts";
import { familyColor, FONT, MAX_LEGEND } from "./wave-axes.ts";

export interface SmithPoint {
  label: string;
  color: string;
  freq: number;
  re: number;
  im: number;
  px: number;
  py: number;
}

export interface SmithOptions {
  /** Reference impedance of the chart (the ports' Z0), ohm. */
  z0: number;
  /** Draw the admittance (Y) grid over the impedance (Z) grid. */
  yGrid: boolean;
  /** Draw the source and load stability circles at the marker frequency. */
  stability: boolean;
  /** Draw constant-NF circles and Γopt at the marker frequency (needs noise parameters). */
  noise: boolean;
  /** Index into the first family's frequencies of the marker; null for none. */
  marker: number | null;
  /** Load-pull contours (Γ-plane polylines per level) and the optimum Γ, drawn over the chart. */
  loadPull?: { contours: { level: number; lines: Complex[][] }[]; optimum?: Complex | null; unit?: string };
}

export const SMITH_DEFAULT: SmithOptions = { z0: 50, yGrid: false, stability: false, noise: false, marker: null };

/** Noise parameters of an S-parameter family at index `i`: NFmin (dB), Γopt and normalized Rn. */
export function noiseParamsAt(fam: Family, i: number, z0: number): { nfMinDb: number; gammaOpt: Complex; rn: number } | null {
  const nfmin = fam.columns.get("nfmin");
  const sopt = fam.columns.get("sopt") ?? fam.columns.get("gopt") ?? fam.columns.get("gammaopt");
  const rn = fam.columns.get("rn");
  if (!nfmin || !sopt?.im || !rn || i < 0 || i >= nfmin.re.length) return null;
  // ngspice writes Rn in ohms; a value below ~5 is taken as already normalized.
  const r = rn.re[i];
  return { nfMinDb: nfmin.re[i], gammaOpt: { re: sopt.re[i], im: sopt.im[i] }, rn: r > 5 ? r / z0 : r };
}

/** S11, S12, S21, S22 of a family at index `i`, or null when the result is not a 2-port. */
export function twoPortAt(fam: Family, i: number): { s11: Complex; s12: Complex; s21: Complex; s22: Complex } | null {
  const get = (n: string) => {
    const c = fam.columns.get(n);
    return c?.im && i >= 0 && i < c.re.length ? { re: c.re[i], im: c.im[i] } : null;
  };
  const s11 = get("s_1_1"), s12 = get("s_1_2"), s21 = get("s_2_1"), s22 = get("s_2_2");
  return s11 && s12 && s21 && s22 ? { s11, s12, s21, s22 } : null;
}

const isComplexS = (name: string) => name !== "nf" && name !== "nfmin" && name !== "sopt" && name !== "rn";

/** Renders the static Smith chart for complex S-parameters and returns hit-testable points for the overlay. */
export function drawSmithChart(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  set: ResultSet,
  vars: string[],
  colors: { sheet: string; ink: string; dim: string; grid: string; frame: string; accent: string },
  opts: SmithOptions = SMITH_DEFAULT,
): SmithPoint[] {
  c.fillStyle = colors.sheet;
  c.fillRect(0, 0, w, h);
  const cx = w / 2;
  const cy = h / 2;
  const R = Math.max(40, Math.min(w, h) / 2 - 34);
  const toX = (re: number) => cx + re * R;
  const toY = (im: number) => cy - im * R;
  const z0 = opts.z0 > 0 ? opts.z0 : 50;

  // Clip grid lines inside the unit circle |Gamma| <= 1.
  c.save();
  c.beginPath();
  c.arc(cx, cy, R, 0, Math.PI * 2);
  c.clip();

  c.strokeStyle = colors.grid;
  c.lineWidth = 1;
  c.beginPath();
  c.moveTo(cx - R, cy);
  c.lineTo(cx + R, cy);
  c.stroke();

  const grid = (mirror: 1 | -1) => {
    // Admittance circles are the impedance circles mirrored through the centre.
    for (const r of [0.2, 0.5, 1, 2, 5]) {
      const circ = smithResistanceCircle(r);
      c.beginPath();
      c.arc(toX(mirror * circ.cx), toY(circ.cy), circ.radius * R, 0, Math.PI * 2);
      c.stroke();
    }
    for (const x of [0.2, 0.5, 1, 2, 5]) {
      for (const sgn of [1, -1]) {
        const circ = smithReactanceCircle(sgn * x);
        c.beginPath();
        c.arc(toX(mirror * circ.cx), toY(mirror * circ.cy), circ.radius * R, 0, Math.PI * 2);
        c.stroke();
      }
    }
  };
  grid(1);
  if (opts.yGrid) {
    c.save();
    c.setLineDash([3, 3]);
    c.strokeStyle = colors.accent;
    c.globalAlpha = 0.45;
    grid(-1);
    c.restore();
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
  const zText = Number(z0.toPrecision(4));
  c.textAlign = "right";
  c.textBaseline = "middle";
  c.fillText("0 Ω", cx - R - 6, cy);
  c.textAlign = "left";
  c.fillText("∞", cx + R + 6, cy);
  c.textAlign = "center";
  c.textBaseline = "bottom";
  c.fillText(`+j${zText} Ω`, cx, cy - R - 4);
  c.textBaseline = "top";
  c.fillText(`−j${zText} Ω`, cx, cy + R + 4);
  c.textAlign = "right";
  c.textBaseline = "bottom";
  c.fillText(`Z0 = ${zText} Ω${opts.yGrid ? " · Y grid dashed" : ""}`, w - 10, h - 6);

  const fam0 = set.families[0];
  const marker = opts.marker !== null && fam0 && opts.marker >= 0 && opts.marker < fam0.x.length ? opts.marker : null;

  // Stability circles of the first family at the marker frequency, unstable side shaded.
  const circleNotes: { text: string; color: string }[] = [];
  if (opts.stability && marker !== null && fam0) {
    const sp = twoPortAt(fam0, marker);
    if (sp) {
      const draw = (sc: StabilityCircle, color: string, name: string) => {
        if (!Number.isFinite(sc.cx) || !Number.isFinite(sc.radius)) return;
        // Unstable region inside |Γ| <= 1: inside the circle when the stable side is outside, and the reverse.
        c.save();
        c.beginPath();
        c.arc(cx, cy, R, 0, Math.PI * 2);
        c.clip();
        c.beginPath();
        if (sc.insideStable) {
          c.rect(0, 0, w, h);
          c.arc(toX(sc.cx), toY(sc.cy), sc.radius * R, 0, Math.PI * 2, true);
        } else {
          c.arc(toX(sc.cx), toY(sc.cy), sc.radius * R, 0, Math.PI * 2);
        }
        c.fillStyle = color;
        c.globalAlpha = 0.12;
        c.fill("evenodd");
        c.restore();
        c.save();
        c.strokeStyle = color;
        c.lineWidth = 1.6;
        c.setLineDash([6, 4]);
        c.beginPath();
        c.arc(toX(sc.cx), toY(sc.cy), sc.radius * R, 0, Math.PI * 2);
        c.stroke();
        c.restore();
        circleNotes.push({ text: `${name}: unstable ${sc.insideStable ? "outside" : "inside"} the dashed circle (shaded)`, color });
      };
      draw(sourceStabilityCircle(sp.s11, sp.s12, sp.s21, sp.s22), "#d9480f", "Source (ΓS)");
      draw(loadStabilityCircle(sp.s11, sp.s12, sp.s21, sp.s22), "#7048e8", "Load (ΓL)");
    } else {
      circleNotes.push({ text: "Stability circles need a 2-port result", color: colors.dim });
    }
  }

  // Constant-NF circles and Γopt at the marker frequency.
  if (opts.noise && marker !== null && fam0) {
    const np = noiseParamsAt(fam0, marker, z0);
    if (np) {
      c.save();
      c.strokeStyle = "#2b8a3e";
      c.fillStyle = "#2b8a3e";
      c.lineWidth = 1.2;
      c.font = `9.5px ${FONT}`;
      c.textAlign = "left";
      c.textBaseline = "middle";
      for (const d of [0.25, 0.5, 1, 2, 3]) {
        const nc = noiseCircle(np.nfMinDb, np.gammaOpt, np.rn, np.nfMinDb + d);
        if (!(nc.radius > 0)) continue;
        c.beginPath();
        c.arc(toX(nc.cx), toY(nc.cy), nc.radius * R, 0, Math.PI * 2);
        c.stroke();
        c.fillText(`${(np.nfMinDb + d).toFixed(2)} dB`, toX(nc.cx) + nc.radius * R + 3, toY(nc.cy));
      }
      c.beginPath();
      c.arc(toX(np.gammaOpt.re), toY(np.gammaOpt.im), 4, 0, Math.PI * 2);
      c.fill();
      c.fillText(`Γopt (NFmin ${np.nfMinDb.toFixed(2)} dB)`, toX(np.gammaOpt.re) + 7, toY(np.gammaOpt.im) - 8);
      c.restore();
    } else {
      circleNotes.push({ text: "Noise circles need RF noise (S-Params → noise) with NFmin, Sopt and Rn", color: colors.dim });
    }
  }

  if (opts.loadPull) drawLoadPull(c, opts.loadPull, toX, toY, colors);

  // Every shown complex S-parameter of every family (sweep, corner, Monte Carlo run).
  const nFam = set.families.length;
  const many = nFam > 1;
  const points: SmithPoint[] = [];
  set.families.forEach((fam, f) => {
    vars.forEach((name, idx) => {
      const col = fam.columns.get(name);
      if (!col?.im || !isComplexS(name)) return;
      const stroke = many ? (nFam <= MAX_LEGEND ? familyColor(f, nFam) : traceColor(idx)) : traceColor(idx);
      const label = `${variableLabel(name)}${many && fam.label ? ` · ${fam.label}` : ""}`;
      c.strokeStyle = stroke;
      c.globalAlpha = many && nFam > MAX_LEGEND ? 0.45 : 1;
      c.lineWidth = many ? 1.4 : 1.8;
      if (many && vars.length > 1) c.setLineDash(idx === 0 ? [] : [5, 3 + idx]);
      c.beginPath();
      for (let i = 0; i < col.re.length; i++) {
        const px = toX(col.re[i]);
        const py = toY(col.im[i]);
        if (i === 0) c.moveTo(px, py);
        else c.lineTo(px, py);
        points.push({ label, color: stroke, freq: fam.x[i], re: col.re[i], im: col.im[i], px, py });
      }
      c.stroke();
      c.setLineDash([]);
      c.globalAlpha = 1;
      if (col.re.length > 0) {
        // Start (circle) and stop (square) frequency.
        c.fillStyle = stroke;
        c.beginPath();
        c.arc(toX(col.re[0]), toY(col.im[0]), 3, 0, Math.PI * 2);
        c.fill();
        const last = col.re.length - 1;
        c.fillRect(toX(col.re[last]) - 2.5, toY(col.im[last]) - 2.5, 5, 5);
        // Marker frequency: a ring on each trace.
        if (marker !== null && f === 0 && marker < col.re.length) {
          c.strokeStyle = stroke;
          c.lineWidth = 2;
          c.beginPath();
          c.arc(toX(col.re[marker]), toY(col.im[marker]), 5.5, 0, Math.PI * 2);
          c.stroke();
        } else if (marker !== null && f > 0 && fam0) {
          const k = nearestIndex(fam.x, fam0.x[marker]);
          if (k !== null) {
            c.strokeStyle = stroke;
            c.lineWidth = 1.4;
            c.beginPath();
            c.arc(toX(col.re[k]), toY(col.im[k]), 4.5, 0, Math.PI * 2);
            c.stroke();
          }
        }
      }
    });
  });

  // Legend top-left: the signals, then the families.
  c.font = `600 10.5px ${FONT}`;
  c.textAlign = "left";
  c.textBaseline = "top";
  let ly = 10;
  const signals = vars.filter((name) => isComplexS(name) && fam0?.columns.get(name)?.im);
  signals.forEach((name, idx) => {
    c.fillStyle = many ? colors.ink : traceColor(vars.indexOf(name));
    c.fillText(`${many && signals.length > 1 ? (idx === 0 ? "━" : "╍") : "●"} ${variableLabel(name)}`, 12, ly);
    ly += 15;
  });
  if (many) {
    c.font = `500 10px ${FONT}`;
    if (nFam <= MAX_LEGEND) {
      set.families.forEach((fam, f) => {
        c.fillStyle = familyColor(f, nFam);
        c.fillText(`● ${fam.label || `run ${f + 1}`}`, 12, ly);
        ly += 13;
      });
    } else {
      c.fillStyle = colors.dim;
      c.fillText(`${nFam} ${set.familyName ?? "runs"}`, 12, ly);
      ly += 13;
    }
  }
  if (marker !== null && fam0) {
    c.fillStyle = colors.ink;
    c.font = `600 10px ${FONT}`;
    c.fillText(`Marker ${fmtValue(fam0.x[marker], "Hz", 4)}`, 12, ly + 4);
    ly += 17;
  }
  c.font = `500 9.5px ${FONT}`;
  for (const n of circleNotes) {
    c.fillStyle = n.color;
    c.fillText(n.text, 12, ly);
    ly += 13;
  }

  return points;
}

function nearestIndex(x: Float64Array, f: number): number | null {
  if (!x.length) return null;
  let best = 0;
  for (let i = 1; i < x.length; i++) if (Math.abs(x[i] - f) < Math.abs(x[best] - f)) best = i;
  return best;
}

/** Draws the Smith hover marker and impedance readout on the lightweight overlay canvas. */
export function drawSmithHover(
  c: CanvasRenderingContext2D,
  w: number,
  points: SmithPoint[],
  colors: { sheet: string; ink: string; frame: string },
  pointer: { x: number; y: number } | null,
  z0 = 50,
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

  const z = gammaToZ(bestHit.re, bestHit.im, z0);
  const zMag2 = z.re * z.re + z.im * z.im;
  const y = zMag2 > 0 ? { re: (1000 * z.re) / zMag2, im: (-1000 * z.im) / zMag2 } : null;
  const magDb = 20 * Math.log10(Math.max(Math.hypot(bestHit.re, bestHit.im), 1e-300));
  const ang = (Math.atan2(bestHit.im, bestHit.re) * 180) / Math.PI;
  const rl = returnLossDb(bestHit.re, bestHit.im);
  const swr = vswr(bestHit.re, bestHit.im);
  const lines = [
    `${bestHit.label} @ ${fmtValue(bestHit.freq, "Hz", 4)}`,
    `|S| = ${magDb.toFixed(2)} dB ∠ ${ang.toFixed(1)}°`,
    `Z = ${z.re.toFixed(1)} ${z.im >= 0 ? "+" : "−"} j${Math.abs(z.im).toFixed(1)} Ω`,
    ...(y ? [`Y = ${y.re.toFixed(2)} ${y.im >= 0 ? "+" : "−"} j${Math.abs(y.im).toFixed(2)} mS`] : []),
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

/** Draws load-pull contours (one polyline set per level, labelled) and the optimum Γ. */
export function drawLoadPull(
  c: CanvasRenderingContext2D,
  lp: NonNullable<SmithOptions["loadPull"]>,
  toX: (re: number) => number,
  toY: (im: number) => number,
  colors: { ink: string; accent: string },
): void {
  c.save();
  c.font = `500 9.5px ${FONT}`;
  c.textAlign = "left";
  c.textBaseline = "middle";
  lp.contours.forEach((ct, k) => {
    c.strokeStyle = colors.accent;
    c.globalAlpha = 0.35 + (0.6 * (k + 1)) / Math.max(1, lp.contours.length);
    c.lineWidth = 1.2;
    let labelled = false;
    for (const line of ct.lines) {
      if (line.length < 2) continue;
      c.beginPath();
      line.forEach((p, i) => (i === 0 ? c.moveTo(toX(p.re), toY(p.im)) : c.lineTo(toX(p.re), toY(p.im))));
      c.stroke();
      if (!labelled) {
        const mid = line[Math.floor(line.length / 2)];
        c.fillStyle = colors.ink;
        c.fillText(`${ct.level.toFixed(1)}${lp.unit ? ` ${lp.unit}` : ""}`, toX(mid.re) + 3, toY(mid.im));
        labelled = true;
      }
    }
  });
  c.globalAlpha = 1;
  if (lp.optimum) {
    const x = toX(lp.optimum.re), y = toY(lp.optimum.im);
    c.fillStyle = colors.accent;
    c.beginPath();
    c.moveTo(x, y - 5); c.lineTo(x + 5, y); c.lineTo(x, y + 5); c.lineTo(x - 5, y); c.closePath();
    c.fill();
    c.fillStyle = colors.ink;
    c.fillText("Γopt (load-pull)", x + 8, y - 8);
  }
  c.restore();
}
