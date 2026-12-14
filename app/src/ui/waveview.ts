// What the result viewer draws and measures for one result set: lanes of curves in plot
// coordinates (log10 where an axis is logarithmic), and the measurement table.

import { acMeasures, bode, delays, integrateNoise, stats, stbMeasures } from "../../../core/measure.ts";
import { dbv, hbAmplitude, hbConversionGain, hbStems, hbThd } from "../../../core/harmonic-balance.ts";
import { returnLossDb, twoPortMetrics } from "../../../core/rf.ts";
import { computeFft, evalWaveExpr, sliceEye, waveExprDeps, type FftResult, type WindowKind } from "../../../core/wavemath.ts";
import { isRfDerived, isUserVariable, traceVariable, variableLabel, variableUnit, type ResultSet } from "../model/results.ts";
import { hbLevel, hbTwoTone, spSummary } from "./wave-rf.ts";
import type { DigitalLane } from "./wave-digital-lanes.ts";

/** RF options of the viewer: the reference impedance and the unit of harmonic-balance spectra. */
export interface RfViewOptions {
  z0: number;
  hbUnit: "dBV" | "dBm";
}

/** Keeps zoom range and cursors across re-simulations when they still lie on the new x-axis domain. */
export function reconcileWaveViewport(
  range: [number, number] | null,
  cursors: { a: number | null; b: number | null },
  full: [number, number],
): { range: [number, number] | null; cursors: { a: number | null; b: number | null } } {
  const [fMin, fMax] = full;
  if (!(fMax > fMin)) return { range, cursors };
  const nextRange = range && range[1] > fMin && range[0] < fMax ? range : null;
  const keep = (v: number | null) => (v !== null && v >= fMin && v <= fMax ? v : null);
  const nextA = keep(cursors.a);
  const nextB = keep(cursors.b);
  const nextCursors = nextA === cursors.a && nextB === cursors.b ? cursors : { a: nextA, b: nextB };
  return { range: nextRange, cursors: nextCursors };
}
const RF_DEFAULT: RfViewOptions = { z0: 50, hbUnit: "dBV" };
import { eng } from "../../../core/format.ts";

export interface Curve {
  key: string;
  /** Index of the signal among the shown signals; picks the colour. */
  signal: number;
  family: number;
  /** "OUT", or for AC "OUT gain" / "OUT phase". */
  label: string;
  familyLabel: string;
  /** Unit of the value as shown: "V", "A", "dB", "°", "V/√Hz". */
  unit: string;
  role: "value" | "gain" | "phase";
  /** Plot coordinates: log10 of the value where the axis is logarithmic. Ascending in x. */
  x: Float64Array;
  y: Float64Array;
  /**
   * The same points in real units, for measurements and export. Where no conversion is
   * needed these are the result's own arrays, not copies.
   */
  rx: Float64Array;
  ry: Float64Array;
}

export interface Lane {
  title: string;
  unit: string;
  log: boolean;
  curves: Curve[];
  /** A logic or bus lane (wave-digital-lanes.ts): drawn from this, with no curves of its own. */
  digital?: DigitalLane;
}

const log10 = (v: number) => Math.log10(Math.max(v, 1e-300));

/** Signals shown for a set: the chosen traces that exist in it; noise/stb/sp have sensible defaults. */
export function shownVariables(set: ResultSet, traces: string[]): string[] {
  if (set.kind === "noise") return set.variables.includes("phase_noise") ? ["phase_noise"] : ["onoise_spectrum", "inoise_spectrum"].filter((v) => set.variables.includes(v));
  if (set.kind === "stb") return set.variables.includes("loop_gain") ? ["loop_gain"] : [];
  const have = new Set(set.variables);
  const picked = traces
    .map(traceVariable)
    .filter((v) => (v.startsWith("=") ? waveExprDeps(v.slice(1)).every((dep) => have.has(dep)) : have.has(v)));
  if (set.kind === "sp" && picked.length === 0) {
    const derived = set.variables.filter(isRfDerived);
    return derived.length ? derived : set.variables.filter((v) => /^s_\d+_\d+$/.test(v));
  }
  if (set.kind === "hb" && picked.length === 0) return set.variables.filter((v) => /^v\([^.)]+\)$/.test(v)).slice(0, 4);
  return picked;
}

