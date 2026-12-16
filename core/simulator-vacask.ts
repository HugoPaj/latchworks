// VACASK (https://codeberg.org/arpadbuermen/VACASK) as a Latchworks engine.
//
// VACASK 0.3.4 reads ngspice netlists itself, as a foreign include (`include "…" lang=ngspice`):
// it translates the models, subcircuits and instances (binned MOS cards, `.lib` sections, `m=`,
// `temper`, OSDI masters loaded for the devices that name them), but only below a native deck,
// which holds the ground, the options and the analyses. So the adapter does not translate the
// circuit: it writes the netlist as the ngspice file `circuit.spice`, carried in the deck as an
// `embed` block, and a native deck around it with the analyses. A backend writes the embedded
// files out before starting VACASK (`vacaskEmbeddedFiles`), since VACASK itself extracts them
// only after it has parsed the deck, too late for the include.
//
// What VACASK 0.3.4's ngspice reader gets wrong, worked round here or refused with what to do:
// - a PWL source does not parse (it writes `wave=[0 0 1n 1]` without commas): such a source at
//   the top level is written in the native deck instead;
// - an integer literal past 2^31 − 1 wraps round: written in exponent form (`bigIntegers`);
// - `.option scale` is ignored: it becomes the native option `scale`;
// - an RF port's `portnum N z0 Z` is misread: written as the source and its Z0 in series;
// - a behavioural source's unbraced expression with spaces (`V = a + b`) does not parse: braced;
// - a pulse or sine source's operating point is its waveform's value at time zero, not its `dc`
//   (ngspice takes `dc` for `.op` and the time-zero value for a transient): warned when they differ;
// - switches (S, W), `.func`, XSPICE (A) and mutual inductance (K) are not read: warned;
// - `.if` / `.else` blocks inside a subcircuit are dropped whole, both branches, silently: a
//   package whose models use them says so in `simulator.engines.vacask.unsupported`.
//
// Its results differ from ngspice's in names only: `out` for `v(out)`, `v1:flow(br)` for
// `i(v1)`, `x1:mid` for `v(x1.mid)`, an AC plot called "AC Small Signal Analysis", a DC sweep
// written as operating points against the sweep's name, and noise as the output power spectral
// density with the power gain from the input. `normalizeVacaskPlots` gives them ngspice's names
// and units (noise as V/√Hz spectra and integrated totals), so every reader of a run reads them.

import { parseEng } from "./format.ts";
import type { Plot } from "./simulators.ts";

/** The ngspice netlist's name beside the deck. */
export const VACASK_BODY = "circuit.spice";

export interface VacaskAdaptOptions {
  threads?: number;
  /** Harmonic balance was asked for: VACASK's own hb is not driven yet, so the transient stays. */
  hb?: unknown;
}

export interface VacaskAdapted {
  engine: "vacask";
  netlist: string;
  warnings: string[];
}

/** One analysis of the deck, in the order VACASK runs them (and writes `<name>.raw`). */
export interface VacaskAnalysis {
  name: string;
  kind: "op" | "tran" | "ac" | "dc" | "noise";
  /** For a DC sweep: what it sweeps, for the name of its first column. */
  sweeps?: "v" | "i" | "temp";
}

/** ngspice joins a `+` line onto the one before; so do we, keeping comments where they are. */
function joinLines(netlist: string): string[] {
  const out: string[] = [];
  for (const raw of netlist.replace(/\r\n/g, "\n").split("\n")) {
    if (/^\s*\+/.test(raw) && out.length) out[out.length - 1] += " " + raw.replace(/^\s*\+/, "").trim();
    else out.push(raw);
  }
  return out;
}

/** Integers past 2^31 − 1 in exponent form: VACASK 0.3.4 reads a longer integer literal as a 32-bit one (2400000000 Hz as a negative frequency). */
export const bigIntegers = (s: string) => s.replace(/(?<![\w.])(\d{10,})(?![\w.])/g, (d) => (Number(d) > 2147483647 ? Number(d).toExponential() : d));

/** `{expr}` → `(expr)`, VACASK's expression syntax. */
const nativeExpr = (s: string) => s.replace(/\{([^}]*)\}/g, "($1)");

// A list of names and values is heterogeneous: VACASK takes it as `{…}` (a `[…]` holds one type).
const listOf = (pairs: [string, string][]) => `{${pairs.map(([n, v]) => `"${n.toLowerCase()}", ${nativeExpr(v)}`).join(", ")}}`;

