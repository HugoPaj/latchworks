// RF views of the result viewer, pure so the tests share them: S-parameter results seen as
// mixed-mode (differential / common) S-parameters, Z or Y parameters, or a passive's L, C and
// Q; the RF summary rows (fT, fmax, SRF, peak Q, CMRR); and the harmonic-balance two-tone
// figures (IMD3, OIP3, IIP3) and dBm levels.

import { dbm, dbv, hbAmplitude, hbIip3, hbImd3, hbOip3, type HbSignal } from "../../../core/harmonic-balance.ts";
import {
  maxOscillationFrequency,
  mixedModeCmrrDb,
  mixedModeSParams,
  oneportPassiveMetrics,
  transitionFrequency,
  twoPortGroundedPassiveMetrics,
  twoPortNetworkSeries,
  type Complex,
  type ComplexSeries,
  type PassiveMetrics,
} from "../../../core/rf.ts";
import type { Family, ResultSet } from "../model/results.ts";
import type { LoadPullAnalysis } from "../../../core/rf-loadpull.ts";

export type SpView = "s" | "mixed" | "z" | "y" | "passive";

export const SP_VIEW_LABEL: Record<SpView, string> = { s: "S-parameters", mixed: "Mixed-mode (diff / common)", z: "Z-parameters", y: "Y-parameters", passive: "Passive: L, C, Q" };

type Col = { re: Float64Array; im?: Float64Array };

/** Number of ports in an S-parameter result: the largest N with s_N_N. */
export function spPorts(set: Pick<ResultSet, "variables">): number {
  let n = 0;
  for (const v of set.variables) {
    const m = /^s_(\d+)_(\d+)$/.exec(v);
    if (m && m[1] === m[2]) n = Math.max(n, Number(m[1]));
  }
  return n;
}

/** The views an S-parameter result offers: mixed-mode needs 4 ports, Z/Y 2, passive 1 or 2. */
export function spViews(set: Pick<ResultSet, "variables">): SpView[] {
  const n = spPorts(set);
  const out: SpView[] = ["s"];
  if (n >= 4) out.push("mixed");
  if (n >= 2) out.push("z", "y");
  if (n >= 1) out.push("passive");
  return out;
}

const series = (c: Col | undefined): ComplexSeries | null => (c?.im ? { re: c.re, im: c.im } : null);

function sCols(fam: Family): { s11: ComplexSeries; s12: ComplexSeries; s21: ComplexSeries; s22: ComplexSeries } | null {
  const s11 = series(fam.columns.get("s_1_1"));
  const s12 = series(fam.columns.get("s_1_2"));
  const s21 = series(fam.columns.get("s_2_1"));
  const s22 = series(fam.columns.get("s_2_2"));
  return s11 && s12 && s21 && s22 ? { s11, s12, s21, s22 } : null;
}

/** The passive metrics of a family: a 1-port from S11, a 2-port with port 2 grounded from Y11. */
export function familyPassive(fam: Family, z0 = 50): PassiveMetrics | null {
  const two = sCols(fam);
  if (two) return twoPortGroundedPassiveMetrics(fam.x, two.s11, two.s12, two.s21, two.s22, z0);
  const s11 = series(fam.columns.get("s_1_1"));
  return s11 ? oneportPassiveMetrics(fam.x, s11, z0) : null;
}

/** Mixed-mode columns of a 4-port family (ports 1,2 the first pair, 3,4 the second) and its CMRR in dB. */
export function familyMixedMode(fam: Family): Map<string, Col> | null {
  const n = fam.x.length;
  const s: (Col | undefined)[][] = [1, 2, 3, 4].map((i) => [1, 2, 3, 4].map((j) => fam.columns.get(`s_${i}_${j}`)));
  if (s.some((row) => row.some((c) => !c?.im))) return null;
  const names: [string, "sdd" | "scc" | "scd" | "sdc", number, number][] = [
    ["sdd_1_1", "sdd", 0, 0],
    ["sdd_2_1", "sdd", 1, 0],
    ["sdd_1_2", "sdd", 0, 1],
    ["sdd_2_2", "sdd", 1, 1],
    ["scc_2_1", "scc", 1, 0],
    ["scd_2_1", "scd", 1, 0],
    ["sdc_2_1", "sdc", 1, 0],
  ];
  const out = new Map<string, Col>(names.map(([name]) => [name, { re: new Float64Array(n), im: new Float64Array(n) }]));
  const cmrr = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const m: Complex[][] = s.map((row) => row.map((c) => ({ re: c!.re[k], im: c!.im![k] })));
    const mm = mixedModeSParams(m);
    for (const [name, block, r, c] of names) {
      const col = out.get(name)!;
      col.re[k] = mm[block][r][c].re;
      col.im![k] = mm[block][r][c].im;
    }
    cmrr[k] = mixedModeCmrrDb(mm);
  }
  out.set("rf_cmrr", { re: cmrr });
  return out;
}