/** Underlying raw simulator variables needed to draw `traces` (expanding calculator expressions). */
export function requiredVariables(set: ResultSet, traces: string[]): string[] {
  const out: string[] = [];
  for (const v of shownVariables(set, traces)) {
    if (v.startsWith("=")) {
      for (const dep of waveExprDeps(v.slice(1))) if (!out.includes(dep)) out.push(dep);
    } else if (!out.includes(v)) {
      out.push(v);
    }
  }
  return out;
}

/**
 * Checks a calculator expression against the whole result, not only the signals fetched so far:
 * a signal whose values are still pending stands in as zeros, so a large result's unfetched
 * columns can be plotted (the viewer fetches them once the trace is added). Returns the error
 * message, or the signals that still have to be fetched.
 */
export function checkCalcExpr(set: ResultSet, expr: string): { error: string } | { pending: string[] } {
  const fam = set.families[0];
  if (!fam) return { pending: [] };
  const known = new Set(set.variables.map((v) => v.toLowerCase()));
  const pendingOf = new Set((fam.pending ?? []).map((v) => v.toLowerCase()));
  const pending: string[] = [];
  const zeros = new Float64Array(fam.x.length);
  try {
    evalWaveExpr(
      expr,
      fam.x,
      (vn) => {
        const c = fam.columns.get(vn) ?? fam.columns.get(vn.toLowerCase());
        if (c) return { re: c.re, ...(c.im ? { im: c.im } : {}) };
        const low = vn.toLowerCase();
        if (pendingOf.has(low) || known.has(low)) {
          if (!pending.includes(vn)) pending.push(vn);
          return { re: zeros };
        }
        return null;
      },
      set.x.unit,
    );
  } catch (e) {
    return { error: (e as Error).message };
  }
  return { pending };
}

/** Variables that can still be added to the plot. */
export function addableVariables(set: ResultSet, traces: string[]): { trace: string; label: string }[] {
  if (set.kind === "noise" || set.kind === "stb") return [];
  const shown = new Set(shownVariables(set, traces));
  return set.variables
    .filter((v) => isUserVariable(v) && !shown.has(v))
    .map((v) => ({ trace: /^v\((.*)\)$/.exec(v)?.[1] ?? v, label: variableLabel(v) }));
}

