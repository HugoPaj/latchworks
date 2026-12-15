// Safe-operating-area (SOA) and analog tapeout linter: gate-oxide / junction overstress in
// the DC operating point and in transient peaks, current-mirror and differential-pair
// matching, bulk ties and floating gates, self-biased loops without a startup path, and
// electromigration current density of the routed metal and its contacts and vias (on the DC
// operating point's currents, derated to the wire temperature); and RF checks: two-port stability
// over an S-parameter sweep, AC-coupled nets left without a DC path, and RF port impedances.
//
// PDK-agnostic: voltage limits come from each device's ratings and supply domain in the
// PDK package; nothing here names a specific PDK. Pure: runs in the UI and in Node.

import { eng } from "./format.ts";
import { LAYER, type LayerName, type LayoutCell, type LayoutRect } from "./layout.ts";
import { resolveValue, type Circuit, type DeviceInstance, type SourceInstance } from "./netlist.ts";
import { CUTOFF_CURRENT, mosRegion, opPlan, readOp, type OpValues } from "./oppoint.ts";
import { findDevice, type Pdk, type PdkDevice } from "./pdk.ts";
import { flattenCircuit, type FlatDevice } from "./sensitivity.ts";
import type { PlotLike } from "./optimizer.ts";
import { irDrop, formatVolts, type IrDropReport } from "./ir-drop.ts";
import { emLimits } from "./em-check.ts";
import { twoPortMetrics, type ComplexSeries } from "./rf.ts";

export type LintSeverity = "error" | "warning" | "info";
export type LintCategory = "soa" | "matching" | "bulk" | "bias" | "em" | "ir" | "rf";

export interface AnalogLintFinding {
  /** Stable id: category, rule and subject. */
  id: string;
  severity: LintSeverity;
  category: LintCategory;
  /** Rule key, e.g. "soa-dc-vgs", "mirror-l". */
  rule: string;
  /** Device path ("M1", "B1/M2") the finding is about. */
  device?: string;
  /** Other devices involved (matched group members). */
  devices?: string[];
  net?: string;
  value?: number;
  limit?: number;
  unit?: string;
  message: string;
  fix: string;
}

export interface AnalogLintReport {
  findings: AnalogLintFinding[];
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    total: number;
    byCategory: Record<LintCategory, number>;
  };
  /** What was checked, so an empty report can say why. */
  checked: { devices: number; dc: boolean; transient: boolean; layout: boolean };
  /** Static IR drop of the supply nets (with a layout and device currents). */
  irDrop?: IrDropReport;
}

export interface LintTransient {
  time: ArrayLike<number>;
  /** Flattened net name -> voltage waveform (same length as time). */
  nets: Record<string, ArrayLike<number>>;
}

export interface AnalogLintOptions {
  /** Fraction of the rated voltage that gives a warning (default 1.0). */
  warnFraction?: number;
  /** Fraction of the rated voltage that gives an error (default 1.1). */
  errorFraction?: number;
  /** Electromigration limits per metal layer, mA per µm of width (overrides the defaults). */
  emLimits?: Partial<Record<LayerName, number>>;
  /** Electromigration limits per contact or via layer, mA per cut (overrides the defaults). */
  emCutLimits?: Partial<Record<LayerName, number>>;
  /** Wire temperature for the electromigration limits (°C); default the limits' own (the package's, else 110 °C). */
  temperature?: number;
  /** Extra nets to treat as supply rails. */
  supplyNets?: string[];
  /** Nets driven from outside the circuit (cell ports), never "floating". */
  ports?: string[];
  /** Largest width ratio inside a current mirror before it is reported (default 20). */
  maxMirrorRatio?: number;
  /** Allowed static IR drop on a supply net, as a fraction of the supply (default 0.05). */
  irDropFraction?: number;
  /** Least |VDS| − VDSAT of a transistor in saturation before it is reported, V (default 0.05). */
  headroomMin?: number;
}

export interface AnalogLintInput {
  circuit: Circuit;
  pdk: Pdk;
  /** Device operating points (core/oppoint.ts readOp). */
  op?: OpValues[] | null;
  /** DC operating point voltage of each flattened net ("0" is ground). */
  netVoltages?: Record<string, number> | null;
  transient?: LintTransient | null;
  layout?: LayoutCell | null;
  /** Current a net's metal carries (A); derived from the operating point when left out. */
  netCurrents?: Record<string, number>;
  /** Current through each device (A), by path; read from `op` when left out. */
  deviceCurrents?: Record<string, number>;
  options?: AnalogLintOptions;
  /** Two-port S-parameters (ports 1 and 2) over frequency, for the RF stability check. */
  sp?: { freq: ArrayLike<number>; s11: ComplexSeries; s12: ComplexSeries; s21: ComplexSeries; s22: ComplexSeries } | null;
}

// ---------- helpers ----------

interface Mos {
  flat: FlatDevice;
  path: string;
  dev: PdkDevice;
  kind: "nmos" | "pmos";
  d: string;
  g: string;
  s: string;
  b: string | null;
  w: number;
  l: number;
  nf: number;
  m: number;
}

const lc = (s: string) => s.toLowerCase();
const fmtV = (v: number) => `${Number(v.toPrecision(3))} V`;
const fmtTime = (s: number) => eng(s, "s", 3);

function pinNet(flat: FlatDevice, dev: PdkDevice, role: string): string | null {
  const pin = dev.pins.find((p) => p.role === role);
  return pin ? flat.nets[pin.name] ?? null : null;
}

function param(inst: DeviceInstance, dev: PdkDevice, keys: string[], fallback: number): number {
  for (const k of keys) {
    const v = inst.params?.[k] ?? dev.params[k]?.default;
    if (v !== undefined && Number.isFinite(v)) return v;
  }
  return fallback;
}

/**
 * EM limits (mA/µm of metal width) at the reference node for a call without a PDK package, before
 * technology scaling: thin lower metals, thicker upper and top metals.
 */
const EM_BASE: Partial<Record<LayerName, number>> = { MET1: 1.0, MET2: 1.0, MET3: 2.0, MET4: 2.0, MET5: 2.0, TOPMETAL1: 4.0, TOPMETAL2: 8.0 };

/**
 * Metal EM limits, mA per µm of width. With the PDK package: its `layout.em` limits, else generic
 * ones from each metal's stackup thickness (core/em-check.ts `emLimits`; a thin local interconnect
 * gets a low limit), derated to `temperature` by Black's equation. Without one: EM_BASE scaled by the
 * feature size (×0.5…×2 relative to a 75 nm λ node, since coarser nodes use thicker metal).
 */
export function emLimitsFor(layout: LayoutCell | null | undefined, overrides?: Partial<Record<LayerName, number>>, opts: { pdk?: Pdk; temperature?: number } = {}): Partial<Record<LayerName, number>> {
  const out: Partial<Record<LayerName, number>> = {};
  if (opts.pdk) {
    const { limits } = emLimits(opts.pdk, undefined, opts.temperature !== undefined ? { temperature: opts.temperature } : {});
    for (const [layer, l] of Object.entries(limits) as [LayerName, { jmax?: number }][]) if (l.jmax !== undefined && LAYER[layer]?.kind === "metal") out[layer] = l.jmax;
    return { ...out, ...(overrides ?? {}) };
  }
  // Scales with the process feature size (half the narrowest gate poly), not the routing unit.
  const poly = layout?.rules?.minWidth?.POLY;
  const lam = poly ? poly / 2 : (layout?.lambda ?? layout?.rules?.lambda ?? 75);
  const k = Math.min(2, Math.max(0.5, lam / 75));
  for (const [layer, j] of Object.entries(EM_BASE) as [LayerName, number][]) out[layer] = j * k;
  return { ...out, ...(overrides ?? {}) };
}

/** The current (mA) a narrow line of each metal may carry whatever its width (`imax`, IHP's IMAX), derated to `temperature`. */
export function emNarrowFor(pdk: Pdk | undefined, temperature?: number): Partial<Record<LayerName, number>> {
  const { limits } = emLimits(pdk, undefined, temperature !== undefined ? { temperature } : {});
  const out: Partial<Record<LayerName, number>> = {};
  for (const [layer, l] of Object.entries(limits) as [LayerName, { imax?: number }][]) if (l.imax !== undefined && LAYER[layer]?.kind === "metal") out[layer] = l.imax;
  return out;
}

/** Contact and via EM limits, mA per cut: the package's, else generic (core/em-check.ts), derated to `temperature`. */
export function emCutLimitsFor(pdk: Pdk | undefined, overrides?: Partial<Record<LayerName, number>>, temperature?: number): Partial<Record<LayerName, number>> {
  const { limits } = emLimits(pdk, undefined, temperature !== undefined ? { temperature } : {});
  const out: Partial<Record<LayerName, number>> = {};
  for (const [layer, l] of Object.entries(limits) as [LayerName, { cutMax?: number }][]) if (l.cutMax !== undefined && LAYER[layer]?.kind === "cut") out[layer] = l.cutMax;
  return { ...out, ...(overrides ?? {}) };
}

/**
 * Electromigration and IR drop here use the DC operating point's currents. A circuit driven by
 * time-varying sources (a clock, a pulse, a sine) draws its real current while it switches, which the
 * operating point does not see: when such a circuit draws almost nothing at DC, say so.
 */
