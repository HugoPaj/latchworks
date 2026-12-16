// Xyce's runs and results as ngspice's (the deck itself is `adaptForXyce` in core/simulators.ts).
//
// Xyce runs one analysis per netlist: with `.tran` and `.ac` it stops ("Analysis type TRAN and print
// type AC are inconsistent"), and with `.op` beside a `.dc` or `.ac` it writes the sweep alone, so
// the operating point is lost. `xyceAnalysisNetlists` cuts an ngspice netlist into one per analysis,
// run one after another, their plots joined in the netlist's order.
//
// Its results differ from ngspice's in names: `out` for `v(out)`, `v1#branch` for `i(v1)`,
// `x1:mid` for `v(x1.mid)`, an operating point written as a one-point DC sweep with a `sweep`
// column, and its device-internal nodes (`m:xm1:…_drainprime`), which ngspice does not save and are
// left as they are. Noise comes as `.NOISE.prn` in V²/Hz; ngspice gives V/√Hz and the integrated
// totals (`xyceNoisePlots`). `normalizeXycePlots` renames, in each reader's plot shape.

import type { Plot } from "./simulators.ts";
import { integrateDensity, PLOT_NAMES, sweepVariable, type VacaskAnalysis } from "./simulator-vacask.ts";

type Kind = VacaskAnalysis["kind"] | "sp";
export interface XyceAnalysis {
  kind: Kind;
  sweeps?: VacaskAnalysis["sweeps"];
}

const ANALYSIS = /^\.(op|tran|ac|dc|noise|sp)\b/i;

/** The ngspice netlist as one netlist per analysis, in order, each with everything else kept. */
export function xyceAnalysisNetlists(netlist: string): string[] {
  const lines = netlist.split("\n");
  let control = false;
  const spans: { start: number; end: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const low = lines[i].trim().toLowerCase();
    if (low.startsWith(".control")) control = true;
    else if (low.startsWith(".endc")) control = false;
    else if (!control && ANALYSIS.test(low)) {
      let end = i;
      while (end + 1 < lines.length && /^\s*\+/.test(lines[end + 1])) end++;
      spans.push({ start: i, end });
      i = end;
    }
  }
  if (spans.length <= 1) return [netlist];
  return spans.map((keep) => lines.filter((_, i) => (i >= keep.start && i <= keep.end) || !spans.some((s) => i >= s.start && i <= s.end)).join("\n"));
}

/** The analysis of one of `xyceAnalysisNetlists`' netlists (null with none). */
export function xyceAnalysisOf(netlist: string): XyceAnalysis | null {
  let control = false;
  let line: string | undefined;
  for (const raw of netlist.split("\n")) {
    const low = raw.trim().toLowerCase();
    if (low.startsWith(".control")) control = true;
    else if (low.startsWith(".endc")) control = false;
    else if (!control && ANALYSIS.test(low)) {
      line = raw.trim();
      break;
    }
  }
  if (!line) return null;
  const kind = line.slice(1).split(/\s+/)[0].toLowerCase() as Kind;
  if (kind !== "dc") return { kind };
  const what = (line.split(/\s+/)[1] ?? "").toLowerCase();
  return { kind, sweeps: what === "temp" ? "temp" : what.startsWith("i") ? "i" : "v" };
}

/** One of Xyce's result names as ngspice writes it, with its type. */
export function xyceVariableName(name: string, type: string): { name: string; type: string } {
  const low = name.toLowerCase();
  if (low === "time" || low === "frequency" || /[()]/.test(low)) return { name: low, type };
  const branch = /^(.*)#branch$/.exec(low);
  if (branch) return { name: `i(${branch[1].replace(/:/g, ".")})`, type: "current" };
  // A device's own internal node (`m:xm1:sky130_fd_pr__nfet_01v8_drainprime`): no ngspice name.
  if (/^[a-wyz]:/.test(low)) return { name: low, type };
  if (/^[^\s]+$/.test(low)) return { name: `v(${low.replace(/:/g, ".")})`, type: "voltage" };
  return { name: low, type };
}

export interface XycePlotLike {
  name: string;
  points: number;
  data: Float64Array[];
}

/**
 * One run's plots under ngspice's names: its operating point (written as a one-point DC sweep)
 * as "Operating Point" without the sweep column, a DC sweep's first column named as ngspice names
 * it, every other variable renamed in place. Plots from Xyce's text tables pass as they are.
 */
export function normalizeXycePlots<P extends XycePlotLike>(
  plots: P[],
  analysis: XyceAnalysis | null,
  vars: (p: P) => { name: string; type: string }[],
  make: (template: P, name: string, variables: { name: string; type: string }[], data: Float64Array[]) => P,
): P[] {
  return plots.map((p) => {
    // Only the raw file's plots: the text tables (harmonic balance, noise, S-parameters) are named already.
    if (!/^(dc transfer characteristic|transient analysis|ac analysis)$/i.test(p.name)) return p;
    const list = vars(p);
    const renamed = list.map((v) => xyceVariableName(v.name, v.type));
    const isSweep = /^dc transfer/i.test(p.name) && list[0]?.name.toLowerCase() === "sweep";
    if (isSweep && analysis?.kind === "op") return make(p, PLOT_NAMES.op, renamed.slice(1), p.data.slice(1));
    if (isSweep && analysis?.kind === "dc") return make(p, p.name, [sweepVariable(analysis.sweeps), ...renamed.slice(1)], p.data);
    return make(p, p.name, renamed, p.data);
  });
}

/** The core's plots (core/rawfile.ts) under ngspice's names. */
export function normalizeXyceRawPlots(plots: Plot[], analysis: XyceAnalysis | null): Plot[] {
  return normalizeXycePlots(
    plots,
    analysis,
    (p) => p.variables,
    (p, name, variables, data) => {
      const plot: Plot = { ...p, name, variables, data, points: data[0]?.length ?? p.points };
      if (p.imag && data !== p.data) plot.imag = p.imag.slice(p.data.length - data.length);
      return plot;
    },
  );
}

/**
 * Xyce's noise table (`Index FREQ INOISE ONOISE`, densities in V²/Hz) as ngspice's two plots: the
 * spectra in V/√Hz ("Noise Spectral Density Curves") and the totals over the sweep ("Integrated
 * Noise", by the same power-law integration ngspice uses).
 */
export function xyceNoisePlots(freq: Float64Array, columns: { name: string; psd: Float64Array }[]): Plot[] {
  const spectra = columns.map((c) => ({ name: `${c.name}_spectrum`, data: Float64Array.from(c.psd, (x) => Math.sqrt(Math.max(0, x))) }));
  return [
    {
      title: "Noise analysis",
      name: PLOT_NAMES.noise,
      variables: [{ name: "frequency", type: "frequency" }, ...spectra.map((s) => ({ name: s.name, type: "voltage-density" }))],
      points: freq.length,
      data: [freq, ...spectra.map((s) => s.data)],
    },
    {
      title: "Noise analysis",
      name: "Integrated Noise",
      variables: columns.map((c) => ({ name: `v(${c.name}_total)`, type: "voltage" })),
      points: 1,
      data: columns.map((c) => Float64Array.of(Math.sqrt(integrateDensity(freq, c.psd)))),
    },
  ];
}