/**
 * An RF port (`V… p n … portnum N z0 Z …`) as ngspice runs it, a source behind its Z0 in every
 * analysis, written as a plain source and a resistor: VACASK's reader misreads `portnum`.
 */
function portAsSource(line: string): string[] | null {
  const m = /^(v\S*)\s+(\S+)\s+(\S+)\s+(.*)$/i.exec(line.trim());
  if (!m || !/\bportnum\b/i.test(m[4])) return null;
  const z0 = /\bz0\s*=?\s*([^\s]+)/i.exec(m[4])?.[1] ?? "50";
  const rest = m[4].replace(/\bportnum\s*=?\s*\S+/i, " ").replace(/\bz0\s*=?\s*\S+/i, " ").replace(/\s+/g, " ").trim();
  const inner = `_vport_${m[1].toLowerCase()}`;
  return [`${m[1]} ${inner} ${m[3]} ${rest}`, `R${m[1]}_z0 ${m[2]} ${inner} ${z0}`];
}

/** VACASK's reader takes a pulse or sine source's value at time zero for the operating point, not its `dc`. */
function dcUnlikeStart(line: string): string | null {
  const dc = /\bdc\s+([^\s(]+)/i.exec(line)?.[1];
  const wave = /\b(pulse|sin)\s*\(\s*([^\s,)]+)/i.exec(line);
  if (dc === undefined || !wave) return null;
  const [a, b] = [parseEng(dc), parseEng(wave[2])];
  if (a === null || b === null || a === b) return null;
  return `VACASK sets ${line.split(/\s+/)[0]} to its ${wave[1].toLowerCase()}'s first value (${wave[2]}) at the operating point, not its DC value (${dc}). Make the two the same, or choose ngspice.`;
}

/** `B1 n 0 V = a + b` → `B1 n 0 V={a + b}`: VACASK's reader and Xyce take an unbraced expression only without spaces. */
export function bracedBehavioural(line: string): string {
  const m = /^(b\S*\s+\S+\s+\S+\s+)([vi])\s*=\s*(.*)$/i.exec(line.trim());
  if (!m || /^[{']/.test(m[3])) return line;
  return `${m[1]}${m[2]}={${m[3].trim()}}`;
}

/** `.ic v(a)=1 v(b)=0` → [["a","1"],["b","0"]]. */
const nodeValues = (line: string): [string, string][] => [...line.matchAll(/v\(\s*([^)\s,]+)\s*\)\s*=\s*(\{[^}]*\}|[^\s]+)/gi)].map((m) => [m[1], m[2]]);

/** A top-level V or I source with a PWL waveform, rewritten as a native VACASK source; null when it is not one. */
function nativePwlSource(line: string): string | null {
  const m = /^([vi]\S*)\s+(\S+)\s+(\S+)\s+(.*)$/i.exec(line.trim());
  if (!m) return null;
  const [, name, np, nn, rest] = m;
  const pwl = /\bpwl\s*\(([^)]*)\)/i.exec(rest);
  if (!pwl) return null;
  const params: string[] = [`type="pwl"`, `wave=[${pwl[1].trim().split(/[\s,]+/).filter(Boolean).map(nativeExpr).join(", ")}]`];
  const outside = rest.replace(pwl[0], " ");
  const dc = /\bdc\s+([^\s]+)/i.exec(outside)?.[1];
  if (dc) params.push(`dc=${nativeExpr(dc)}`);
  const ac = /\bac\s+([^\s]+)(?:\s+([-+]?[0-9.][^\s]*))?/i.exec(outside);
  if (ac) params.push(`mag=${nativeExpr(ac[1])}`);
  if (ac?.[2] !== undefined && Number(ac[2]) !== 0) params.push(`phase=${nativeExpr(ac[2])}`);
  return `${name.toLowerCase()} (${np.toLowerCase()} ${nn.toLowerCase()}) ${name[0].toLowerCase() === "i" ? "isource" : "vsource"} ${params.join(" ")}`;
}

function analysisOf(line: string, index: number, nodeset: string, ic: string, warnings: string[]): { lines: string[]; analysis: VacaskAnalysis } | null {
  const p = line.trim().split(/\s+/);
  const kind = p[0].toLowerCase();
  const ns = nodeset ? ` nodeset=${nodeset}` : "";
  if (kind === ".op") {
    const name = `op${index}`;
    return { lines: [`  analysis ${name} op${ns}`], analysis: { name, kind: "op" } };
  }
  if (kind === ".tran") {
    const name = `tran${index}`;
    const uic = /\buic\b/i.test(line);
    const [step, stop] = [p[1], p[2]];
    const max = p[4] && !/uic/i.test(p[4]) ? ` maxstep=${p[4]}` : "";
    return {
      lines: [`  analysis ${name} tran step=${step} stop=${stop}${max} icmode="${uic ? "uic" : "op"}"${ic ? ` ic=${ic}` : ""}${!uic ? ns : ""}`],
      analysis: { name, kind: "tran" },
    };
  }
  if (kind === ".ac") {
    const name = `ac${index}`;
    const [scale, points, start, stop] = p.slice(1);
    const mode = scale.toLowerCase() === "lin" ? "lin" : scale.toLowerCase() === "oct" ? "oct" : "dec";
    return { lines: [`  analysis ${name} ac from=${start} to=${stop} mode="${mode}" points=${points}${ns}`], analysis: { name, kind: "ac" } };
  }
  if (kind === ".dc") {
    const name = `dc${index}`;
    const [src, start, stop, step] = p.slice(1);
    if (p.length > 5) warnings.push("VACASK: only the first variable of a nested DC sweep is run. Run the second as an outer sweep, or choose ngspice.");
    const low = src.toLowerCase();
    const sweep = low === "temp" ? `  sweep s${index} option="temp" from=${start} to=${stop} step=${step}` : `  sweep s${index} instance="${low}" parameter="dc" from=${start} to=${stop} step=${step}`;
    return { lines: [sweep, `    analysis ${name} op${ns}`], analysis: { name, kind: "dc", sweeps: low === "temp" ? "temp" : low.startsWith("i") ? "i" : "v" } };
  }
  if (kind === ".noise") {
    const name = `noise${index}`;
    const out = /v\(\s*([^),\s]+)\s*(?:,\s*([^)\s]+)\s*)?\)/i.exec(line);
    if (!out) {
      warnings.push(`VACASK: the noise analysis "${line.trim()}" names no output voltage v(…), so it was left out.`);
      return null;
    }
    if (out[2] && out[2] !== "0") warnings.push(`VACASK: noise is measured at ${out[1]} against ground, not against ${out[2]}. Choose ngspice for a differential output.`);
    const [input, scale, points, start, stop] = line.slice(out.index + out[0].length).trim().split(/\s+/);
    const mode = (scale ?? "dec").toLowerCase();
    return { lines: [`  analysis ${name} noise out="${out[1].toLowerCase()}" in="${(input ?? "").toLowerCase()}" from=${start} to=${stop} mode="${mode}" points=${points}${ns}`], analysis: { name, kind: "noise" } };
  }
  return null;
}