function dcBasisNote(circuit: Circuit, deviceCurrents: Record<string, number>, haveTransient: boolean): AnalogLintFinding | null {
  const sources = circuit.instances.filter((x): x is SourceInstance => "source" in x || "pulse" in x || "sine" in x || "pwl" in x) as SourceInstance[];
  const dynamic = sources.filter((x) => x.pulse || x.sine || x.pwl);
  if (!dynamic.length) return null;
  const total = Object.values(deviceCurrents).reduce((a, b) => a + Math.abs(b), 0);
  if (total >= 1e-6) return null;
  return {
    id: "em-dc-basis",
    severity: "info",
    category: "em",
    rule: "em-dc-basis",
    devices: dynamic.map((x) => x.id),
    value: total,
    unit: "A",
    message: `Electromigration and IR drop were checked on the DC operating point, where the devices draw ${Number((total * 1e6).toPrecision(3))} µA in all; ${dynamic.map((x) => x.id).join(", ")} ${dynamic.length === 1 ? "drives" : "drive"} the circuit with a time-varying waveform, so its switching current is not covered${haveTransient ? " (the transient run is used for the voltage checks only)" : ""}.`,
    fix: "Run a transient, take each net's average (for electromigration) and peak (for IR drop) current, and pass them as netCurrents / deviceCurrents to check the wiring under switching.",
  };
}

// ---------- main entry ----------