export function buildLanes(set: ResultSet, traces: string[], stacked: boolean, rf: RfViewOptions = RF_DEFAULT): Lane[] {
  const vars = shownVariables(set, traces);
  const curves: Curve[] = [];
  const isComplexPlot = set.kind === "ac" || set.kind === "stb" || set.kind === "sp";
  set.families.forEach((fam, f) => {
    // DC sweeps may run downwards; the viewer wants x ascending.
    const flip = fam.x.length > 1 && fam.x[0] > fam.x[fam.x.length - 1];
    const order = (a: Float64Array) => (flip ? Float64Array.from(a).reverse() : a);
    const rx = order(fam.x);
    const x = set.x.log ? rx.map(log10) : rx;
    vars.forEach((name, s) => {
      let col: { re: Float64Array; im?: Float64Array } | undefined;
      let exprUnit: string | null = null;
      if (name.startsWith("=")) {
        try {
          const ev = evalWaveExpr(
            name.slice(1),
            rx,
            (vn) => {
              const c = fam.columns.get(vn);
              return c ? { re: order(c.re), ...(c.im ? { im: order(c.im) } : {}), unit: variableUnit(vn) } : null;
            },
            set.x.unit,
          );
          col = { re: ev.re, ...(ev.im ? { im: ev.im } : {}) };
          exprUnit = ev.unit;
        } catch {
          return;
        }
      } else {
        const raw = fam.columns.get(name);
        if (!raw) return;
        col = { re: order(raw.re), ...(raw.im ? { im: order(raw.im) } : {}) };
      }
      const base = { signal: s, family: f, familyLabel: fam.label, x, rx };
      const label = variableLabel(name);
      if (set.kind === "hb" && col.im) {
        // A spectrum: one stem per tone, its peak amplitude in dBV (or dBm into Z0).
        const im = col.im;
        const level = Array.from(col.re, (r, i) => hbLevel(Math.hypot(r, im[i]), rf.hbUnit, rf.z0));
        const top = Math.max(...level);
        const floor = Math.max(Math.min(...level), top - 120) - 10;
        const st = hbStems(rx, level.map((v) => Math.max(v, floor)), floor);
        curves.push({ ...base, x: st.x, rx: st.x, key: `${name}|${f}`, label, unit: rf.hbUnit, role: "value", y: st.y, ry: st.y });
        return;
      }
      if (isComplexPlot && col.im && name !== "nf" && name !== "nfmin") {
        const b = bode(col.re, col.im);
        const db = Float64Array.from(b.db);
        const phase = Float64Array.from(b.phase);
        curves.push({ ...base, key: `${name}|${f}|gain`, label: `${label} gain`, unit: "dB", role: "gain", y: db, ry: db });
        curves.push({ ...base, key: `${name}|${f}|phase`, label: `${label} phase`, unit: "°", role: "phase", y: phase, ry: phase });
      } else {
        const ry = col.re;
        const unit = exprUnit ?? variableUnit(name);
        curves.push({ ...base, key: `${name}|${f}`, label, unit, role: "value", y: set.kind === "noise" ? ry.map(log10) : ry, ry });
      }
    });
  });

  if (isComplexPlot) {
    const gainCurves = curves.filter((c) => c.role === "gain");
    const phaseCurves = curves.filter((c) => c.role === "phase");
    const otherCurves = curves.filter((c) => c.role === "value");
    // Real-valued RF curves (noise figure, CMRR, Z / Y parts, L, C, Q): one lane per unit.
    const title = (unit: string, list: Curve[]) =>
      list.every((c) => /^(?:Noise figure|Minimum NF)/.test(c.label)) ? "RF Noise" : ({ "Ω": "Impedance", S: "Admittance", H: "Inductance", F: "Capacitance", "": "Quality factor", dB: "dB" } as Record<string, string>)[unit] ?? unit;
    const units = [...new Set(otherCurves.map((c) => c.unit))];
    return [
      { title: set.kind === "sp" ? "Magnitude" : "Gain", unit: "dB", log: false, curves: gainCurves },
      { title: "Phase", unit: "°", log: false, curves: phaseCurves },
      ...units.map((unit) => {
        const list = otherCurves.filter((c) => c.unit === unit);
        return { title: title(unit, list), unit: unit || "", log: false, curves: list };
      }),
    ].filter((l) => l.curves.length);
  }
  // Noise densities on a log axis; phase noise (already in dBc/Hz) on a linear one.
  const logFor = (unit: string) => set.kind === "noise" && unit !== "dBc/Hz";
  if (stacked) {
    return vars.map((name, s) => {
      const mine = curves.filter((c) => c.signal === s);
      const unit = mine[0]?.unit ?? variableUnit(name);
      return { title: variableLabel(name), unit, log: logFor(unit), curves: mine };
    }).filter((l) => l.curves.length);
  }
  // Overlay: one lane per unit, so volts and amps never share an axis.
  const units = [...new Set(curves.map((c) => c.unit))];
  return units.map((unit) => ({ title: unit === "dBc/Hz" ? "Phase noise" : "", unit, log: logFor(unit), curves: curves.filter((c) => c.unit === unit) }));
}

/**
 * Overlay view with some signals moved to a lane of their own (the legend row's "Own lane"):
 * each such signal leaves its shared lane and gets one after it, titled with its name.
 */
export function splitOwnLanes(lanes: Lane[], own: (c: Curve) => boolean): Lane[] {
  const out: Lane[] = [];
  for (const lane of lanes) {
    const kept = lane.curves.filter((c) => !own(c));
    if (kept.length) out.push(kept.length === lane.curves.length ? lane : { ...lane, curves: kept });
    const bySignal = new Map<number, Curve[]>();
    for (const c of lane.curves) if (own(c)) bySignal.set(c.signal, [...(bySignal.get(c.signal) ?? []), c]);
    for (const list of bySignal.values()) out.push({ ...lane, title: list[0].label, curves: list });
  }
  return out;
}