const NOT_READ: Record<string, string> = {
  s: "voltage-controlled switch",
  w: "current-controlled switch",
  a: "XSPICE code model",
  k: "mutual inductance",
};

/**
 * Rewrites an ngspice netlist (as the netlister writes it) as a VACASK deck: the circuit as an
 * embedded ngspice file read with `lang=ngspice`, the analyses in a native control block.
 */
export function adaptForVacask(netlist: string, opts: VacaskAdaptOptions = {}): VacaskAdapted {
  const warnings: string[] = [];
  const body: string[] = [];
  const native: string[] = [];
  const pending: string[] = [];
  const options: string[] = [];
  const icPairs: [string, string][] = [];
  const nodesetPairs: [string, string][] = [];
  let title = "";
  let inControl = false;
  const open: string[] = [];
  let usesNative = false;
  for (const written of joinLines(netlist)) {
    const raw = written.trimStart().startsWith("*") ? written : bigIntegers(written);
    const line = raw.trim();
    const low = line.toLowerCase();
    if (!title) {
      title = line.replace(/^\*\s*/, "") || "circuit";
      body.push(line.startsWith("*") ? line : `* ${line}`);
      continue;
    }
    if (inControl) {
      if (low.startsWith(".endc")) inControl = false;
      continue;
    }
    if (low.startsWith(".control")) {
      inControl = true;
      warnings.push("VACASK: the netlist's .control block is ngspice's own and was left out.");
      continue;
    }
    if (!line || line.startsWith("*")) {
      body.push(raw);
      continue;
    }
    if (low === ".end" || low.startsWith(".save") || low.startsWith(".probe") || low.startsWith(".print") || low.startsWith(".meas")) continue;
    if (low.startsWith(".subckt")) open.push(line.split(/\s+/)[1] ?? "?");
    if (low.startsWith(".ends")) open.pop();
    const depth = open.length;
    if (low.startsWith(".temp")) {
      options.push(`temp=${nativeExpr(line.split(/\s+/)[1] ?? "27")}`);
      continue;
    }
    if (low.startsWith(".option")) {
      for (const kv of line.replace(/^\.options?\s*/i, "").split(/\s+/).filter(Boolean)) {
        const [k, v] = kv.split("=");
        const key = k.toLowerCase();
        if (key === "scale" && v) options.push(`scale=${v.replace(/u$/i, "e-6").replace(/n$/i, "e-9")}`);
        else if (["reltol", "abstol", "vntol", "gmin", "tnom"].includes(key) && v) options.push(`${key}=${v}`);
        else warnings.push(`VACASK: option ${kv} has no VACASK equivalent and was left out.`);
      }
      continue;
    }
    if (low.startsWith(".ic") || low.startsWith(".nodeset")) {
      if (depth > 0) {
        warnings.push(`VACASK takes ${low.startsWith(".ic") ? "initial conditions" : "node sets"} at the top level only, so "${line}" inside subcircuit ${open[open.length - 1]} was left out. Give it on a top-level net, or choose ngspice.`);
        continue;
      }
      (low.startsWith(".ic") ? icPairs : nodesetPairs).push(...nodeValues(line));
      continue;
    }
    if (/^\.(op|tran|ac|dc|noise)\b/.test(low)) {
      if (opts.hb && low.startsWith(".tran")) warnings.push("VACASK: harmonic balance is not run on VACASK from Latchworks yet; the transient analysis was run instead. Choose Xyce for harmonic balance.");
      pending.push(line);
      continue;
    }
    if (/^\.(pz|sp|hb|pss|sens|tf|disto|four)\b/.test(low)) {
      warnings.push(`VACASK: ${line.split(/\s+/)[0]} is not run on VACASK and was left out. Choose ngspice under Simulate → Analyses → Advanced → Engine for it.`);
      continue;
    }
    if (low.startsWith(".func")) {
      warnings.push(`VACASK does not read .func ("${line}"). Write the expression out where it is used, or choose ngspice.`);
      continue;
    }
    const letter = low[0];
    if (NOT_READ[letter]) {
      warnings.push(`VACASK: ${line.split(/\s+/)[0]} (${NOT_READ[letter]}) is not read by VACASK's ngspice reader, so the run leaves it out. Choose ngspice under Simulate → Analyses → Advanced → Engine to simulate it.`);
      continue;
    }
    const start = letter === "v" || letter === "i" ? dcUnlikeStart(line) : null;
    if (start) warnings.push(start);
    const port = letter === "v" ? portAsSource(line) : null;
    const [source, ...beside] = port ?? [line];
    if ((letter === "v" || letter === "i") && /\bpwl\s*\(/i.test(source)) {
      const n = depth === 0 ? nativePwlSource(source) : null;
      if (n) {
        native.push(n);
        body.push(...beside);
        usesNative = true;
        continue;
      }
      warnings.push(`VACASK cannot read the PWL source "${line.split(/\s+/)[0]}" inside a subcircuit. Move it to the top level, or choose ngspice.`);
      continue;
    }
    if (port) {
      body.push(...port);
      continue;
    }
    body.push(letter === "b" ? bracedBehavioural(raw) : raw);
  }
  const nodeset = nodesetPairs.length ? listOf(nodesetPairs) : "";
  const ic = icPairs.length ? listOf(icPairs) : "";
  const analyses: string[] = [];
  pending.forEach((line, i) => {
    const a = analysisOf(line, i + 1, nodeset, ic, warnings);
    if (a) analyses.push(...a.lines);
  });
  if (!analyses.length) warnings.push("VACASK: no analysis could be carried over, so nothing was run. Add an operating point, DC, AC, noise or transient analysis.");
  const deck = [
    `// ${title}`,
    "ground 0",
    `include "${VACASK_BODY}" lang=ngspice`,
    ...(usesNative ? ["model vsource vsource", "model isource isource", ...native] : []),
    "",
    "control",
    `  options rawfile="binary"${options.length ? " " + options.join(" ") : ""}`,
    ...(opts.threads && opts.threads > 1 ? [`  options nthreads=${Math.round(opts.threads)}`] : []),
    ...analyses,
    "endc",
    "",
    `embed "${VACASK_BODY}" <<<FILE`,
    ...body,
    ".end",
    ">>>FILE",
    "",
  ];
  return { engine: "vacask", netlist: deck.join("\n"), warnings };
}

/** The files a deck carries in `embed "<name>" <<<FILE … >>>FILE` blocks, to write beside it before VACASK starts. */
export function vacaskEmbeddedFiles(deck: string): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  const re = /^embed\s+"([^"/\\]+)"\s+<<<FILE\n([\s\S]*?)\n>>>FILE\s*$/gm;
  for (const m of deck.matchAll(re)) out.push({ name: m[1], text: m[2] + "\n" });
  return out;
}