export function runAnalogLint(input: AnalogLintInput): AnalogLintReport {
  const { circuit, pdk } = input;
  const o = input.options ?? {};
  const warnF = o.warnFraction ?? 1.0;
  const errF = o.errorFraction ?? 1.1;
  const findings: AnalogLintFinding[] = [];
  const add = (f: Omit<AnalogLintFinding, "id"> & { id?: string }) => {
    const id = f.id ?? `${f.category}-${f.rule}-${f.device ?? f.net ?? findings.length}`;
    if (findings.some((x) => x.id === id)) return;
    findings.push({ ...f, id });
  };

  const flat = flattenCircuit(circuit);
  const mos: Mos[] = [];
  const others: { flat: FlatDevice; dev: PdkDevice }[] = [];
  for (const f of flat) {
    if (!("device" in f.inst)) continue;
    const inst = f.inst as DeviceInstance;
    let dev: PdkDevice;
    try {
      dev = findDevice(pdk, inst.device);
    } catch {
      continue;
    }
    if (dev.kind === "nmos" || dev.kind === "pmos") {
      const d = pinNet(f, dev, "drain");
      const g = pinNet(f, dev, "gate");
      const s = pinNet(f, dev, "source");
      if (!d || !g || !s) continue;
      mos.push({
        flat: f,
        path: f.path,
        dev,
        kind: dev.kind,
        d,
        g,
        s,
        b: pinNet(f, dev, "bulk"),
        w: param(inst, dev, ["w"], 1),
        l: param(inst, dev, ["l"], 1),
        nf: param(inst, dev, ["nf", "ng"], 1),
        m: param(inst, dev, ["m"], 1),
      });
    } else others.push({ flat: f, dev });
  }

  // Supply rails: nets held by a DC voltage source against ground, plus ground itself.
  const railV = new Map<string, number>([["0", 0]]);
  const supplyNames = new Set([...(input.circuit.globals ?? []), ...(o.supplyNets ?? [])].map(lc));
  for (const f of flat) {
    if (!("source" in f.inst)) continue;
    const src = f.inst as SourceInstance;
    if (src.source !== "voltage" || src.pulse || src.sine) continue;
    const p = f.nets.p;
    const n = f.nets.n;
    if (n !== "0" || !p) continue;
    if (src.pwl) {
      // A supply net ramped by hand (a power-up): a rail at its final level. Any other PWL is a signal.
      if (supplyNames.has(p) && src.pwl.length) railV.set(p, src.pwl[src.pwl.length - 1][1]);
      continue;
    }
    try {
      railV.set(p, resolveValue(src.dc ?? 0, pdk));
    } catch {
      // unknown supply key: not a rail
    }
  }
  for (const n of o.supplyNets ?? []) if (!railV.has(lc(n))) railV.set(lc(n), input.netVoltages?.[lc(n)] ?? NaN);
  const isRail = (n: string) => railV.has(n);
  const railValues = [...railV.values()].filter(Number.isFinite);
  const lowest = railValues.length ? Math.min(...railValues) : 0;
  const highest = railValues.length ? Math.max(...railValues) : 0;

  const nv = input.netVoltages ?? null;
  const vOf = (net: string | null): number | undefined => {
    if (!net) return undefined;
    if (net === "0") return 0;
    const v = nv?.[net] ?? nv?.[lc(net)] ?? railV.get(net);
    return v !== undefined && Number.isFinite(v) ? v : undefined;
  };
  const opBy = new Map((input.op ?? []).map((x) => [lc(x.path), Object.fromEntries(x.values) as Record<string, number>]));

  // ---------- SOA: DC operating point ----------
  const level = (v: number, lim: number): LintSeverity | null => (v > errF * lim ? "error" : v > warnF * lim ? "warning" : null);
  const domainMax = (dev: PdkDevice) => pdk.supplies[dev.supply]?.max ?? pdk.supplies[pdk.defaultSupply]?.max ?? Infinity;
  // The isolation junctions of a process stand at least its highest supply.
  const highestRating = Math.max(...Object.values(pdk.supplies).map((x) => x.max ?? x.nominal));
  let dcChecked = false;
  // Gate oxide to the bulk: with the channel inverted (the gate beyond |Vth| of the source or the
  // drain) the inversion layer screens the bulk, and the oxide stands VGS and VGD, checked apart.
  // A bootstrapped switch's gate rides a full supply above its input that way. Vth is the
  // operating point's, with a margin for the body effect when the source rises; without it,
  // every instant counts.
  const INVERSION_MARGIN = 0.2;
  const vthOf = (path: string) => {
    const v = opBy.get(lc(path))?.vth;
    return v !== undefined && Number.isFinite(v) ? Math.abs(v) + INVERSION_MARGIN : undefined;
  };
  const inverted = (kind: string, vth: number | undefined, vg: number | undefined, vs: number | undefined, vd: number | undefined) => {
    if (vth === undefined || vg === undefined) return false;
    const over = (v: number | undefined) => (v === undefined ? -Infinity : kind === "pmos" ? v - vg : vg - v);
    return Math.max(over(vs), over(vd)) > vth;
  };
  for (const t of mos) {
    const vgsLim = t.dev.ratings.vgsMax ?? domainMax(t.dev);
    const vdsLim = t.dev.ratings.vdsMax ?? domainMax(t.dev);
    const vd = vOf(t.d);
    const vg = vOf(t.g);
    const vs = vOf(t.s);
    const vb = vOf(t.b);
    const op = opBy.get(lc(t.path));
    const pairs: { key: string; label: string; v: number | undefined; lim: number; what: string }[] = [
      { key: "vgs", label: "|VGS|", v: vg !== undefined && vs !== undefined ? Math.abs(vg - vs) : op?.vgs !== undefined ? Math.abs(op.vgs) : undefined, lim: vgsLim, what: "gate oxide" },
      { key: "vgd", label: "|VGD|", v: vg !== undefined && vd !== undefined ? Math.abs(vg - vd) : undefined, lim: vgsLim, what: "gate oxide (drain side)" },
      { key: "vgb", label: "|VGB|", v: vg !== undefined && vb !== undefined && !inverted(t.kind, vthOf(t.path), vg, vs, vd) ? Math.abs(vg - vb) : undefined, lim: vgsLim, what: "gate oxide (to the well)" },
      { key: "vds", label: "|VDS|", v: vd !== undefined && vs !== undefined ? Math.abs(vd - vs) : op?.vds !== undefined ? Math.abs(op.vds) : undefined, lim: vdsLim, what: "drain-source (hot-carrier / punch-through)" },
      { key: "vdb", label: "|VDB|", v: vd !== undefined && vb !== undefined ? Math.abs(vd - vb) : undefined, lim: vdsLim, what: "drain-bulk junction" },
      { key: "vsb", label: "|VSB|", v: vs !== undefined && vb !== undefined ? Math.abs(vs - vb) : undefined, lim: vdsLim, what: "source-bulk junction" },
    ];
    for (const p of pairs) {
      if (p.v === undefined) continue;
      dcChecked = true;
      const sev = level(p.v, p.lim);
      if (!sev) continue;
      add({
        severity: sev,
        category: "soa",
        rule: `soa-dc-${p.key}`,
        device: t.path,
        value: p.v,
        limit: p.lim,
        unit: "V",
        message: `${t.path} (${t.dev.label}): ${p.label} = ${fmtV(p.v)} in the operating point exceeds the ${p.what} rating of ${fmtV(p.lim)}${sev === "error" ? ` by more than ${Math.round((errF - 1) * 100)} %` : ""}.`,
        fix: `Use a device rated for this voltage (e.g. a thick-oxide / I/O device of the ${pdk.manifest.name} PDK), or add a cascode / reduce the bias so ${p.label} stays below ${fmtV(p.lim)}.`,
      });
    }
    if (vb !== undefined) {
      const fwdD = vd !== undefined ? (t.kind === "nmos" ? vb - vd : vd - vb) : -Infinity;
      const fwdS = vs !== undefined ? (t.kind === "nmos" ? vb - vs : vs - vb) : -Infinity;
      const fwd = Math.max(fwdD, fwdS);
      if (Number.isFinite(fwd)) {
        dcChecked = true;
        const sev: LintSeverity | null = fwd > 0.6 ? "error" : fwd > 0.4 ? "warning" : null;
        if (sev) {
          add({
            severity: sev,
            category: "soa",
            rule: "soa-dc-bulk-fwd",
            device: t.path,
            value: fwd,
            limit: 0.4,
            unit: "V",
            message: `${t.path} (${t.dev.label}): bulk-channel junction is forward-biased by ${fmtV(fwd)} in the operating point (${t.kind === "nmos" ? "V_B above D/S" : "D/S above V_B"}), risking latchup and parasitic substrate current.`,
            fix: `Tie ${t.path}'s bulk (${t.b ?? "B"}) to the ${t.kind === "nmos" ? "lowest potential (ground / source)" : "highest potential (VDD / well)"}, or use an isolated well.`,
          });
        }
      }
    }
  }
  for (const x of others) {
    const lim = x.dev.ratings.vMax ?? domainMax(x.dev);
    const nets = ratedNets(x.dev, x.flat.nets);
    let worst = 0;
    for (let i = 0; i < nets.length; i++) {
      for (let j = i + 1; j < nets.length; j++) {
        const a = vOf(nets[i]);
        const b = vOf(nets[j]);
        if (a !== undefined && b !== undefined) {
          dcChecked = true;
          worst = Math.max(worst, Math.abs(a - b));
        }
      }
    }
    const sev = level(worst, lim);
    if (sev) {
      add({ severity: sev, category: "soa", rule: "soa-dc-vmax", device: x.flat.path, value: worst, limit: lim, unit: "V", message: `${x.flat.path} (${x.dev.label}) sees ${fmtV(worst)} across its terminals; it is rated for ${fmtV(lim)}.`, fix: `Pick a ${x.dev.kind} with a higher voltage rating or split the voltage across series devices.` });
    }
    // A bipolar's isolation junction (collector to p-substrate): reverse-biased up to its own
    // rating, never forward (that injects into the substrate and every neighbour).
    const iso = isolationJunction(x.dev, x.flat.nets);
    if (iso) {
      const vn = vOf(iso.n), vs = vOf(iso.sub);
      if (vn !== undefined && vs !== undefined) {
        dcChecked = true;
        const subLim = x.dev.ratings.vSubMax ?? highestRating;
        const rev = vn - vs;
        const sevR = level(rev, subLim);
        if (sevR) add({ severity: sevR, category: "soa", rule: "soa-dc-vsub", device: x.flat.path, value: rev, limit: subLim, unit: "V", message: `${x.flat.path} (${x.dev.label}): its ${iso.pin} sits ${fmtV(rev)} above the substrate; the isolation junction is rated for ${fmtV(subLim)}.`, fix: `Keep ${iso.n} within ${fmtV(subLim)} of the substrate (${iso.sub}), or use a device whose isolation is rated higher.` });
        const fwd = vs - vn;
        const sevF: LintSeverity | null = fwd > 0.6 ? "error" : fwd > 0.4 ? "warning" : null;
        if (sevF) add({ severity: sevF, category: "soa", rule: "soa-dc-sub-fwd", device: x.flat.path, value: fwd, limit: 0.4, unit: "V", message: `${x.flat.path} (${x.dev.label}): the substrate is ${fmtV(fwd)} above its ${iso.pin} (${iso.n}), forward-biasing the isolation junction: substrate current and latchup risk.`, fix: `Tie ${x.flat.path}'s substrate pin to the lowest potential (ground) and keep its ${iso.pin} above it.` });
      }
    }
  }

  // ---------- bias: region of operation and headroom ----------
  // An analog transistor out of saturation (a tail or mirror in triode) loses its output
  // resistance and gain; one barely in it has no room for the signal or the corners.
  const headroomMin = o.headroomMin ?? 0.05;
  // A transistor whose gate swings across most of the rails in the transient is a switch (an
  // inverter's, a Schmitt trigger's, a latch's, an oscillator's): its region at the operating
  // point, often the unstable balance point of a loop, says nothing about it.
  // A power-up (a supply ramp, or a PWL drawn on a supply net) lifts every net with the supply:
  // swings count only once the supplies are up, or every device would look like a switch.
  const supplyRamp = (f: (typeof flat)[number]) => {
    const x = f.inst as SourceInstance;
    if (!("source" in f.inst) || x.source !== "voltage" || f.nets.n !== "0" || !supplyNames.has(f.nets.p ?? "")) return 0;
    return x.ramp && x.ramp > 0 ? x.ramp : x.pwl?.length ? x.pwl[x.pwl.length - 1][0] : 0;
  };
  const poweredFrom = Math.max(0, ...flat.map(supplyRamp));
  let firstPowered = 0;
  if (input.transient && poweredFrom > 0) while (firstPowered < input.transient.time.length - 1 && input.transient.time[firstPowered] < poweredFrom) firstPowered++;
  const tranSwing = (net: string | null): number => {
    const w = net && input.transient ? (input.transient.nets[net] ?? input.transient.nets[lc(net)]) : undefined;
    if (!w || !w.length) return 0;
    let mn = Infinity, mx = -Infinity;
    for (let i = firstPowered; i < w.length; i++) {
      if (w[i] < mn) mn = w[i];
      if (w[i] > mx) mx = w[i];
    }
    return mx - mn;
  };
  // ---------- self-biased loops and their start-up (found before the saturation rule) ----------
  const biasNets = new Set(mos.filter((t) => t.d === t.g).map((t) => t.g));
  const edges = new Map<string, Set<string>>();
  for (const t of mos) {
    if (!biasNets.has(t.g) || !biasNets.has(t.d) || t.d === t.g) continue;
    edges.set(t.g, new Set([...(edges.get(t.g) ?? []), t.d]));
  }
  const loops: string[][] = [];
  const startupGates = new Set<string>();
  const injectors = new Set<string>();
  const seenLoop = new Set<string>();
  for (const startNet of biasNets) {
    // Depth-first search for a cycle back to startNet.
    const stack: { net: string; path: string[] }[] = [{ net: startNet, path: [startNet] }];
    while (stack.length) {
      const { net, path } = stack.pop()!;
      for (const nx of edges.get(net) ?? []) {
        if (nx === startNet && path.length >= 2) {
          const key = [...path].sort().join("|");
          if (!seenLoop.has(key)) {
            seenLoop.add(key);
            loops.push(path);
          }
        } else if (!path.includes(nx) && path.length < 6) stack.push({ net: nx, path: [...path, nx] });
      }
    }
  }
  // Each loop's start-up injector, if any: a transistor whose gate is outside the loop feeding a
  // loop net, or any other device on one. The transistors driving an injector's gate are the
  // start-up's switch, which holds it off once the loop runs (in triode by design).
  const loopStartup = loops.map((loop) => {
    const nets = new Set(loop);
    const members = new Set(mos.filter((t) => nets.has(t.g) && (nets.has(t.d) || !isRail(t.s))).map((t) => t.path));
    let startup = false;
    for (const f of flat) {
      if (members.has(f.path)) continue;
      const touching = Object.entries(f.nets).filter(([, n]) => nets.has(n));
      if (!touching.length) continue;
      if ("device" in f.inst) {
        const t = mos.find((x) => x.path === f.path);
        if (t) {
          if ((nets.has(t.d) || nets.has(t.s)) && !nets.has(t.g)) {
            startup = true;
            injectors.add(t.path);
            if (!isRail(t.g)) startupGates.add(t.g);
          }
        } else startup = true;
      } else startup = true;
    }
    return { loop, nets, startup, members };
  });

  // A circuit that swings across the rails with no time-varying source runs by itself (an
  // oscillator): its operating point is the loop's balance point, so a device whose drain swings
  // across the rails there is switching too (a Schmitt trigger's current-limiting device).
  const span = highest - lowest;
  const driven = flat.some((f) => {
    const w = f.inst as { pulse?: unknown; sine?: unknown; pwl?: unknown };
    return !!(w.pulse || w.sine || w.pwl) && !supplyRamp(f);
  });
  const autonomous = !driven && span > 0 && !!input.transient && Object.values(input.transient.nets).some((w) => {
    let mn = Infinity, mx = -Infinity;
    for (let i = firstPowered; i < w.length; i++) {
      if (w[i] < mn) mn = w[i];
      if (w[i] > mx) mx = w[i];
    }
    return mx - mn >= 0.8 * span;
  });
  // The drain alone counts only when the gate moves too (a Schmitt trigger's limiter follows its
  // input): a current source on a fixed bias in an oscillator is still held to saturation.
  const switches = (t: Mos) => span > 0 && (tranSwing(t.g) >= 0.8 * span || (autonomous && tranSwing(t.d) >= 0.8 * span && tranSwing(t.g) >= 0.1 * span));
  // A current source whose drain current can only flow through a switch that is off at the
  // operating point (a charge pump's sources, behind their up and down switches) carries no current
  // there, so being in triode at that point says nothing about it.
  const offSwitchOf = (t: Mos, id: number | undefined): Mos | undefined => {
    // Only a measured current next to nothing, through a switch measured off.
    if (isRail(t.d) || id === undefined || Math.abs(id) > CUTOFF_CURRENT) return undefined;
    let sw: Mos | undefined;
    for (const f of flat) {
      if (f.path === t.path || !Object.values(f.nets).includes(t.d)) continue;
      const o = mos.find((x) => x.path === f.path);
      if (!o) return undefined;
      if (o.d !== t.d && o.s !== t.d) continue;
      const oOp = opBy.get(lc(o.path));
      if (!switches(o) || oOp?.id === undefined || mosRegion(oOp) !== "cutoff") return undefined;
      sw = o;
    }
    return sw;
  };
  // Current sources with next to no VDS on a bias gate carry next to no current: the circuit rests
  // in a dead or latched state (a common-mode feedback of the wrong sign holds its outputs at a
  // rail). Several of them are one finding about that state, not a resize each.
  const starved: { t: Mos; vds: number; vdsat: number; warn: () => void }[] = [];
  for (const t of mos) {
    if (switches(t)) continue;
    const op = opBy.get(lc(t.path));
    if (!op || op.vds === undefined || op.vdsat === undefined || op.vgs === undefined || op.vth === undefined) continue;
    const region = mosRegion(op);
    const vds = Math.abs(op.vds), vdsat = Math.abs(op.vdsat);
    const name = t.path;
    const role = t.g === t.d ? "diode-connected " : "";
    if (region === "triode") {
      // A gate held fully on (an NMOS at the top rail, a PMOS at the bottom one) in triode is a
      // switch or a MOS resistor: worth a note, not a warning. A bias voltage is not "fully on".
      const vg = vOf(t.g);
      const sw = vg !== undefined && Math.abs(vg - (t.kind === "nmos" ? highest : lowest)) < 1e-3 && !isRail(t.d);
      const holdsStartupOff = startupGates.has(t.d);
      const off = sw || holdsStartupOff ? undefined : offSwitchOf(t, op.id);
      if (off) {
        add({
          severity: "info",
          category: "bias",
          rule: "saturation",
          device: name,
          value: vds,
          limit: vdsat,
          unit: "V",
          message: `${name} is in triode at the operating point only because ${off.path}, the switch its current flows through, is off there: a switched current source carries no current then.`,
          fix: `Read ${name}'s VDS in the transient while ${off.path} is on: it needs at least ${formatVolts(vdsat)} there to hold its current.`,
        });
        continue;
      }
      const warn = () => add({
        severity: sw || holdsStartupOff ? "info" : "warning",
        category: "bias",
        rule: "saturation",
        device: name,
        value: vds,
        limit: vdsat,
        unit: "V",
        message: `${name} is in triode: |VDS| = ${formatVolts(vds)} is below its VDSAT = ${formatVolts(vdsat)}${sw ? " (its gate is fully on: fine for a switch or a resistor)" : holdsStartupOff ? ` (it drives the start-up device's gate, ${t.d}, and holds it off once the loop runs: a switch)` : ", so it no longer acts as a current source or gain device"}.`,
        fix: `${sw || holdsStartupOff ? `Nothing to do for a switch or a MOS resistor. If ${name} is meant to carry a set current instead, give` : "Give"} ${name} more VDS (move the voltage at ${t.d} away from ${t.s} or lower the VGS of the devices above it), or lower its VDSAT: a larger W/L, or less current through it. Check the other corners too.`,
      });
      // Under 1 % of VDSAT: a triode device there carries about 2 % of its saturated current.
      // A MOS capacitor (drain on source) has no VDS by design: not a starved current source.
      if (!sw && !holdsStartupOff && t.d !== t.s && vds < 0.01 * vdsat) starved.push({ t, vds, vdsat, warn });
      else warn();
    } else if (region === "saturation" && !role && vds - vdsat < headroomMin) {
      add({
        severity: "info",
        category: "bias",
        rule: "headroom",
        device: name,
        value: vds - vdsat,
        limit: headroomMin,
        unit: "V",
        message: `${name} is only ${formatVolts(vds - vdsat)} into saturation (|VDS| ${formatVolts(vds)}, VDSAT ${formatVolts(vdsat)}): the signal swing or a slow corner can push it into triode.`,
        fix: `Leave at least ${formatVolts(headroomMin)} of headroom: a lower VDSAT for ${name} (a larger W/L) or more VDS across it; run the corners to confirm.`,
      });
    }
  }
  // The nodes they hang on, pinned at a rail, and the devices cut off on a gate of the circuit's own:
  // the signs of a dead or latched state. Without either, each device keeps its own warning.
  const starvedNets = [...new Set(starved.flatMap((x) => [x.t.d, x.t.s]))].filter((n): n is string => !!n && !isRail(n));
  const railed = starvedNets.filter((n) => {
    const v = vOf(n);
    return v !== undefined && (Math.abs(v - highest) < 0.01 || Math.abs(v - lowest) < 0.01);
  });
  const off = starved.length >= 2
    ? mos.filter((t) => !isRail(t.g ?? "") && !switches(t) && (() => {
        const op = opBy.get(lc(t.path));
        return !!op && mosRegion(op) === "cutoff";
      })()).map((t) => t.path)
    : [];
  if (starved.length >= 2 && (railed.length || off.length)) {
    const names = starved.map((x) => x.t.path);
    const list = (xs: string[], n: number) => (xs.length > n ? `${xs.slice(0, n).join(", ")} and ${xs.length - n} more` : xs.join(", "));
    add({
      id: `bias-starved-${names.join("-")}`,
      severity: "warning",
      category: "bias",
      rule: "starved",
      device: names[0],
      devices: names,
      message: `${list(names, 6)} carry almost no current: each has |VDS| under 1 % of its VDSAT${railed.length ? `, and ${list(railed.map((n) => `${n} (${formatVolts(vOf(n)!)})`), 4)} sit${railed.length === 1 ? "s" : ""} at a rail` : ""}. The circuit rests in a dead or latched state; resizing these devices will not change that.`,
      fix: `Find why no current flows${off.length ? ` (${list(off, 4)} ${off.length === 1 ? "is" : "are"} off)` : ""}: a feedback loop of the wrong sign (a common-mode feedback amplifier with its inputs swapped holds the outputs at a rail), a bias or enable that is off, or a bias loop with no start-up.`,
    });
  } else for (const x of starved) x.warn();

  // ---------- SOA: transient peaks ----------
  const tr = input.transient ?? null;
  let tranChecked = false;
  if (tr && tr.time.length) {
    const at =(net: string | null, i: number): number | undefined => {
      if (net === "0") return 0;
      const w = net ? tr.nets[net] ?? tr.nets[lc(net)] : undefined;
      if (w) return w[i];
      const r = net ? railV.get(net) : undefined;
      return r !== undefined && Number.isFinite(r) ? r : undefined;
    };
    const peakFrom = (a: string | null, b: string | null, from: number, skip?: (i: number) => boolean) => {
      let best = -Infinity;
      let when = 0;
      let index = 0;
      for (let i = from; i < tr.time.length; i++) {
        const va = at(a, i);
        const vb = at(b, i);
        if (va === undefined || vb === undefined) return null;
        if (skip?.(i)) continue;
        const d = Math.abs(va - vb);
        if (d > best) {
          best = d;
          when = tr.time[i];
          index = i;
        }
      }
      return Number.isFinite(best) ? { v: best, t: when, i: index } : null;
    };
    // A run started with uic solves no operating point: every node without an .ic, the supply's
    // too, starts at 0 V, and the first steps jump to reconcile them. A peak there is the start,
    // not the circuit, so it is a warning that says so (a power-up is tested with a supply ramp).
    const uic = input.circuit.analyses.some((a) => a.type === "tran" && a.uic);
    // The start: the first three steps, or the first 1 % of the run when the simulator took many
    // tiny steps there (it does at t = 0, reconciling the nodes), whichever is longer.
    const t0 = tr.time[0], span = tr.time[tr.time.length - 1] - t0;
    const startTime = Math.max(tr.time[Math.min(2, tr.time.length - 1)], t0 + 0.01 * span);
    let startEnd = 0;
    while (startEnd < tr.time.length && tr.time[startEnd] <= startTime) startEnd++;
    // The peak to judge against `lim`: in a uic run whose peak is in the start, the rest of the run
    // is judged on its own first, so a real overstress later is reported as one.
    const peak = (a: string | null, b: string | null, lim: number, skip?: (i: number) => boolean) => {
      const all = peakFrom(a, b, 0, skip);
      if (!all || !uic || all.i >= startEnd) return all && { ...all, start: false };
      const late = peakFrom(a, b, startEnd, skip);
      return late && level(late.v, lim) ? { ...late, start: false } : { ...all, start: true };
    };
    /** How long |v(a) − v(b)| stays above `lim` in all (s), from sample `from` on. */
    const overFor = (a: string | null, b: string | null, lim: number, from: number, skip?: (i: number) => boolean) => {
      let total = 0;
      const above = (i: number) => {
        const va = at(a, i), vb = at(b, i);
        return va !== undefined && vb !== undefined && !(skip && skip(i)) && Math.abs(va - vb) > lim;
      };
      // Only the intervals after `from`: the run it is judged against starts there.
      for (let i = from + 1; i < tr.time.length; i++) {
        const n = (above(i - 1) ? 1 : 0) + (above(i) ? 1 : 0);
        total += (n / 2) * (tr.time[i] - tr.time[i - 1]);
      }
      return total;
    };
    // A peak less than the error margin over the rating that stays over it for under 1 % of the
    // run (a clock edge's kick on an internal node) is an overshoot, not a stress the device
    // lives with: noted, not warned about. Spectre's device checks take a duration for the same
    // reason. A larger peak counts however brief.
    const BRIEF = 0.01;
    const startNote = " The peak is at the first steps of a run that skips the DC operating point (uic), where nodes without an initial condition, the supply included, start at 0 V; it may be that start, not the circuit. Test power-up with a supply ramp instead (Transient → Supply ramp; MCP tran.rampSupplies) and run again.";
    for (const t of mos) {
      const vgsLim = t.dev.ratings.vgsMax ?? domainMax(t.dev);
      const vdsLim = t.dev.ratings.vdsMax ?? domainMax(t.dev);
      const pairs: [string, string, string | null, string | null, number][] = [
        ["vgs", "|VGS|", t.g, t.s, vgsLim],
        ["vgd", "|VGD|", t.g, t.d, vgsLim],
        ["vgb", "|VGB|", t.g, t.b, vgsLim],
        ["vds", "|VDS|", t.d, t.s, vdsLim],
        ["vdb", "|VDB|", t.d, t.b, vdsLim],
        ["vsb", "|VSB|", t.s, t.b, vdsLim],
      ];
      const vth = vthOf(t.path);
      const on = (i: number) => inverted(t.kind, vth, at(t.g, i), at(t.s, i), at(t.d, i));
      for (const [key, label, a, b, lim] of pairs) {
        const pk = peak(a, b, lim, key === "vgb" ? on : undefined);
        if (!pk) continue;
        tranChecked = true;
        const lvl = level(pk.v, lim);
        if (!lvl) continue;
        const from = uic && !pk.start ? startEnd : 0;
        const over = overFor(a, b, warnF * lim, from, key === "vgb" ? on : undefined);
        const runSpan = tr.time[tr.time.length - 1] - tr.time[from];
        const brief = !pk.start && lvl === "warning" && runSpan > 0 && over < BRIEF * runSpan;
        const sev: LintSeverity = pk.start ? "warning" : brief ? "info" : lvl;
        const howLong = runSpan > 0 ? ` It is over the rating for ${fmtTime(over)} in all (${+((100 * over) / runSpan).toPrecision(2)} % of the run)${brief ? ", a brief overshoot" : ""}.` : "";
        add({
          severity: sev,
          category: "soa",
          rule: `soa-tran-${key}`,
          device: t.path,
          value: pk.v,
          limit: lim,
          unit: "V",
          message: `${t.path} (${t.dev.label}): ${label} peaks at ${fmtV(pk.v)} at t = ${Number(pk.t.toPrecision(3))} s during the transient, above the ${fmtV(lim)} rating.${howLong}`,
          fix: `Limit the overshoot (slower edges, series resistance, clamp diode) or use a device rated above ${fmtV(pk.v)}.${pk.start ? startNote : ""}`,
        });
      }
      if (t.b) {
        const fwdFrom = (from: number) => {
          let best = -Infinity, when = 0, index = 0;
          for (let i = from; i < tr.time.length; i++) {
            const vb = at(t.b!, i);
            if (vb === undefined) return null;
            const vd = t.d ? at(t.d, i) : undefined;
            const vs = t.s ? at(t.s, i) : undefined;
            const d1 = vd !== undefined ? (t.kind === "nmos" ? vb - vd : vd - vb) : -Infinity;
            const d2 = vs !== undefined ? (t.kind === "nmos" ? vb - vs : vs - vb) : -Infinity;
            const d = Math.max(d1, d2);
            if (d > best) { best = d; when = tr.time[i]; index = i; }
          }
          return { best, when, index };
        };
        // As `peak`: a uic run's first steps are judged apart from the rest of the run.
        let fwd = fwdFrom(0);
        let fwdStart = false;
        if (fwd && uic && fwd.index < startEnd) {
          const late = fwdFrom(startEnd);
          if (late && late.best > 0.4) fwd = late;
          else fwdStart = true;
        }
        const bestFwd = fwd?.best ?? -Infinity;
        const whenFwd = fwd?.when ?? 0;
        if (Number.isFinite(bestFwd)) {
          tranChecked = true;
          const sev: LintSeverity | null = bestFwd > 0.6 && !fwdStart ? "error" : bestFwd > 0.4 ? "warning" : null;
          if (sev) {
            add({
              severity: sev,
              category: "soa",
              rule: "soa-tran-bulk-fwd",
              device: t.path,
              value: bestFwd,
              limit: 0.4,
              unit: "V",
              message: `${t.path} (${t.dev.label}): bulk-channel junction is forward-biased up to ${fmtV(bestFwd)} at t = ${Number(whenFwd.toPrecision(3))} s during the transient.`,
              fix: `Tie ${t.path}'s bulk (${t.b}) properly or clamp the transient undershoot/overshoot so the junction stays below 0.4 V forward bias.${fwdStart ? startNote : ""}`,
            });
          }
        }
      }
    }
    for (const x of others) {
      const lim = x.dev.ratings.vMax ?? domainMax(x.dev);
      const nets = ratedNets(x.dev, x.flat.nets);
      for (let i = 0; i < nets.length; i++) {
        for (let j = i + 1; j < nets.length; j++) {
          const pk = peak(nets[i], nets[j], lim);
          if (!pk) continue;
          tranChecked = true;
          const lvl = level(pk.v, lim);
          if (lvl) add({ severity: pk.start ? "warning" : lvl, category: "soa", rule: "soa-tran-vmax", device: x.flat.path, value: pk.v, limit: lim, unit: "V", message: `${x.flat.path} (${x.dev.label}) peaks at ${fmtV(pk.v)} during the transient; rated ${fmtV(lim)}.`, fix: `Reduce the swing across this device or choose a higher-voltage device.${pk.start ? startNote : ""}` });
        }
      }
      const iso = isolationJunction(x.dev, x.flat.nets);
      const subLim = x.dev.ratings.vSubMax ?? highestRating;
      const pk = iso && peak(iso.n, iso.sub, subLim);
      if (iso && pk) {
        tranChecked = true;
        const lvl = level(pk.v, subLim);
        const sev = lvl && pk.start ? "warning" : lvl;
        if (sev) add({ severity: sev, category: "soa", rule: "soa-tran-vsub", device: x.flat.path, value: pk.v, limit: subLim, unit: "V", message: `${x.flat.path} (${x.dev.label}): its ${iso.pin} peaks ${fmtV(pk.v)} from the substrate during the transient; the isolation is rated ${fmtV(subLim)}.`, fix: `Reduce the swing on ${iso.n} or use a device whose isolation is rated higher.${pk.start ? startNote : ""}` });
      }
    }
  }

  // ---------- matching: mirrors and differential pairs ----------
  const maxRatio = o.maxMirrorRatio ?? 20;
  const groups = new Map<string, Mos[]>();
  // The start-up's devices (an injector, and the switch sensing the loop that holds its gate off)
  // only have to overpower one another: no copy ratio to match.
  const startupDevice = (t: Mos) => injectors.has(t.path) || startupGates.has(t.d ?? "");
  for (const t of mos) {
    if (isRail(t.g) || startupDevice(t)) continue;
    const k = `mirror|${t.kind}|${t.g}|${t.s}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  for (const [k, g] of groups) {
    if (g.length < 2) continue;
    if (!g.some((t) => t.d === t.g)) continue; // a mirror has a diode-connected reference
    const names = g.map((t) => t.path);
    const net = k.split("|")[2];
    const ls = new Set(g.map((t) => t.l));
    if (ls.size > 1) {
      add({ id: `matching-mirror-l-${net}`, severity: "warning", category: "matching", rule: "mirror-l", net, devices: names, device: names[0], message: `Current mirror on gate net ${net} (${names.join(", ")}) mixes channel lengths ${[...ls].join(" / ")} µm; the copy ratio then depends on channel-length modulation and process.`, fix: "Use one channel length for every device of the mirror and set the ratio with W, fingers or the multiplier." });
    }
    const flavours = new Set(g.map((t) => t.dev.id));
    if (flavours.size > 1) {
      add({ id: `matching-mirror-flavour-${net}`, severity: "warning", category: "matching", rule: "mirror-flavour", net, devices: names, device: names[0], message: `Current mirror on ${net} mixes device flavours (${[...flavours].join(", ")}); their thresholds do not track.`, fix: "Use the same device type for all mirror transistors." });
    }
    const totals = g.map((t) => t.w * t.m);
    const ratio = Math.max(...totals) / Math.max(Math.min(...totals), 1e-30);
    if (ratio > maxRatio) {
      add({ id: `matching-mirror-ratio-${net}`, severity: "warning", category: "matching", rule: "mirror-ratio", net, devices: names, device: names[0], value: ratio, limit: maxRatio, message: `Current mirror on ${net} has a ${Number(ratio.toPrecision(3))}:1 width ratio; large ratios amplify mismatch and layout gradients.`, fix: `Keep mirror ratios under ${maxRatio}:1 or cascade two mirror stages.` });
    }
    const fw = new Set(g.map((t) => Number((t.w / Math.max(t.nf, 1)).toPrecision(4))));
    if (fw.size > 1 && ls.size === 1) {
      add({ id: `matching-mirror-finger-${net}`, severity: "info", category: "matching", rule: "mirror-finger", net, devices: names, device: names[0], message: `Mirror devices on ${net} use different finger widths (${[...fw].join(" / ")} µm); unit-cell layout matches better.`, fix: "Build every mirror device from the same unit finger (equal W/nf) and vary the finger count." });
    }
  }
  const tails = new Map<string, Mos[]>();
  for (const t of mos) {
    if (isRail(t.s)) continue;
    const k = `${t.kind}|${t.s}`;
    tails.set(k, [...(tails.get(k) ?? []), t]);
  }
  for (const [k, g] of tails) {
    // Not halves of a pair: a mirror's diode, a MOS capacitor or dummy switch (drain on source), a
    // switch. A device with its gate on its own drain and no copy on that gate and source is a
    // unity-gain buffer's inverting input, and a half of the pair. A start-up's devices are no half
    // either: an injector on the loop's tail only has to overpower it.
    const mirrorDiode = (t: Mos) => t.d === t.g && mos.some((o) => o !== t && o.kind === t.kind && o.g === t.g && o.s === t.s);
    const pairs = g.filter((t) => !mirrorDiode(t) && t.d !== t.s && !switches(t) && !startupDevice(t));
    // Diodes alone on a node (bias diodes stacked from it) are no pair: a pair has an input.
    if (pairs.every((t) => t.d === t.g)) continue;
    const gates = new Set(pairs.map((t) => t.g));
    const drains = new Set(pairs.map((t) => t.d));
    if (pairs.length < 2 || gates.size < 2 || drains.size < 2) continue;
    const net = k.split("|")[1];
    const names = pairs.map((t) => t.path);
    const sizes = new Set(pairs.map((t) => `${t.w * t.m}/${t.l}`));
    const flav = new Set(pairs.map((t) => t.dev.id));
    if (sizes.size > 1 || flav.size > 1) {
      add({ id: `matching-diffpair-${net}`, severity: "warning", category: "matching", rule: "diffpair-size", net, devices: names, device: names[0], message: `Differential pair on tail net ${net} (${names.join(", ")}) is not matched: ${[...sizes].join(" vs ")} µm${flav.size > 1 ? `, flavours ${[...flav].join(", ")}` : ""}. This sets a systematic input offset.`, fix: "Make both input devices identical (same device, W, L, fingers, multiplier) and lay them out common-centroid." });
    }
  }

  // ---------- bulk ties ----------
  for (const t of mos) {
    if (!t.b) continue;
    const rule = pdk.rules.bulk[t.kind];
    const want = rule?.mustConnectTo ?? (t.kind === "nmos" ? "ground" : "supply");
    const vb = vOf(t.b);
    if (want === "ground") {
      const ok = t.b === "0" || (isRail(t.b) && (railV.get(t.b) ?? NaN) <= lowest + 1e-9);
      if (!ok) {
        add({ severity: t.b === t.s ? "warning" : "warning", category: "bulk", rule: "bulk-nmos", device: t.path, net: t.b, ...(vb !== undefined ? { value: vb } : {}), message: `${t.path}: the NMOS bulk is on ${t.b === t.s ? "its own source" : `net ${t.b}`}, not on ground / the lowest rail. On a shared p-substrate this forward-biases or shorts the substrate unless the device sits in an isolated well.`, fix: rule?.fix ?? "Tie the NMOS bulk to ground (the lowest rail)." });
      }
    } else {
      const vMaxSD = Math.max(vOf(t.s) ?? -Infinity, vOf(t.d) ?? -Infinity);
      const onRail = isRail(t.b) && t.b !== "0";
      const highEnough = !onRail ? false : !Number.isFinite(vMaxSD) || (railV.get(t.b) ?? highest) >= vMaxSD - 1e-6;
      if (onRail && highEnough) continue;
      // A MOSFET is symmetric: a well on its own drain (a bootstrapped switch's precharge device,
      // whose drain is the boosted plate) is a well on its own source by another name. The
      // forward-bias rules above and in the transient watch it either way.
      // A well on ground is not one, whatever else is on ground.
      const own = t.b === "0" ? null : t.b === t.s ? "source" : t.b === t.d ? "drain" : null;
      if (own) {
        add({ severity: "info", category: "bulk", rule: "bulk-pmos-source", device: t.path, net: t.b, message: `${t.path}: the PMOS n-well is tied to its own ${own}; this removes body effect but needs a separate well (more area, extra well capacitance on ${t.b}).`, fix: "Fine when intended; otherwise tie the bulk to the highest supply rail." });
      } else {
        add({ severity: "warning", category: "bulk", rule: "bulk-pmos", device: t.path, net: t.b, ...(vb !== undefined ? { value: vb } : {}), message: `${t.path}: the PMOS bulk is on ${t.b === "0" ? "ground" : `net ${t.b}`}, not on the highest rail; the drain/source junctions can forward-bias.`, fix: rule?.fix ?? "Tie the PMOS bulk to VDD (the highest rail)." });
      }
    }
  }

  // ---------- floating gates ----------
  const ports = new Set((o.ports ?? []).map(lc));
  const hasSources = flat.some((f) => "source" in f.inst || "port" in f.inst);
  const drivers = new Map<string, number>();
  const mark = (n: string | undefined) => n && drivers.set(n, (drivers.get(n) ?? 0) + 1);
  for (const f of flat) {
    if ("device" in f.inst) {
      let dev: PdkDevice | null = null;
      try {
        dev = findDevice(pdk, (f.inst as DeviceInstance).device);
      } catch {
        dev = null;
      }
      for (const p of dev?.pins ?? []) {
        if (p.role === "gate" || p.role === "bulk" || p.role === "substrate") continue;
        if (dev?.kind === "capacitor") continue;
        mark(f.nets[p.name]);
      }
    } else if ("passive" in f.inst) {
      if ((f.inst as { passive: string }).passive !== "c") for (const n of Object.values(f.nets)) mark(n);
    } else if ("opamp" in f.inst) mark(f.nets.out);
    else if ("controlled" in f.inst || "behavioral" in f.inst || "switch" in f.inst) {
      mark(f.nets.p);
      mark(f.nets.n);
    } else for (const n of Object.values(f.nets)) mark(n);
  }
  for (const t of mos) {
    if (t.g === "0" || isRail(t.g) || ports.has(t.g) || drivers.has(t.g)) continue;
    add({ severity: hasSources ? "error" : "info", category: "bias", rule: "floating-gate", device: t.path, net: t.g, message: `${t.path}: gate net ${t.g} is not driven by anything (only gates or capacitors connect to it). Its voltage is undefined, set by leakage and charge.`, fix: "Connect the gate to a bias, a signal source or a defined node; tie unused devices off to their source rail." });
  }

  // ---------- RF ----------
  rfChecks(input, flat, railV, ports, drivers, mos, add);

  // ---------- startup risk of self-biased loops ----------
  for (const { loop, startup, members } of loopStartup) {
    if (!startup) {
      const devs = [...members];
      add({ id: `bias-startup-${[...loop].sort().join("-")}`, severity: "warning", category: "bias", rule: "startup", net: loop[0], devices: devs, device: devs[0], message: `Self-biased loop through ${loop.join(" → ")} → ${loop[0]} (${devs.join(", ")}) has a stable zero-current state and no startup path; the bias can power up dead.`, fix: "Add a startup circuit: a transistor or resistor that injects current into a loop gate net at power-up and turns off once the loop conducts." });
    }
  }

  // ---------- electromigration ----------
  let layoutChecked = false;
  let emCuts: AnalogLintFinding[] | undefined;
  let irCurrents: Record<string, number> | undefined;
  if (input.layout) {
    const devI: Record<string, number> = { ...(input.deviceCurrents ?? {}) };
    irCurrents = devI;
    if (!input.deviceCurrents) {
      for (const x of input.op ?? []) {
        const v = Object.fromEntries(x.values) as Record<string, number>;
        const i = v.id ?? v.ids ?? v.i ?? v.ic;
        if (i !== undefined && Number.isFinite(i)) devI[x.path] = Math.abs(i);
      }
    }
    const netI = new Map<string, number>();
    if (input.netCurrents) for (const [n, i] of Object.entries(input.netCurrents)) netI.set(lc(n), Math.abs(i));
    else {
      // Rails carry the sum of the device currents they feed; signal nets obey KCL
      // (sum(|i_k|)/2, floored at max(|i_k|) when one side of a node is unmeasured).
      const sumOnRail = new Map<string, number>();
      const maxSignal = new Map<string, number>();
      const sumSignal = new Map<string, number>();
      const addBranch = (n: string, branchI: number) => {
        if (branchI <= 0) return;
        if (isRail(n)) sumOnRail.set(n, (sumOnRail.get(n) ?? 0) + branchI);
        else {
          maxSignal.set(n, Math.max(maxSignal.get(n) ?? 0, branchI));
          sumSignal.set(n, (sumSignal.get(n) ?? 0) + branchI);
        }
      };
      for (const f of flat) {
        const i = devI[f.path] ?? devI[lc(f.path)];
        if (i === undefined) continue;
        // A MOSFET's DC current flows drain to source: its gate and bulk carry none.
        const t = mos.find((x) => x.path === f.path);
        if (t) {
          for (const n of new Set([t.d, t.s])) addBranch(n, i);
          continue;
        }
        // A BJT's collector carries Ic, base carries Ib, emitter carries Ie = Ic + Ib, substrate carries 0.
        const dev = "device" in f.inst ? (() => { try { return findDevice(pdk, (f.inst as DeviceInstance).device); } catch { return null; } })() : null;
        if (dev && (dev.kind === "npn" || dev.kind === "pnp")) {
          const op = opBy.get(lc(f.path));
          const ic = op?.ic !== undefined && Number.isFinite(op.ic) ? Math.abs(op.ic) : i;
          const ib = op?.ib !== undefined && Number.isFinite(op.ib) ? Math.abs(op.ib) : 0;
          const ie = op?.ie !== undefined && Number.isFinite(op.ie) ? Math.abs(op.ie) : ic + ib;
          for (const pin of dev.pins) {
            const n = f.nets[pin.name];
            if (!n) continue;
            if (pin.role === "collector") addBranch(n, ic);
            else if (pin.role === "base") addBranch(n, ib);
            else if (pin.role === "emitter") addBranch(n, ie);
          }
          continue;
        }
        // Exclude substrate/bulk pins on PDK resistors and diodes: their body current flows through their main terminals.
        const emNets = dev
          ? dev.pins.filter((p) => p.role !== "substrate" && p.role !== "bulk").map((p) => f.nets[p.name]).filter(Boolean)
          : Object.values(f.nets);
        for (const n of new Set(emNets)) addBranch(n, i);
      }
      for (const [n, sum] of sumSignal) netI.set(n, Math.max(maxSignal.get(n) ?? 0, sum / 2));
      for (const [n, i] of sumOnRail) netI.set(n, Math.max(netI.get(n) ?? 0, i));
      // Ground shapes in a layout are named after the circuit's ground net, or gnd / vss / 0.
      const g = sumOnRail.get("0");
      if (g !== undefined) for (const alias of ["0", "gnd", "vss", lc(circuit.ground)]) netI.set(alias, Math.max(netI.get(alias) ?? 0, g));
    }
    const temperature = o.temperature;
    const limits = emLimitsFor(input.layout, o.emLimits, { pdk, ...(temperature !== undefined ? { temperature } : {}) });
    const cutLimits = emCutLimitsFor(pdk, o.emCutLimits, temperature);
    // An override of a layer's limit per µm replaces its narrow-line allowance too.
    const narrow = Object.fromEntries(Object.entries(emNarrowFor(pdk, temperature)).filter(([l]) => o.emLimits?.[l as LayerName] === undefined)) as Partial<Record<LayerName, number>>;
    const worst = new Map<string, { shape: string; layer: LayerName; width: number; cap: number; i: number }>();
    for (const s of input.layout.shapes) {
      if (!s.net) continue;
      const j = limits[s.layer];
      if (j === undefined || LAYER[s.layer]?.kind !== "metal") continue;
      if (s.role === "contact" || s.role === "via" || s.role === "marker") continue;
      const i = netI.get(lc(s.net));
      if (i === undefined || i <= 0) continue;
      layoutChecked = true;
      const widthUm = Math.min(Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1)) / 1000;
      const cap = Math.max(widthUm * j, narrow[s.layer] ?? 0) * 1e-3; // A
      const prev = worst.get(lc(s.net));
      if (!prev || cap / i < prev.cap / prev.i) worst.set(lc(s.net), { shape: s.id, layer: s.layer, width: widthUm, cap, i });
    }
    for (const [net, w] of worst) {
      const use = w.i / w.cap;
      const sev: LintSeverity | null = use > 1 ? "error" : use > 0.8 ? "warning" : null;
      if (!sev) continue;
      const jmA = limits[w.layer]!;
      const need = (w.i * 1e3) / jmA;
      add({
        id: `em-width-${net}`,
        severity: sev,
        category: "em",
        rule: "em-width",
        net,
        value: w.i,
        limit: w.cap,
        unit: "A",
        message: `Net ${net} carries ${Number((w.i * 1e3).toPrecision(3))} mA through a ${Number(w.width.toPrecision(3))} µm ${LAYER[w.layer].label} trace (shape ${w.shape}); the ${jmA.toFixed(2)} mA/µm electromigration limit allows ${Number((w.cap * 1e3).toPrecision(3))} mA.`,
        fix: `Widen the ${LAYER[w.layer].label} route on ${net} to at least ${Number((need * 1.25).toPrecision(3))} µm (25 % margin), strap it on a second layer, or move it to a thicker metal.`,
      });
    }

    // Contacts and vias: the net's current is taken to divide over all its cuts on a layer (parallel
    // fingers and straps); the IR-drop mesh (core/em-check.ts) solves the supplies' real split.
    emCuts = [];
    const cutsBy = new Map<string, LayoutRect[]>();
    for (const s of input.layout.shapes) {
      if (!s.net || LAYER[s.layer]?.kind !== "cut" || cutLimits[s.layer] === undefined) continue;
      const i = netI.get(lc(s.net));
      if (i === undefined || i <= 0) continue;
      const key = `${lc(s.net)}|${s.layer}`;
      const list = cutsBy.get(key);
      if (list) list.push(s);
      else cutsBy.set(key, [s]);
    }
    const worstCut = new Map<string, { layer: LayerName; cuts: number; perCut: number; limit: number; i: number; at: LayoutRect }>();
    for (const [key, cuts] of cutsBy) {
      const [net, layer] = key.split("|") as [string, LayerName];
      const i = netI.get(net)!;
      const limit = cutLimits[layer]!;
      const perCut = (i * 1e3) / cuts.length;
      layoutChecked = true;
      const prev = worstCut.get(net);
      if (!prev || perCut / limit > prev.perCut / prev.limit) worstCut.set(net, { layer, cuts: cuts.length, perCut, limit, i, at: cuts[0] });
    }
    for (const [net, w] of worstCut) {
      const use = w.perCut / w.limit;
      const sev: LintSeverity | null = use > 1 ? "error" : use > 0.8 ? "warning" : null;
      if (!sev) continue;
      const need = Math.ceil((w.i * 1e3 * 1.25) / w.limit);
      emCuts.push({
        id: `em-cut-${net}`,
        severity: sev,
        category: "em",
        rule: "em-cut",
        net,
        value: w.perCut,
        limit: w.limit,
        unit: "mA/cut",
        message: `Net ${net} carries ${Number((w.i * 1e3).toPrecision(3))} mA through ${w.cuts} ${LAYER[w.layer].label.toLowerCase()} cut${w.cuts === 1 ? "" : "s"}: ${Number(w.perCut.toPrecision(3))} mA per cut against the ${Number(w.limit.toPrecision(3))} mA electromigration limit.`,
        fix: `Use at least ${need} ${LAYER[w.layer].label.toLowerCase()} cuts on ${net} (25 % margin): a wider via array where the current enters and leaves, or more contacts along the diffusion.`,
      });
    }
  }

  // ---------- contacts and vias ----------
  if (input.layout && emCuts) {
    for (const v of emCuts) add(v);
  }
  if (input.layout && (layoutChecked || (irCurrents && Object.keys(irCurrents).length))) {
    const basis = dcBasisNote(circuit, irCurrents ?? {}, !!input.transient);
    if (basis) add(basis);
  }

  // ---------- static IR drop ----------
  let ir: IrDropReport | undefined;
  if (input.layout && irCurrents && Object.keys(irCurrents).length) {
    try {
      ir = irDrop(circuit, input.layout, { pdk }, { deviceCurrents: irCurrents, ...(o.irDropFraction !== undefined ? { limitFraction: o.irDropFraction } : {}) });
    } catch {
      ir = undefined;
    }
    for (const n of ir?.nets ?? []) {
      const use = n.limit > 0 ? n.worstDrop / n.limit : 0;
      const sev: LintSeverity | null = use > 1 ? "error" : use > 0.8 ? "warning" : null;
      if (!sev) continue;
      add({
        id: `ir-drop-${n.net}`,
        severity: sev,
        category: "ir",
        rule: "ir-drop",
        net: n.net,
        ...(n.worstAt.device ? { device: n.worstAt.device } : {}),
        value: n.worstDrop,
        limit: n.limit,
        unit: "V",
        message: `Static IR drop on ${n.net}: ${formatVolts(n.worstDrop)} at ${n.worstAt.device ?? `shape ${n.worstAt.shape}`} with ${Number((n.current * 1e3).toPrecision(3))} mA drawn (${Number(n.resistance.toPrecision(3))} Ω from the pins); the limit is ${formatVolts(n.limit)}.`,
        fix: n.fix ?? `Widen the ${n.net} metal between its pin and ${n.worstAt.device ?? "the worst point"}, or add a second ${n.net} pin nearer to it.`,
      });
    }
  }

  const order: Record<LintSeverity, number> = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.category.localeCompare(b.category) || (a.device ?? a.net ?? "").localeCompare(b.device ?? b.net ?? ""));
  const byCategory: Record<LintCategory, number> = { soa: 0, matching: 0, bulk: 0, bias: 0, em: 0, ir: 0, rf: 0 };
  for (const f of findings) byCategory[f.category]++;
  return {
    findings,
    summary: {
      errors: findings.filter((f) => f.severity === "error").length,
      warnings: findings.filter((f) => f.severity === "warning").length,
      infos: findings.filter((f) => f.severity === "info").length,
      total: findings.length,
      byCategory,
    },
    checked: { devices: mos.length + others.length, dc: dcChecked, transient: tranChecked, layout: layoutChecked },
    ...(ir ? { irDrop: ir } : {}),
  };
}

// ---------- RF ----------

type AddFinding = (f: Omit<AnalogLintFinding, "id"> & { id?: string }) => void;

/** Pins of an instance that conduct DC between each other (groups), for the DC-path check. */
function dcGroups(f: FlatDevice, pdk: Pdk): string[][] {
  const inst = f.inst as unknown as Record<string, unknown>;
  const n = f.nets;
  const all = Object.values(n);
  if ("passive" in inst) return inst.passive === "c" ? [] : [all];
  if ("source" in inst) return inst.source === "voltage" ? [all] : [];
  if ("port" in inst || "probe" in inst || "switch" in inst || "balun" in inst) return [all];
  if ("controlled" in inst) return inst.controlled === "vcvs" || inst.controlled === "ccvs" ? [[n.p, n.n]] : [];
  if ("behavioral" in inst) return inst.behavioral === "voltage" ? [[n.p, n.n]] : [];
  if ("opamp" in inst) return [[n.out, "0"]];
  if ("tline" in inst) return [[n.p1, n.p2], [n.n1, n.n2]];
  if ("device" in inst) {
    let dev: PdkDevice;
    try {
      dev = findDevice(pdk, (inst as unknown as DeviceInstance).device);
    } catch {
      return [all];
    }
    if (dev.kind === "capacitor") return [];
    if (dev.kind === "nmos" || dev.kind === "pmos") return [dev.pins.filter((p) => p.role === "drain" || p.role === "source").map((p) => n[p.name]).filter(Boolean)];
    return [all];
  }
  if ("block" in inst || "nets" in inst) return [Object.values(n)];
  return [];
}

function rfChecks(input: AnalogLintInput, flat: FlatDevice[], railV: Map<string, number>, ports: Set<string>, drivers: Map<string, number>, mos: Mos[], add: AddFinding) {
  // Two-port stability across the whole S-parameter sweep.
  const sp = input.sp;
  if (sp && sp.freq.length) {
    const met = twoPortMetrics(sp.s11, sp.s12, sp.s21, sp.s22);
    let worst = -1;
    for (let i = 0; i < met.mu.length; i++) if (Number.isFinite(met.mu[i]) && (worst < 0 || met.mu[i] < met.mu[worst])) worst = i;
    let worstK = -1;
    for (let i = 0; i < met.k.length; i++) if (Number.isFinite(met.k[i]) && (worstK < 0 || met.k[i] < met.k[worstK])) worstK = i;
    const fq = (i: number) => `${Number((sp.freq[i] / 1e9).toPrecision(3))} GHz`;
    if (worst >= 0 && (met.mu[worst] < 1 || (worstK >= 0 && met.k[worstK] < 1))) {
      const mu = met.mu[worst];
      add({
        id: "rf-rf-stability",
        severity: mu < 1 ? "error" : "warning",
        category: "rf",
        rule: "rf-stability",
        value: mu,
        limit: 1,
        unit: "",
        message: `The two-port is only conditionally stable: µ falls to ${mu.toFixed(3)} at ${fq(worst)}${worstK >= 0 ? ` and Rollett K to ${met.k[worstK].toFixed(3)} at ${fq(worstK)}` : ""}. Some source or load impedances make it oscillate.`,
        fix: "Add resistive loading or feedback where µ dips (a series gate resistor, a shunt RC at the drain or a resistor in the LC tank), or improve the reverse isolation with a cascode. Check the stability circles on the Smith chart.",
      });
    }
  }

  // AC-coupled nets with no DC path to ground or a supply.
  const parent = new Map<string, string>();
  const find = (a: string): string => {
    let r = a;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(a, r);
    return r;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  const nets = new Set<string>();
  const capNets = new Map<string, string[]>();
  for (const f of flat) {
    for (const v of Object.values(f.nets)) {
      nets.add(v);
      if (!parent.has(v)) parent.set(v, v);
    }
    for (const g of dcGroups(f, input.pdk)) for (let i = 1; i < g.length; i++) union(g[0], g[i]);
    const isCap = ("passive" in f.inst && (f.inst as { passive: string }).passive === "c") || ("device" in f.inst && (() => {
      try {
        return findDevice(input.pdk, (f.inst as DeviceInstance).device).kind === "capacitor";
      } catch {
        return false;
      }
    })());
    if (isCap) for (const v of Object.values(f.nets)) capNets.set(v, [...(capNets.get(v) ?? []), f.path]);
  }
  const anchors = new Set<string>(["0", ...railV.keys(), ...ports, ...(input.options?.supplyNets ?? []).map(lc), ...(input.circuit.globals ?? []).map(lc)]);
  const grounded = new Set<string>();
  for (const a of anchors) if (parent.has(a)) grounded.add(find(a));
  const gateOnly = new Set(mos.filter((t) => !drivers.has(t.g)).map((t) => t.g));
  const islands = new Map<string, string[]>();
  for (const n of nets) {
    if (anchors.has(n) || gateOnly.has(n)) continue;
    const r = find(n);
    if (grounded.has(r)) continue;
    islands.set(r, [...(islands.get(r) ?? []), n]);
  }
  for (const group of islands.values()) {
    const caps = [...new Set(group.flatMap((n) => capNets.get(n) ?? []))];
    if (!caps.length) continue;
    const gates = mos.filter((t) => group.includes(t.g)).map((t) => t.path);
    const name = group.sort()[0];
    add({
      id: `rf-rf-floating-dc-${name}`,
      severity: "warning",
      category: "rf",
      rule: "rf-floating-dc",
      net: name,
      devices: [...caps, ...gates],
      message: `${group.length > 1 ? `Nets ${group.slice(0, 4).join(", ")}${group.length > 4 ? "…" : ""} have` : `Net ${name} has`} no DC path to ground or a supply: ${caps.length > 1 ? "capacitors" : "capacitor"} ${caps.slice(0, 4).join(", ")} AC-couple ${group.length > 1 ? "them" : "it"}${gates.length ? ` into the gate of ${gates.join(", ")}` : ""}. The DC voltage is undefined (the simulator holds it with leakage alone).`,
      fix: `Add a bias path to ${name}: a large resistor (10–100 kΩ) or an RF choke (an inductor well above the signal's reactance) to a bias voltage or to ground, or a bias tee.`,
    });
  }

  // RF ports: impedance and numbering.
  const seen = new Map<number, string>();
  for (const f of flat) {
    if (!("port" in f.inst)) continue;
    const pi = f.inst as unknown as { id: string; port: number; z0: number };
    if (!(pi.z0 > 0)) {
      add({ id: `rf-rf-port-z0-${f.path}`, severity: "error", category: "rf", rule: "rf-port-z0", device: f.path, value: pi.z0, unit: "Ω", message: `RF port ${f.path} has Z0 = ${pi.z0} Ω; a port needs a positive reference impedance.`, fix: "Set the port's Z0 to the system impedance, usually 50 Ω." });
    } else if (pi.z0 < 5 || pi.z0 > 500) {
      add({ id: `rf-rf-port-z0-${f.path}`, severity: "warning", category: "rf", rule: "rf-port-z0", device: f.path, value: pi.z0, unit: "Ω", message: `RF port ${f.path} has an unusual Z0 of ${Number(pi.z0.toPrecision(4))} Ω; S-parameters and powers are referred to it.`, fix: "Use 50 Ω (or 75 Ω / 100 Ω differential) unless the port really faces that impedance; put a matching network in the schematic instead." });
    }
    const other = seen.get(pi.port);
    if (other) add({ id: `rf-rf-port-num-${pi.port}`, severity: "error", category: "rf", rule: "rf-port-z0", device: f.path, devices: [other, f.path], message: `RF ports ${other} and ${f.path} both have port number ${pi.port}; S-parameters cannot tell them apart.`, fix: "Number the RF ports 1, 2, 3… once each." });
    else seen.set(pi.port, f.path);
  }
}