/** Builds FFT spectrum lanes and spectral metrics (THD, SNR, SNDR, SFDR, ENOB) from transient lanes. */
export function buildFftView(
  lanes: Lane[],
  from: number,
  to: number,
  win: WindowKind,
): { lanes: Lane[]; results: { curve: Curve; fft: FftResult }[] } {
  const results: { curve: Curve; fft: FftResult }[] = [];
  const curves: Curve[] = [];
  for (const lane of lanes) {
    for (const c of lane.curves) {
      const fft = computeFft(c.rx, c.ry, { from, to, window: win });
      if (!fft || fft.freq.length < 2) continue;
      results.push({ curve: c, fft });
      // Skip DC bin 0 for log-frequency axis.
      const rx = fft.freq.subarray(1);
      const x = rx.map(log10);
      const ry = fft.db.subarray(1);
      curves.push({
        key: `${c.key}|fft`,
        signal: c.signal,
        family: c.family,
        label: c.label,
        familyLabel: c.familyLabel,
        unit: "dB",
        role: "value",
        x,
        y: ry,
        rx,
        ry,
      });
    }
  }
  return { lanes: curves.length ? [{ title: `Spectrum (${win})`, unit: "dB", log: false, curves }] : [], results };
}

/** Builds overlaid eye-diagram lanes from transient lanes. */
export function buildEyeLanes(lanes: Lane[], period: number, uiCount: number, from: number, to: number): Lane[] {
  const out: Lane[] = [];
  for (const lane of lanes) {
    const curves: Curve[] = [];
    for (const c of lane.curves.slice(0, 4)) {
      const slices = sliceEye(c.rx, c.ry, period, { from, to, uiCount });
      slices.forEach((sl, idx) => {
        curves.push({
          key: `${c.key}|eye|${idx}`,
          signal: c.signal,
          family: idx,
          label: c.label,
          familyLabel: `UI ${idx + 1}`,
          unit: c.unit,
          role: "value",
          x: sl.x,
          y: sl.y,
          rx: sl.x,
          ry: sl.y,
        });
      });
    }
    if (curves.length) out.push({ title: `${lane.title || "Eye"} (${eng(period, "s")} / UI)`, unit: lane.unit, log: false, curves });
  }
  return out;
}

/** Builds XY lanes plotting every selected signal against `xVar`. */
export function buildXyLanes(set: ResultSet, traces: string[], xVar: string): { lanes: Lane[]; xName: string; xUnit: string } {
  const vars = shownVariables(set, traces).filter((v) => v !== xVar);
  const curves: Curve[] = [];
  set.families.forEach((fam, f) => {
    const xCol = fam.columns.get(xVar);
    if (!xCol) return;
    vars.forEach((name, s) => {
      let yCol = fam.columns.get(name);
      let unit = variableUnit(name);
      if (name.startsWith("=")) {
        try {
          const ev = evalWaveExpr(name.slice(1), fam.x, (vn) => {
            const c = fam.columns.get(vn);
            return c ? { re: c.re, ...(c.im ? { im: c.im } : {}), unit: variableUnit(vn) } : null;
          }, set.x.unit);
          yCol = { re: ev.re };
          unit = ev.unit;
        } catch {
          return;
        }
      }
      if (!yCol) return;
      curves.push({
        key: `${name}|xy|${f}`,
        signal: s,
        family: f,
        label: variableLabel(name),
        familyLabel: fam.label,
        unit,
        role: "value",
        x: xCol.re,
        y: yCol.re,
        rx: xCol.re,
        ry: yCol.re,
      });
    });
  });
  const units = [...new Set(curves.map((c) => c.unit))];
  return {
    lanes: units.map((unit) => ({ title: "", unit, log: false, curves: curves.filter((c) => c.unit === unit) })),
    xName: variableLabel(xVar),
    xUnit: variableUnit(xVar),
  };
}

/** A value with its unit: SI prefixes for physical units, plain numbers for dB and degrees. */
export function fmtValue(v: number | null | undefined, unit: string, digits = 4): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  if (unit === "dB") return `${Number(v.toFixed(3))} dB`;
  if (unit === "°") return `${Number(v.toFixed(2))}°`;
  if (unit === "°C" || unit === "µm" || unit === "") return `${Number(v.toPrecision(Math.max(digits, 4)))}${unit ? ` ${unit}` : ""}`;
  return eng(v, unit, digits);
}

export interface MeasureTable {
  /** What the figures cover, e.g. "visible range". */
  scope: string;
  columns: { label: string; curve: Curve }[];
  rows: { name: string; tip: string; cells: string[] }[];
  /** Figures that are not per curve, e.g. propagation delay. */
  extra: { name: string; tip: string; value: string }[];
}

/** Most columns the measurement table shows. */
const MAX_COLUMNS = 8;