/** The deck's analyses in the order VACASK runs them. */
export function vacaskAnalyses(deck: string): VacaskAnalysis[] {
  const out: VacaskAnalysis[] = [];
  let sweeps: VacaskAnalysis["sweeps"];
  const control = deck.slice(deck.indexOf("\ncontrol\n"), deck.indexOf("\nendc"));
  for (const line of control.split("\n")) {
    const s = /^\s*sweep\s+\S+\s+(?:option="temp"|instance="(\S)[^"]*")/.exec(line);
    if (s) sweeps = s[1] ? (s[1] === "i" ? "i" : "v") : "temp";
    const a = /^\s*analysis\s+(\S+)\s+(\S+)/.exec(line);
    if (!a) continue;
    const name = a[1];
    const kind: VacaskAnalysis["kind"] = name.startsWith("dc") ? "dc" : a[2] === "tran" ? "tran" : a[2] === "ac" ? "ac" : a[2] === "noise" ? "noise" : "op";
    out.push(kind === "dc" ? { name, kind, sweeps } : { name, kind });
    sweeps = undefined;
  }
  return out;
}

/** A plot as both the core and the app hold it: the names, and the values where they are here. */
export interface VacaskPlotLike {
  name: string;
  points: number;
  data: Float64Array[];
  imag?: Float64Array[];
}