/**
 * The S-parameter result seen another way. The original S columns stay in each family (the
 * RF summary reads them); `variables` lists the derived ones, which are what is plotted.
 */
export function deriveSpSet(set: ResultSet, view: SpView, z0 = 50): ResultSet {
  if (set.kind !== "sp" || view === "s") return set;
  const variables: string[] = [];
  const families = set.families.map((fam) => {
    const columns = new Map(fam.columns);
    const add = (name: string, col: Col) => {
      columns.set(name, col);
      if (!variables.includes(name)) variables.push(name);
    };
    if (view === "mixed") {
      const mm = familyMixedMode(fam);
      if (mm) for (const [name, col] of mm) add(name, col);
    } else if (view === "z" || view === "y") {
      const two = sCols(fam);
      if (two) {
        const m = twoPortNetworkSeries(view, two.s11, two.s12, two.s21, two.s22, z0);
        for (let r = 0; r < 2; r++)
          for (let c = 0; c < 2; c++) {
            add(`${view}re_${r + 1}_${c + 1}`, { re: m[r][c].re });
            add(`${view}im_${r + 1}_${c + 1}`, { re: m[r][c].im });
          }
      }
    } else {
      const p = familyPassive(fam, z0);
      if (p) {
        add("rf_leff", { re: p.lEff });
        add("rf_ceff", { re: p.cEff });
        add("rf_q", { re: p.q });
        add("rf_zin_re", { re: p.zRe });
        add("rf_zin_im", { re: p.zIm });
      }
    }
    return { ...fam, columns };
  });
  return { ...set, families, variables };
}

export interface RfRow {
  name: string;
  tip: string;
  value: string;
}

/** fT, fmax, SRF / peak Q and CMRR of the first family, for the measurement table's summary. */
export function spSummary(set: ResultSet, z0: number, fmt: (v: number | null, unit: string) => string): RfRow[] {
  const fam = set.families[0];
  if (!fam) return [];
  const rows: RfRow[] = [];
  const two = sCols(fam);
  if (two) {
    const ft = transitionFrequency(fam.x, two.s11, two.s12, two.s21, two.s22);
    rows.push({ name: "fT (|h21| = 1)", tip: "Transition frequency: where the short-circuit current gain h21 = −2·S21 / ((1 − S11)(1 + S22) + S12·S21) falls to 0 dB", value: ft === null ? "beyond the sweep" : fmt(ft, "Hz") });
    const fmax = maxOscillationFrequency(fam.x, two.s11, two.s12, two.s21, two.s22);
    rows.push({ name: "fmax (U = 1)", tip: "Maximum oscillation frequency: where Mason's unilateral gain U falls to 0 dB", value: fmax === null ? "beyond the sweep" : fmt(fmax, "Hz") });
  }
  const p = familyPassive(fam, z0);
  if (p) {
    rows.push({ name: "SRF", tip: two ? "Self-resonant frequency: where Im(1/Y11) changes sign (port 2 grounded)" : "Self-resonant frequency: where Im(Z11) changes sign", value: p.srf === null ? "beyond the sweep" : fmt(p.srf, "Hz") });
    if (p.qPeak !== null) rows.push({ name: "Peak Q", tip: "Highest |Im(Z) / Re(Z)| over the sweep, and where", value: `${Number(p.qPeak.toPrecision(4))} at ${fmt(p.qPeakFreq, "Hz")}` });
    const l0 = p.lEff[0];
    const c0 = p.cEff[0];
    if (Number.isFinite(l0) && l0 > 0) rows.push({ name: "L_eff (low f)", tip: "Im(Z) / (2πf) at the lowest frequency", value: fmt(l0, "H") });
    else if (Number.isFinite(c0) && c0 > 0) rows.push({ name: "C_eff (low f)", tip: "−1 / (2πf·Im(Z)) at the lowest frequency", value: fmt(c0, "F") });
  }
  const mm = familyMixedMode(fam);
  const cmrr = mm?.get("rf_cmrr")?.re;
  if (cmrr?.length) {
    let worst = Infinity;
    for (const v of cmrr) if (Number.isFinite(v) && v < worst) worst = v;
    if (Number.isFinite(worst)) rows.push({ name: "Min CMRR (Sdd21 / Scd21)", tip: "Differential-to-mode-conversion rejection, worst over the sweep", value: fmt(worst, "dB") });
  }
  return rows;
}

/** Peak amplitude -> level in the unit chosen for harmonic-balance spectra. */
export const hbLevel = (amplitude: number, unit: "dBV" | "dBm", z0 = 50) => (unit === "dBm" ? dbm(amplitude, z0) : dbv(amplitude));