/**
 * Measurements for a set. `from`/`to` are in real units (seconds, hertz, volts...);
 * `scope` names what they are ("between A and B", "visible range", "whole run").
 */
export function measure(set: ResultSet, lanes: Lane[], from: number, to: number, scope: string, rf: RfViewOptions = RF_DEFAULT): MeasureTable {
  const all = lanes.flatMap((l) => l.curves);
  const many = set.families.length > 1;
  const name = (c: Curve, label = c.label) => (many && c.familyLabel ? `${label} · ${c.familyLabel}` : label);
  const table: MeasureTable = { scope, columns: [], rows: [], extra: [] };
  const row = (n: string, tip: string, cells: string[]) => table.rows.push({ name: n, tip, cells });

  if (set.kind === "ac" || set.kind === "stb") {
    const gains = all.filter((c) => c.role === "gain").slice(0, MAX_COLUMNS);
    table.scope = "whole sweep";
    table.columns = gains.map((c) => ({ label: name(c, c.label.replace(/ gain$/, "")), curve: c }));
    const m = gains.map((g) => {
      const phase = all.find((c) => c.role === "phase" && c.signal === g.signal && c.family === g.family);
      return phase ? (set.kind === "stb" ? stbMeasures(g.rx, g.ry, phase.ry) : acMeasures(g.rx, g.ry, phase.ry)) : null;
    });
    row("Low-freq gain", "Gain at the lowest simulated frequency", m.map((x) => fmtValue(x?.lowGain, "dB")));
    row("−3 dB bandwidth", "Where the gain has fallen to half power (3.01 dB below the low-frequency gain)", m.map((x) => fmtValue(x?.bandwidth, "Hz")));
    row("Unity-gain freq", "Where the gain falls through 0 dB", m.map((x) => fmtValue(x?.unityFreq, "Hz")));
    row("Phase margin", "180° minus the phase lag accumulated since low frequency, at the unity-gain frequency", m.map((x) => fmtValue(x?.phaseMargin, "°")));
    row("Gain margin", "How far the gain is below 0 dB where the accumulated phase lag reaches 180°", m.map((x) => fmtValue(x?.gainMargin, "dB")));
    row("at", "Frequency where the accumulated phase lag reaches 180°", m.map((x) => fmtValue(x?.phaseCrossFreq, "Hz")));
    return table;
  }

  if (set.kind === "hb") {
    // Read from the phasors, not the stems drawn from them.
    table.scope = "harmonic balance";
    const shown = all.slice(0, MAX_COLUMNS);
    table.columns = shown.map((c) => ({ label: name(c), curve: c }));
    const f0 = set.tones?.[0] ?? null;
    const signals = shown.map((c) => {
      const fam = set.families[c.family];
      const col = fam?.columns.get(c.key.slice(0, c.key.lastIndexOf("|")));
      return fam && col?.im ? { freq: fam.x, re: col.re, im: col.im } : null;
    });
    const at = (sg: (typeof signals)[number], f: number | null) => (sg && f !== null ? hbAmplitude(sg, f) : null);
    row("DC", "Average value", signals.map((sg) => fmtValue(at(sg, 0), "V")));
    row("Fundamental", f0 !== null ? `Peak amplitude at ${fmtValue(f0, "Hz")}` : "Peak amplitude at the first tone", signals.map((sg) => fmtValue(at(sg, f0), "V")));
    row("Fund. level", "The same in dB relative to 1 V peak", signals.map((sg) => {
      const a = at(sg, f0);
      return a === null ? "–" : `${Number(dbv(a).toFixed(2))} dBV`;
    }));
    row("Fund. power", `Power of the fundamental into ${rf.z0} Ω`, signals.map((sg) => {
      const a = at(sg, f0);
      return a === null ? "–" : `${Number(hbLevel(a, "dBm", rf.z0).toFixed(2))} dBm`;
    }));
    row("THD", "Harmonics 2, 3, … of the fundamental against the fundamental", signals.map((sg) => {
      const t = sg && f0 !== null ? hbThd(sg, f0) : null;
      return t ? `${Number((100 * t.ratio).toPrecision(4))} %` : "–";
    }));
    const f2 = set.tones?.[1];
    if (f0 !== null && f2 !== undefined) {
      // Two tones: third-order intermodulation of each signal; IIP3 refers each to the first signal (the input).
      const tt = signals.map((sg, i) => (sg ? hbTwoTone(sg, f0, f2, i > 0 ? signals[0] : null, rf.z0) : null));
      if (tt.some((t) => t?.imd3 !== null && t?.imd3 !== undefined)) {
        row("IMD3", `Worst third-order product (2f1 − f2 or 2f2 − f1) against the tones, in dBc`, tt.map((t) => (t?.imd3 != null ? `${Number(t.imd3.toFixed(2))} dBc` : "–")));
        row("OIP3", `Output third-order intercept into ${rf.z0} Ω: P_out + |IMD3| / 2`, tt.map((t) => (t?.oip3 != null ? `${Number(t.oip3.toFixed(2))} dBm` : "–")));
        if (signals.length >= 2) row("IIP3 (V)", `Input-referred intercept as a voltage at ${table.columns[0]?.label ?? "the first signal"}: its tone amplitude + |IMD3| / 2, in dB relative to 1 V peak. For IIP3 in dBm, add the spec "IIP3 (HB, two-tone)" referred to the RF port that drives the input.`, tt.map((t, i) => (i === 0 ? "input" : t?.iip3 != null ? `${Number(t.iip3.toFixed(2))} dBV` : "–")));
      }
    }
    if (f0 !== null && f2 !== undefined && signals.length >= 2 && signals[0]) {
      const fIf = Math.abs(f2 - f0);
      const g = signals.slice(1).map((sg) => (sg ? hbConversionGain(sg, fIf, signals[0]!, f0) : null));
      table.extra.push(...g.map((v, i) => ({ name: `Conversion gain ${table.columns[i + 1].label}`, tip: `${table.columns[i + 1].label} at ${fmtValue(fIf, "Hz")} over ${table.columns[0].label} at ${fmtValue(f0, "Hz")}`, value: fmtValue(v, "dB") })));
    }
    return table;
  }

  if (set.kind === "sp") {
    const gains = all.filter((c) => c.role === "gain").slice(0, MAX_COLUMNS);
    table.scope = "whole sweep";
    table.columns = gains.map((c) => ({ label: name(c, c.label.replace(/ gain$/, "")), curve: c }));
    row("Min (dB)", "Lowest magnitude across frequency", gains.map((g) => fmtValue(g.ry.length ? Math.min(...g.ry) : null, "dB")));
    row("Max (dB)", "Highest magnitude across frequency", gains.map((g) => fmtValue(g.ry.length ? Math.max(...g.ry) : null, "dB")));
    // 2-port RF metrics from the first family when S11..S22 are present.
    const fam = set.families[0];
    const s11 = fam?.columns.get("s_1_1"), s12 = fam?.columns.get("s_1_2"), s21 = fam?.columns.get("s_2_1"), s22 = fam?.columns.get("s_2_2");
    if (s11?.im && s12?.im && s21?.im && s22?.im) {
      const rf = twoPortMetrics({ re: s11.re, im: s11.im }, { re: s12.re, im: s12.im }, { re: s21.re, im: s21.im }, { re: s22.re, im: s22.im });
      const finiteMin = (arr: Float64Array) => {
        let m = Infinity;
        for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && arr[i] < m) m = arr[i];
        return Number.isFinite(m) ? m : null;
      };
      const finiteMax = (arr: Float64Array) => {
        let m = -Infinity;
        for (let i = 0; i < arr.length; i++) if (Number.isFinite(arr[i]) && arr[i] > m) m = arr[i];
        return Number.isFinite(m) ? m : null;
      };
      const minK = finiteMin(rf.k);
      const minMu = finiteMin(rf.mu);
      const maxG = finiteMax(rf.gmaxDb);
      if (minK !== null) table.extra.push({ name: "Min Rollett K", tip: "K > 1 with |Δ| < 1 means unconditionally stable", value: Number(minK.toPrecision(4)).toString() });
      if (minMu !== null) table.extra.push({ name: "Min stability µ", tip: "µ > 1 is necessary and sufficient for unconditional stability", value: Number(minMu.toPrecision(4)).toString() });
      if (maxG !== null) table.extra.push({ name: "Max Gmax / MSG", tip: "Maximum available / stable gain", value: fmtValue(maxG, "dB") });
      let bestRl = -Infinity;
      for (let i = 0; i < s11.re.length; i++) {
        const rl = returnLossDb(s11.re[i], s11.im[i]);
        if (Number.isFinite(rl) && rl > bestRl) bestRl = rl;
      }
      if (Number.isFinite(bestRl)) table.extra.push({ name: "Best S11 return loss", tip: "−20·log10(|S11|)", value: fmtValue(bestRl, "dB") });
    }
    const nf = fam?.columns.get("nf");
    if (nf && nf.re.length) {
      let minNf = Infinity;
      for (let i = 0; i < nf.re.length; i++) if (Number.isFinite(nf.re[i]) && nf.re[i] < minNf) minNf = nf.re[i];
      if (Number.isFinite(minNf)) table.extra.push({ name: "Min Noise Figure (NF)", tip: "Lowest RF noise figure over the sweep", value: fmtValue(minNf, "dB") });
    }
    table.extra.push(...spSummary(set, rf.z0, (v, unit) => fmtValue(v, unit)));
    return table;
  }

  const curves = all.slice(0, MAX_COLUMNS);
  table.columns = curves.map((c) => ({ label: name(c), curve: c }));

  if (set.kind === "noise") {
    row("RMS in range", "Square root of the integrated power density over the range", curves.map((c) => fmtValue(integrateNoise(c.rx, c.ry, from, to), "V")));
    const total = (c: Curve) => set.families[c.family].totals?.[c.signal === 0 && set.variables.includes("onoise_spectrum") ? "onoise_total" : "inoise_total"];
    row("RMS, whole run", "The simulator's own total over the whole frequency range", curves.map((c) => fmtValue(total(c), "V")));
    row("Density at start", "Noise density at the lowest frequency of the range", curves.map((c) => fmtValue(Math.sqrt(integrateDensityAt(c, from)), c.unit)));
    return table;
  }

  if (set.kind === "tran") {
    const st = curves.map((c) => stats(c.rx, c.ry, from, to));
    row("Min", "Lowest value", st.map((s, i) => fmtValue(s?.min, curves[i].unit)));
    row("Max", "Highest value", st.map((s, i) => fmtValue(s?.max, curves[i].unit)));
    row("Pk-Pk", "Highest minus lowest", st.map((s, i) => fmtValue(s ? s.max - s.min : null, curves[i].unit)));
    row("Mean", "Time-weighted average", st.map((s, i) => fmtValue(s?.mean, curves[i].unit)));
    row("RMS", "Root mean square", st.map((s, i) => fmtValue(s?.rms, curves[i].unit)));
    row("Freq", "From the 50 % rising crossings", st.map((s) => fmtValue(s?.period ? 1 / s.period : null, "Hz")));
    row("Period", "From the 50 % rising crossings", st.map((s) => fmtValue(s?.period, "s")));
    row("Duty", "Share of a period above 50 %", st.map((s) => (s?.duty != null ? `${(s.duty * 100).toFixed(2)} %` : "–")));
    row("Rise", "10 % to 90 %, first rising edge", st.map((s) => fmtValue(s?.rise, "s")));
    row("Fall", "90 % to 10 %, first falling edge", st.map((s) => fmtValue(s?.fall, "s")));
    // Propagation delay between the first two signals, per family.
    const arrow = (d: "rise" | "fall") => (d === "rise" ? "↑" : "↓");
    for (const a of all.filter((c) => c.signal === 0).slice(0, 4)) {
      const b = all.find((c) => c.signal === 1 && c.family === a.family);
      if (!b) continue;
      for (const d of delays(a.rx, a.ry, b.ry, from, to)) {
        table.extra.push({ name: `Delay ${a.label}${arrow(d.from)} → ${b.label}${arrow(d.to)}${many && a.familyLabel ? ` · ${a.familyLabel}` : ""}`, tip: "Between the 50 % crossings of the first two signals", value: fmtValue(d.time, "s") });
      }
    }
    return table;
  }

  // DC sweep, or operating points against a swept value.
  const inside = curves.map((c) => {
    const ys: number[] = [];
    const xs: number[] = [];
    c.rx.forEach((x, i) => {
      if (x >= from && x <= to) {
        xs.push(x);
        ys.push(c.ry[i]);
      }
    });
    return { xs, ys };
  });
  const min = (a: number[]) => (a.length ? a.reduce((m, v) => (v < m ? v : m), Infinity) : null);
  const max = (a: number[]) => (a.length ? a.reduce((m, v) => (v > m ? v : m), -Infinity) : null);
  row("Min", "Lowest value", inside.map((p, i) => fmtValue(min(p.ys), curves[i].unit)));
  row("Max", "Highest value", inside.map((p, i) => fmtValue(max(p.ys), curves[i].unit)));
  if (set.x.name === "Monte Carlo run") {
    const mean = (a: number[]) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    const sd = (a: number[]) => {
      const m = mean(a);
      return m === null || a.length < 2 ? null : Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1));
    };
    row("Mean", "Average over the runs", inside.map((p, i) => fmtValue(mean(p.ys), curves[i].unit, 5)));
    row("Std dev", "Sample standard deviation over the runs", inside.map((p, i) => fmtValue(sd(p.ys), curves[i].unit)));
  } else {
    row("Pk-Pk", "Highest minus lowest", inside.map((p, i) => fmtValue(p.ys.length ? max(p.ys)! - min(p.ys)! : null, curves[i].unit)));
    const steepest = inside.map((p) => {
      let best: { slope: number; at: number } | null = null;
      for (let i = 1; i < p.xs.length; i++) {
        const dx = p.xs[i] - p.xs[i - 1];
        if (dx === 0) continue;
        const slope = (p.ys[i] - p.ys[i - 1]) / dx;
        if (!best || Math.abs(slope) > Math.abs(best.slope)) best = { slope, at: (p.xs[i] + p.xs[i - 1]) / 2 };
      }
      return best;
    });
    const per = set.x.unit || "step";
    row("Steepest slope", `Largest change per ${per}, between neighbouring points`, steepest.map((s, i) => (s ? `${fmtValue(s.slope, curves[i].unit)}/${per}` : "–")));
    row("at", "Where the steepest slope is", steepest.map((s) => fmtValue(s?.at, set.x.unit)));
  }
  return table;
}