/** ngspice's plot names per analysis (Xyce's and VACASK's results are renamed to them). */
export const PLOT_NAMES: Record<VacaskAnalysis["kind"], string> = {
  op: "Operating Point",
  tran: "Transient Analysis",
  ac: "AC Analysis",
  dc: "DC transfer characteristic",
  noise: "Noise Spectral Density Curves",
};

/** A DC sweep's first column as ngspice names it: `v(v-sweep)`, `i(i-sweep)` or `temp-sweep`. */
export function sweepVariable(sweeps: VacaskAnalysis["sweeps"] = "v"): { name: string; type: string } {
  if (sweeps === "temp") return { name: "temp-sweep", type: "temp-sweep" };
  return sweeps === "i" ? { name: "i(i-sweep)", type: "current" } : { name: "v(v-sweep)", type: "voltage" };
}

/** One of VACASK's result names as ngspice writes it, with its type. */
export function vacaskVariableName(name: string, first: boolean, analysis?: VacaskAnalysis): { name: string; type: string } {
  const low = name.toLowerCase();
  if (first && analysis?.kind === "tran") return { name: "time", type: "time" };
  if (first && (analysis?.kind === "ac" || analysis?.kind === "noise")) return { name: "frequency", type: "frequency" };
  if (first && analysis?.kind === "dc") return sweepVariable(analysis.sweeps);
  const flow = /^(.*):flow\(br\)$/.exec(low);
  if (flow) return { name: `i(${flow[1].replace(/:/g, ".")})`, type: "current" };
  if (/^[^()\s]+$/.test(low)) return { name: `v(${low.replace(/:/g, ".")})`, type: "voltage" };
  return { name: low, type: "notype" };
}