// ---------- building the input from simulator results ----------

function plotVars(p: PlotLike): string[] {
  return (p.variables ?? p.vars ?? []).map((v) => v.name);
}

/** ngspice vector name -> flattened net ("v(xb1.n3)" -> "b1/n3"); null when not a net voltage. */
export function vectorToNet(vector: string): string | null {
  const m = /^v\(([^@#()]+)\)$/i.exec(vector.trim());
  const name = m ? m[1] : /^[a-z_][\w.]*$/i.test(vector) && !/^(time|frequency)$/i.test(vector) ? vector : null;
  if (!name || name.includes("#")) return null;
  const segs = name.toLowerCase().split(".");
  if (segs.length === 1) return segs[0];
  if (!segs.slice(0, -1).every((s) => s.startsWith("x"))) return null;
  return [...segs.slice(0, -1).map((s) => s.slice(1)), segs[segs.length - 1]].join("/");
}

/**
 * Lint input from a run's plots: device operating points and net voltages from the operating
 * point, and net waveforms from the first transient analysis.
 */
export function lintInputFromPlots(circuit: Circuit, pdk: Pdk, plots: PlotLike[]): Pick<AnalogLintInput, "op" | "netVoltages" | "transient" | "sp"> {
  const opPlot = plots.find((p) => /operating point/i.test(p.name) || (plots.length === 1 && p.data.every((c) => c.length === 1)));
  let op: OpValues[] | null = null;
  let netVoltages: Record<string, number> | null = null;
  if (opPlot) {
    const names = plotVars(opPlot).map(lc);
    const lookup = (v: string) => {
      const i = names.indexOf(lc(v));
      return i < 0 ? undefined : opPlot.data[i][0];
    };
    try {
      op = readOp(opPlan(circuit, pdk).entries, lookup);
    } catch {
      op = null;
    }
    netVoltages = {};
    names.forEach((n, i) => {
      const net = vectorToNet(n);
      if (net && opPlot.data[i].length) netVoltages![net] = opPlot.data[i][0];
    });
  }
  let transient: LintTransient | null = null;
  const tran = plots.find((p) => /transient/i.test(p.name));
  if (tran) {
    const names = plotVars(tran).map(lc);
    const ti = names.indexOf("time");
    if (ti >= 0 && tran.data[ti].length) {
      const nets: Record<string, ArrayLike<number>> = {};
      names.forEach((n, i) => {
        const net = vectorToNet(n);
        if (net && i !== ti && tran.data[i].length === tran.data[ti].length) nets[net] = tran.data[i];
      });
      transient = { time: tran.data[ti], nets };
    }
  }
  let sp: AnalogLintInput["sp"] = null;
  const spPlot = plots.find((p) => /^sp analysis/i.test(p.name));
  if (spPlot?.imag) {
    const names = plotVars(spPlot).map(lc);
    const c = (n: string): ComplexSeries | null => {
      const i = names.indexOf(n);
      return i >= 0 && spPlot.imag?.[i] ? { re: spPlot.data[i], im: spPlot.imag[i] } : null;
    };
    const [s11, s12, s21, s22] = ["s_1_1", "s_1_2", "s_2_1", "s_2_2"].map(c);
    if (s11 && s12 && s21 && s22) sp = { freq: spPlot.data[0], s11, s12, s21, s22 };
  }
  return { op, netVoltages, transient, sp };
}

/**
 * The nets a device's `vMax` is measured between. A bipolar's substrate pin is left out: its
 * collector-substrate (or well) junction is the isolation, rated far above BVceo.
 */
function ratedNets(dev: PdkDevice, nets: Record<string, string | undefined>): string[] {
  const bipolar = dev.kind === "npn" || dev.kind === "pnp";
  return dev.pins.filter((p) => !(bipolar && p.role === "substrate")).map((p) => nets[p.name]).filter(Boolean) as string[];
}

/**
 * The isolation junction of a bipolar with a substrate pin: the n region (an NPN's collector,
 * else its base) against the p-substrate, or null when it has none.
 */
function isolationJunction(dev: PdkDevice, nets: Record<string, string | undefined>): { pin: string; n: string; sub: string } | null {
  if (dev.kind !== "npn" && dev.kind !== "pnp") return null;
  const sub = dev.pins.find((p) => p.role === "substrate");
  const n = dev.pins.find((p) => p.role === (dev.kind === "npn" ? "collector" : "base"));
  const subNet = sub && nets[sub.name], nNet = n && nets[n.name];
  return subNet && nNet ? { pin: dev.kind === "npn" ? "collector" : "base", n: nNet, sub: subNet } : null;
}