/** Measurement table for FFT spectrum results: Fundamental, THD, SNR, SNDR, SFDR, ENOB. */
export function measureFft(results: { curve: Curve; fft: FftResult }[], scope: string): MeasureTable | null {
  const cols = results.slice(0, MAX_COLUMNS);
  if (!cols.length) return null;
  const table: MeasureTable = {
    scope: `FFT · ${scope}`,
    columns: cols.map((r) => ({ label: r.curve.label, curve: r.curve })),
    rows: [],
    extra: [],
  };
  const row = (n: string, tip: string, cells: string[]) => table.rows.push({ name: n, tip, cells });
  row("Fundamental", "Frequency of the strongest tone", cols.map((r) => fmtValue(r.fft.metrics?.fundamentalFreq, "Hz")));
  row("Fund. level", "Peak amplitude in dB", cols.map((r) => fmtValue(r.fft.metrics?.fundamentalDb, "dB")));
  row("THD", "Total harmonic distortion (harmonics 2..10)", cols.map((r) => fmtValue(r.fft.metrics?.thd, "dB")));
  row("SNR", "Signal-to-noise ratio", cols.map((r) => fmtValue(r.fft.metrics?.snr, "dB")));
  row("SNDR", "Signal-to-noise-and-distortion ratio (SINAD)", cols.map((r) => fmtValue(r.fft.metrics?.sndr, "dB")));
  row("SFDR", "Spurious-free dynamic range", cols.map((r) => fmtValue(r.fft.metrics?.sfdr, "dB")));
  row("ENOB", "Effective number of bits: (SNDR − 1.76) / 6.02", cols.map((r) => (r.fft.metrics?.enob != null ? `${r.fft.metrics.enob.toFixed(2)} bits` : "–")));
  return table;
}

/** Power density (unit²/Hz) of a noise curve at frequency f, interpolated on the log-log curve. */
function integrateDensityAt(c: Curve, f: number): number {
  const lx = log10(Math.min(Math.max(f, c.rx[0]), c.rx[c.rx.length - 1]));
  const xs = c.rx.map(log10);
  let i = 1;
  while (i < xs.length - 1 && xs[i] < lx) i++;
  const t = xs[i] === xs[i - 1] ? 0 : (lx - xs[i - 1]) / (xs[i] - xs[i - 1]);
  const ly = log10(c.ry[i - 1]) + t * (log10(c.ry[i]) - log10(c.ry[i - 1]));
  return (10 ** ly) ** 2;
}