/** Power-law (log-log) integration of a spectral density over frequency, as ngspice integrates noise. */
export function integrateDensity(f: Float64Array, s: Float64Array): number {
  let total = 0;
  for (let i = 1; i < f.length; i++) {
    const [f1, f2, s1, s2] = [f[i - 1], f[i], s[i - 1], s[i]];
    if (!(f2 > f1)) continue;
    if (!(f1 > 0 && s1 > 0 && s2 > 0)) {
      total += ((s1 + s2) / 2) * (f2 - f1);
      continue;
    }
    const a = Math.log(s2 / s1) / Math.log(f2 / f1);
    total += Math.abs(a + 1) < 1e-9 ? s1 * f1 * Math.log(f2 / f1) : ((s1 * f1) / (a + 1)) * ((f2 / f1) ** (a + 1) - 1);
  }
  return total;
}

/**
 * VACASK's plots under ngspice's names, in the deck's analysis order: the variables renamed in
 * place (the app fetches large plots' columns by position later), and a noise plot turned into
 * ngspice's two, the V/√Hz spectra and the integrated totals.
 */
export function normalizeVacaskPlots<P extends VacaskPlotLike>(
  plots: P[],
  analyses: VacaskAnalysis[],
  vars: (p: P) => { name: string; type: string }[],
  make: (template: P, name: string, variables: { name: string; type: string }[], data: Float64Array[]) => P,
): P[] {
  const out: P[] = [];
  // Each plot to its analysis by kind, in order: an analysis that failed writes no file, so
  // position alone would pair the rest wrongly.
  const used = new Set<number>();
  const analysisOf = (p: P): VacaskAnalysis | undefined => {
    const n = p.name.toLowerCase();
    const first = vars(p)[0]?.name.toLowerCase() ?? "";
    const kind: VacaskAnalysis["kind"] | null = n.includes("transient") ? "tran" : n.includes("noise") ? "noise" : n.startsWith("ac") ? "ac" : n.includes("operating point") ? (/^s\d+$/.test(first) ? "dc" : "op") : null;
    const k = analyses.findIndex((a, i) => !used.has(i) && a.kind === kind);
    if (k < 0) return undefined;
    used.add(k);
    return analyses[k];
  };
  plots.forEach((p) => {
    const a = analysisOf(p);
    const list = vars(p);
    const renamed = list.map((v, k) => vacaskVariableName(v.name, k === 0, a));
    if (a?.kind === "noise") {
      const at = (n: string) => list.findIndex((v) => v.name.toLowerCase() === n);
      const [fi, oi, gi] = [0, at("onoise"), at("gain")];
      const f = p.data[fi];
      const on = p.data[oi];
      const g = gi >= 0 && p.data[gi]?.length === on.length ? p.data[gi] : undefined;
      if (oi < 0 || !f?.length || !on?.length) {
        out.push(make(p, PLOT_NAMES.noise, renamed, p.data));
        return;
      }
      const onoise = Float64Array.from(on, (x) => Math.sqrt(Math.max(0, x)));
      const inPsd = g ? Float64Array.from(on, (x, k) => (g[k] > 0 ? x / g[k] : NaN)) : undefined;
      const spectra: Float64Array[] = [f, onoise, ...(inPsd ? [Float64Array.from(inPsd, (x) => Math.sqrt(Math.max(0, x)))] : [])];
      const names = [
        { name: "frequency", type: "frequency" },
        { name: "onoise_spectrum", type: "voltage-density" },
        ...(inPsd ? [{ name: "inoise_spectrum", type: "voltage-density" }] : []),
      ];
      out.push(make(p, PLOT_NAMES.noise, names, spectra));
      const totals = [Float64Array.of(Math.sqrt(integrateDensity(f, on))), ...(inPsd ? [Float64Array.of(Math.sqrt(integrateDensity(f, inPsd)))] : [])];
      out.push(make(p, "Integrated Noise", [{ name: "v(onoise_total)", type: "voltage" }, ...(inPsd ? [{ name: "v(inoise_total)", type: "voltage" }] : [])], totals));
      return;
    }
    out.push(make(p, a ? PLOT_NAMES[a.kind] : p.name, renamed, p.data));
  });
  return out;
}

/** The core's plots (core/rawfile.ts) under ngspice's names. */
export function normalizeVacaskRawPlots(plots: Plot[], analyses: VacaskAnalysis[]): Plot[] {
  return normalizeVacaskPlots(
    plots,
    analyses,
    (p) => p.variables,
    (p, name, variables, data) => {
      const plot: Plot = { ...p, name, variables, data, points: data[0]?.length ?? p.points };
      if (data !== p.data) delete plot.imag;
      return plot;
    },
  );
}