/**
 * Two-tone figures of one HB output: IMD3 (dBc), OIP3 and tone power into `z0` (dBm), and IIP3
 * referred to the voltage of an optional input signal (dBV: the viewer knows the nets, not the
 * power the source makes available, so it never turns a voltage gain into a dBm figure).
 */
export function hbTwoTone(out: HbSignal, f1: number, f2: number, input: HbSignal | null, z0 = 50): { imd3: number | null; oip3: number | null; iip3: number | null; pout: number | null } {
  const imd = hbImd3(out, f1, f2);
  const a1 = hbAmplitude(out, f1);
  return {
    imd3: imd ? imd.dbc : null,
    oip3: hbOip3(out, f1, f2, z0),
    iip3: input ? hbIip3(out, f1, f2, { voltage: input }) : null,
    pout: a1 === null ? null : dbm(a1, z0),
  };
}

// ---------- load-pull on the Smith chart ----------

/** The load-pull drawn on a Smith chart of `size` pixels: grid, the load points, contours and the two optima, as SVG paths. */
export interface LoadPullChart {
  size: number;
  /** Constant-resistance and constant-reactance arcs, and the unit circle. */
  grid: string[];
  points: { x: number; y: number; title: string }[];
  pout: { level: number; d: string; label: { x: number; y: number } | null }[];
  pae: { level: number; d: string; label: { x: number; y: number } | null }[];
  optPout: { x: number; y: number } | null;
  optPae: { x: number; y: number } | null;
}

export function loadPullChart(a: LoadPullAnalysis, size = 260): LoadPullChart {
  const r0 = size / 2 - 8;
  const cx = size / 2;
  const X = (g: Complex) => cx + g.re * r0;
  const Y = (g: Complex) => cx - g.im * r0;
  const f = (v: number) => v.toFixed(1);
  const grid = [`M ${f(cx - r0)} ${f(cx)} A ${f(r0)} ${f(r0)} 0 1 0 ${f(cx + r0)} ${f(cx)} A ${f(r0)} ${f(r0)} 0 1 0 ${f(cx - r0)} ${f(cx)}`, `M ${f(cx - r0)} ${f(cx)} L ${f(cx + r0)} ${f(cx)}`];
  // Constant r circles: centre r/(1+r), radius 1/(1+r).
  for (const r of [0.2, 0.5, 1, 2, 5]) {
    const c = r / (1 + r), rad = 1 / (1 + r);
    grid.push(`M ${f(X({ re: c - rad, im: 0 }))} ${f(cx)} A ${f(rad * r0)} ${f(rad * r0)} 0 1 0 ${f(X({ re: c + rad, im: 0 }))} ${f(cx)} A ${f(rad * r0)} ${f(rad * r0)} 0 1 0 ${f(X({ re: c - rad, im: 0 }))} ${f(cx)}`);
  }
  // Constant x arcs: from Γ = 1 to where the circle meets the unit circle.
  for (const x of [0.2, 0.5, 1, 2, 5]) {
    for (const s of [1, -1]) {
      const xs = s * x;
      const end = { re: (xs * xs - 1) / (xs * xs + 1), im: (2 * xs) / (xs * xs + 1) };
      grid.push(`M ${f(X({ re: 1, im: 0 }))} ${f(cx)} A ${f(r0 / x)} ${f(r0 / x)} 0 0 ${s > 0 ? 1 : 0} ${f(X(end))} ${f(Y(end))}`);
    }
  }
  const lines = (cts: LoadPullAnalysis["poutContours"]) =>
    cts.map((ct) => {
      const longest = ct.lines.reduce<Complex[] | null>((best, l) => (!best || l.length > best.length ? l : best), null);
      const label = longest && longest.length > 1 ? longest[Math.floor(longest.length / 2)] : null;
      return { level: ct.level, d: ct.lines.filter((l) => l.length > 1).map((l) => l.map((p, i) => `${i ? "L" : "M"} ${f(X(p))} ${f(Y(p))}`).join(" ")).join(" "), label: label ? { x: X(label), y: Y(label) } : null };
    });
  return {
    size,
    grid,
    points: a.points.map((p) => ({ x: X(p.gamma), y: Y(p.gamma), title: `Γ ${Math.hypot(p.gamma.re, p.gamma.im).toFixed(2)}∠${Math.round((Math.atan2(p.gamma.im, p.gamma.re) * 180) / Math.PI)}°: ${p.poutDbm.toFixed(2)} dBm${p.paePct !== null ? `, PAE ${p.paePct.toFixed(1)} %` : ""}` })),
    pout: lines(a.poutContours),
    pae: lines(a.paeContours),
    optPout: a.optPout ? { x: X(a.optPout.gamma), y: Y(a.optPout.gamma) } : null,
    optPae: a.optPae ? { x: X(a.optPae.gamma), y: Y(a.optPae.gamma) } : null,
  };
}
