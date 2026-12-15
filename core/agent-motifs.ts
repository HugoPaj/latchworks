// Token-efficient circuit digest and analog topology/motif detector.
//
// Architectural boundary note: this module bridges core simulation/lint/oppoint data with
// pure schematic model helpers from `core/model/` (connectivity, symbols, analyses, checks).
// It keeps zero DOM, React, or UI-store dependencies so it runs identically in Node (CLI,
// MCP server, tests) and headless workers.

import type { AnalogLintReport } from "./analog-lint.ts";
import type { OpValues } from "./oppoint.ts";
import { enabledAnalyses } from "./model/analyses.ts";
import { runChecks, type Issue } from "./model/checks.ts";
import { connectivity, type Connectivity } from "./model/connectivity.ts";
import { cellPorts, localPins, supplyNetName, type Env } from "./model/symbols.ts";
import { defaultCellView } from "./model/cell-views.ts";
import { cleanNetName, type Cell, type Part, type Project, type Volt } from "./model/types.ts";
import { inductorOffer } from "./layout-inductor.ts";

export interface DigestCompactIssue {
  id: string;
  severity: "error" | "warning";
  title: string;
  fix: string;
  parts?: string[];
}

export interface DigestDevice {
  name: string;
  kind: string;
  device?: string;
  params?: Record<string, number | string>;
  value?: string;
  /** pin -> net */
  pins: Record<string, string>;
  /** What the size gives, where the package can say: a spiral inductor's L, R, Q and self-resonance. */
  about?: string;
}

export interface AnalogMotif {
  type: "current_mirror" | "diff_pair" | "cascode" | "cmos_inverter" | "feedback" | "diode_connected" | "cross_coupled" | "mos_capacitor";
  devices: string[];
  nets: string[];
  note: string;
}

export interface CircuitDigest {
  cell: string;
  pdk: { id: string; name: string; node: string; supplies: Record<string, number>; corner: string };
  vars: Record<string, string>;
  ports: { name: string; dir: string }[];
  devices: DigestDevice[];
  nets: { count: number; named: string[] };
  motifs: AnalogMotif[];
  analyses: { enabled: string[]; engine: string; temperature?: number; details: Record<string, unknown> };
  specs: { name: string; kind: string; analysis: string; signal?: string; reference?: string; at?: number; from?: number; to?: number; edge?: string; min?: number; max?: number; expr?: string }[];
  checks: { errors: number; warnings: number; issues: DigestCompactIssue[] };
  op?: { device: string; region?: string; values: Record<string, number> }[];
  lint?: { errors: number; warnings: number; findings: { severity: string; rule: string; device?: string; message: string }[] };
  otherCells: string[];
  /** The cell's views (SPICE, extracted, behavioural); `default` the one a block netlists when the cell has no schematic. */
  views?: { id: string; kind: string; subckt?: string; default?: boolean }[];
}

export interface DigestOptions {
  /** Operating point (from a previous run) to fold in: OpValues[] or a Map by device path. */
  op?: OpValues[] | Map<string, OpValues> | null;
  lint?: AnalogLintReport | null;
  /** Largest number of issues / findings to list (default 8). */
  maxIssues?: number;
}

const sig = (n: number) => Number(n.toPrecision(4));

function engNum(v: number, unit = ""): string {
  if (!Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a === 0) return `0${unit}`;
  const steps: [number, string][] = [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"], [1e-15, "f"], [1e-18, "a"]];
  for (const [s, p] of steps) if (a >= s * 0.9995) return `${sig(v / s)}${p}${unit}`;
  return `${v.toExponential(3)}${unit}`;
}

function checksSafe(cell: Cell, env: Env): Issue[] {
  try {
    return runChecks(cell, env);
  } catch (e) {
    return [{ id: "check-crash", severity: "error", title: (e as Error).message, fix: "Undo the last change.", parts: [], wires: [], at: null }];
  }
}

function compactIssueDigest(i: Issue, cell: Cell): DigestCompactIssue {
  const names = i.parts.map((id) => cell.parts.find((p) => p.id === id)?.name).filter((n): n is string => !!n);
  return { id: i.id, severity: i.severity, title: i.title, fix: i.fix, ...(names.length ? { parts: names } : {}) };
}

function deviceDigest(part: Part, conn: Connectivity, env: Env): DigestDevice {
  const pins: Record<string, string> = {};
  for (const pin of localPins(part, env)) pins[pin.name] = conn.byPin.get(`${part.id}.${pin.name}`)?.name ?? "?";
  const out: DigestDevice = { name: part.name, kind: part.kind, pins };
  if (part.kind === "device") {
    const dev = env.pdk.devices.find((d) => d.id === part.device);
    out.kind = dev?.kind ?? "device";
    out.device = part.device;
    const params: Record<string, number | string> = {};
    for (const [k, v] of Object.entries(part.params ?? {})) params[k] = sig(v);
    for (const [k, v] of Object.entries(part.paramExprs ?? {})) params[k] = v;
    out.params = params;
    // Not when a size is an expression: the numbers stored beside it may be stale.
    const coil = dev?.kind === "inductor" && !Object.keys(part.paramExprs ?? {}).length ? inductorOffer(env.pdk, dev.id, part.params ?? {}) : null;
    if (coil) out.about = coil.text;
  } else if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
    const unit = { res: "Ω", cap: "F", ind: "H" }[part.kind];
    out.value = part.valueExpr ?? (part.value !== undefined ? engNum(part.value, unit) : "default");
  } else if (part.kind === "vsource" || part.kind === "isource" || part.kind === "port") {
    const u = part.kind === "isource" ? "A" : "V";
    const lv = (v: Volt) => (typeof v === "number" ? engNum(v, u) : `supply(${v.supply})`);
    const w = part.wave;
    out.value = !w ? "" : w.type === "dc" ? `dc ${part.dcExpr?.trim() ? `${part.dcExpr.trim()} (${lv(w.v)})` : lv(w.v)}` : w.type === "pulse" ? `pulse ${lv(w.v1)}→${lv(w.v2)} per ${engNum(w.period, "s")}` : w.type === "sine" ? `sine ${engNum(w.amplitude, u)} @ ${engNum(w.freq, "Hz")}` : `pwl ${w.points.length} pts`;
    if (part.ac) out.value += ` ac ${part.ac.mag}${part.ac.phase ? ` ∠${part.ac.phase}°` : ""}`;
  } else if (part.kind === "block") {
    out.device = env.project.cells.find((c) => c.id === part.cell)?.name;
    if (part.blockParams) out.params = { ...part.blockParams };
  } else if (part.kind === "opamp") out.value = `A=${engNum(part.gain ?? 0)} GBW=${engNum(part.gbw ?? 0, "Hz")}`;
  return out;
}

interface MosView {
  name: string;
  kind: "nmos" | "pmos";
  d: string;
  g: string;
  s: string;
  w?: number;
  l?: number;
}

/**
 * Finds classic analog structures from device connectivity: current mirrors (shared gate,
 * one diode-connected), differential pairs (shared tail), cascode stacks, CMOS inverters,
 * cross-coupled pairs and feedback paths.
 */
export function detectAnalogMotifs(all: DigestDevice[], rails: { ground: string[]; supplies: string[] } = { ground: ["0"], supplies: ["vdd"] }): AnalogMotif[] {
  const motifs: AnalogMotif[] = [];
  const railSet = new Set([...rails.ground, ...rails.supplies].map((n) => n.toLowerCase()));
  const isRail = (n: string) => railSet.has(n.toLowerCase());
  // A current probe (a loop-gain probe in a feedback path) is a wire: its two nets are one, under
  // the name of its first pin (a rail's when either is one).
  const alias = new Map<string, string>();
  const find = (n: string) => {
    for (let i = 0; alias.has(n) && i < all.length; i++) n = alias.get(n)!;
    return n;
  };
  for (const dv of all) {
    if (dv.kind !== "iprobe" || !dv.pins.p || !dv.pins.n) continue;
    const a = find(dv.pins.p), b = find(dv.pins.n);
    if (a !== b) isRail(b) ? alias.set(a, b) : alias.set(b, a);
  }
  const devices = !alias.size ? all : all.filter((dv) => dv.kind !== "iprobe").map((dv) => ({ ...dv, pins: Object.fromEntries(Object.entries(dv.pins).map(([k, v]) => [k, find(v)])) }));
  const gndSet = new Set(rails.ground.map((x) => x.toLowerCase()));
  const supSet = new Set(rails.supplies.map((x) => x.toLowerCase()));
  const mos: MosView[] = [];
  const caps: MosView[] = [];
  for (const dv of devices) {
    if (dv.kind !== "nmos" && dv.kind !== "pmos") continue;
    const p = dv.pins;
    const pick = (...ks: string[]) => ks.map((k) => p[k]).find((x) => x !== undefined) ?? "?";
    const view: MosView = { name: dv.name, kind: dv.kind, d: pick("d", "drain", "D"), g: pick("g", "gate", "G"), s: pick("s", "source", "S"), w: typeof dv.params?.w === "number" ? dv.params.w : undefined, l: typeof dv.params?.l === "number" ? dv.params.l : undefined };
    // Drain and source on one net: a MOS capacitor (gate against the channel), not a stage.
    if (view.d === view.s && view.d !== "?") {
      caps.push(view);
      motifs.push({ type: "mos_capacitor", devices: [view.name], nets: [view.g, view.d], note: `${view.name} is a MOS capacitor: gate ${view.g} against the channel on ${view.d}` });
      continue;
    }
    mos.push(view);
  }

  // Diode-connected devices and current mirrors (O(N) grouping without spread copies).
  const diode = mos.filter((m) => m.d === m.g);
  const byGate = new Map<string, MosView[]>();
  for (const m of mos) {
    const k = `${m.kind}|${m.g}|${m.s}`;
    let group = byGate.get(k);
    if (!group) {
      group = [];
      byGate.set(k, group);
    }
    group.push(m);
  }
  const inMirror = new Set<string>();
  for (const group of byGate.values()) {
    if (group.length < 2) continue;
    const ref = group.find((m) => m.d === m.g);
    if (!ref) continue;
    const outs = group.filter((m) => m !== ref);
    const ratio = outs.map((o) => (o.w && ref.w ? `${o.name}:${sig(o.w / ref.w)}x` : o.name)).join(", ");
    motifs.push({ type: "current_mirror", devices: [ref.name, ...outs.map((o) => o.name)], nets: [ref.g, ...outs.map((o) => o.d)], note: `${ref.kind.toUpperCase()} mirror: ${ref.name} (diode, gate ${ref.g}) → ${ratio}` });
    for (const m of group) inMirror.add(m.name);
  }

  // Differential pairs: same kind, same non-rail source, different gates and drains.
  const mirrorRef = (m: MosView) => m.d === m.g && mos.some((o) => o !== m && o.kind === m.kind && o.g === m.g && o.s === m.s);
  const seenPair = new Set<string>();
  const inPair = new Set<string>();
  for (let i = 0; i < mos.length; i++)
    for (let j = i + 1; j < mos.length; j++) {
      const a = mos[i], b = mos[j];
      if (a.kind !== b.kind || a.s !== b.s || isRail(a.s) || a.g === b.g || a.d === b.d) continue;
      // A mirror's diode is no input; a pair device with its gate on its own drain is a unity-gain
      // buffer's inverting input (its gate on the output it drives).
      if (mirrorRef(a) || mirrorRef(b) || (a.d === a.g && b.d === b.g)) continue;
      // One's gate on the other's drain is positive feedback (a latch, a Schmitt trigger's
      // hysteresis device), not a pair amplifying a difference of two inputs.
      if (a.g === b.d || b.g === a.d) continue;
      const key = [a.name, b.name].sort().join("|");
      if (seenPair.has(key)) continue;
      seenPair.add(key);
      const tail = mos.find((t) => t.d === a.s && t !== a && t !== b);
      const matched = a.w !== undefined && a.w === b.w && a.l === b.l;
      inPair.add(a.name);
      inPair.add(b.name);
      motifs.push({ type: "diff_pair", devices: [a.name, b.name, ...(tail ? [tail.name] : [])], nets: [a.g, b.g, a.d, b.d, a.s], note: `${a.kind.toUpperCase()} differential pair ${a.name}/${b.name}: inputs ${a.g}/${b.g}, outputs ${a.d}/${b.d}, tail ${a.s}${tail ? ` (tail ${tail.name})` : ""}${matched ? "" : " — sizes differ (offset!)"}` });
    }

  for (const m of diode) if (!inMirror.has(m.name) && !inPair.has(m.name)) motifs.push({ type: "diode_connected", devices: [m.name], nets: [m.d], note: `${m.name} is diode-connected (gate = drain = ${m.d})` });

  // Cascodes: drain of one device is the source of another of the same kind, and nothing else uses that node's gate.
  const nodeDeviceCount = new Map<string, number>();
  for (const dv of devices) {
    for (const net of new Set(Object.values(dv.pins))) {
      nodeDeviceCount.set(net, (nodeDeviceCount.get(net) ?? 0) + 1);
    }
  }
  for (const a of mos)
    for (const b of mos) {
      if (a === b || a.kind !== b.kind || a.d !== b.s || isRail(a.d)) continue;
      if (b.g === a.d) continue;
      if ((nodeDeviceCount.get(a.d) ?? 0) > 3) continue;
      // Two devices with their sources on a.d share it as a tail: a differential pair, not two cascodes.
      if (mos.filter((m) => m.s === a.d && m.kind === a.kind).length > 1) continue;
      // A gate either device shares with an opposite device driving the stack's output is logic
      // (a NAND's series pull-down, a clocked stage): a switch stack, not a cascode. The output is
      // up the stack: a NAND3's lower pair reaches it through the device above.
      const outs = new Set([b.d]);
      for (let top = b, i = 0; i < 4; i++) {
        const up = mos.filter((m) => m.kind === a.kind && m.s === top.d && !isRail(top.d));
        if (up.length !== 1) break;
        top = up[0];
        outs.add(top.d);
      }
      if (mos.some((m) => m.kind !== a.kind && outs.has(m.d) && (m.g === a.g || m.g === b.g))) continue;
      motifs.push({ type: "cascode", devices: [a.name, b.name], nets: [a.d, b.d], note: `${a.kind.toUpperCase()} cascode: ${b.name} (gate ${b.g}) stacked on ${a.name} via ${a.d}, output ${b.d}` });
    }

  // CMOS inverters: complementary pair sharing gate and drain.
  const nmosList = mos.filter((m) => m.kind === "nmos");
  const pmosList = mos.filter((m) => m.kind === "pmos");
  for (const n of nmosList)
    for (const p of pmosList) {
      if (n.g !== p.g || n.d !== p.d || n.g === n.d) continue;
      const rails2 = gndSet.has(n.s.toLowerCase()) && supSet.has(p.s.toLowerCase());
      motifs.push({ type: "cmos_inverter", devices: [n.name, p.name], nets: [n.g, n.d], note: `CMOS inverter ${n.name}/${p.name}: ${n.g} → ${n.d}${rails2 ? "" : " (stacked / not rail-to-rail)"}` });
    }

  // Gain graph: gate -> drain (MOS), base -> collector, opamp inputs -> output. Rails excluded.
  const edges = new Map<string, Set<string>>();
  const via = new Map<string, string>();
  const edge = (a: string, b: string, dev: string) => {
    if (isRail(a) || isRail(b) || a === b || a === "?" || b === "?") return;
    let set = edges.get(a);
    if (!set) {
      set = new Set();
      edges.set(a, set);
    }
    set.add(b);
    via.set(`${a}>${b}`, dev);
  };
  for (const m of mos) edge(m.g, m.d, m.name);
  for (const dv of devices) {
    if (dv.kind === "npn" || dv.kind === "pnp") edge(dv.pins.b ?? "?", dv.pins.c ?? "?", dv.name);
    if (dv.kind === "opamp") {
      edge(dv.pins.inp ?? "?", dv.pins.out ?? "?", dv.name);
      edge(dv.pins.inn ?? "?", dv.pins.out ?? "?", dv.name);
    }
  }
  const reach = (from: string, to: string): string[] | null => {
    const prev = new Map<string, string>();
    const q = [from];
    const seen = new Set([from]);
    for (let head = 0; head < q.length; head++) {
      const n = q[head];
      for (const m of edges.get(n) ?? []) {
        if (seen.has(m)) continue;
        seen.add(m);
        prev.set(m, n);
        if (m === to) {
          const path = [to];
          let c = to;
          while (prev.has(c)) path.unshift((c = prev.get(c)!));
          return path;
        }
        q.push(m);
      }
    }
    return null;
  };
  // Cross-coupled pairs and active loops (gate-drain cycles of two or more stages). Pairs of one
  // kind first: in a latch or a complementary VCO of two cross-coupled inverters, the NMOS pair and
  // the PMOS pair are the motifs, and an NMOS with the opposite PMOS is the same loop again. An
  // NMOS-PMOS pair is one only when neither device is in a pair of its own kind.
  const loops = new Set<string>();
  const crossed = new Set<string>();
  for (const sameKind of [true, false])
    for (const a of mos)
      for (const b of mos) {
        if (a === b || a.d === a.g || b.d === b.g || (a.kind === b.kind) !== sameKind) continue;
        if (a.g !== b.d || b.g !== a.d) continue;
        const key = [a.name, b.name].sort().join("|");
        if (loops.has(key)) continue;
        loops.add(key);
        if (!sameKind && (crossed.has(a.name) || crossed.has(b.name))) continue;
        crossed.add(a.name);
        crossed.add(b.name);
        motifs.push({ type: "cross_coupled", devices: [a.name, b.name], nets: [a.d, b.d], note: `Cross-coupled ${a.kind === b.kind ? a.kind.toUpperCase() : "CMOS"} pair ${a.name}/${b.name} (positive feedback: latch / negative resistance)` });
      }
  const crossNets = motifs.filter((m) => m.type === "cross_coupled").map((m) => new Set(m.nets));
  const acrossPair = (a: string, b: string) => crossNets.some((n) => n.size === 2 && n.has(a) && n.has(b));
  for (const start of edges.keys()) {
    for (const nxt of edges.get(start)!) {
      const back = reach(nxt, start);
      if (!back || back.length < 3) continue;
      const cyc = [start, ...back];
      const key = [...new Set(cyc)].sort().join("|");
      if (loops.has(key)) continue;
      loops.add(key);
      const devs = cyc.slice(0, -1).map((n, i) => via.get(`${n}>${cyc[i + 1]}`) ?? "?");
      if (devs.length === 2 && acrossPair(cyc[0], cyc[1])) continue;
      motifs.push({ type: "feedback", devices: devs, nets: cyc.slice(0, -1), note: `Active loop ${cyc.join(" → ")} through ${devs.join(", ")} (${devs.length % 2 ? "odd stage count: likely oscillator / negative feedback" : "even stage count: latch / positive feedback"})` });
    }
  }
  // Passive feedback: a resistor or capacitor from a stage output back to its input. Passives in
  // series (joined on a net nothing else touches, a Miller capacitor with its nulling resistor) are
  // one branch between their outer nets.
  type Branch = { names: string[]; kinds: string[]; ends: string[] };
  // A package passive's two terminals; its substrate or well pin (IHP's varactor: w, bn) is no end
  // of the branch.
  const passiveEnds = (pins: Record<string, string>) => {
    const a = pins.p ?? pins.plus, b = pins.n ?? pins.minus;
    return a !== undefined && b !== undefined ? [a, b] : Object.entries(pins).filter(([k]) => !/^(b|bn|bulk|sub|substrate|w|well)$/i.test(k)).map(([, v]) => v);
  };
  let branches: Branch[] = [
    ...devices.filter((dv) => ["res", "cap", "ind", "resistor", "capacitor", "inductor"].includes(dv.kind)).map((dv) => ({ names: [dv.name], kinds: [dv.kind], ends: passiveEnds(dv.pins) })),
    ...caps.map((c) => ({ names: [c.name], kinds: ["capacitor"], ends: [c.g, c.d] })),
  ];
  for (let joined = true; joined; ) {
    joined = false;
    for (const [net, count] of nodeDeviceCount) {
      if (count !== 2 || isRail(net)) continue;
      const two = branches.filter((x) => x.ends.length === 2 && x.ends.includes(net));
      if (two.length !== 2 || two[0] === two[1]) continue;
      const other = (x: Branch) => x.ends[x.ends[0] === net ? 1 : 0];
      const merged: Branch = { names: [...two[0].names, ...two[1].names], kinds: [...two[0].kinds, ...two[1].kinds], ends: [other(two[0]), other(two[1])] };
      branches = [...branches.filter((x) => !two.includes(x)), merged];
      nodeDeviceCount.delete(net);
      joined = true;
      break;
    }
  }
  for (const dv of branches) {
    const ends = dv.ends;
    if (ends.length < 2) continue;
    const [a, b] = ends;
    if (isRail(a) || isRail(b) || a === b) continue;
    // Across a cross-coupled pair's two outputs: its load (an LC tank, a latch's capacitance).
    if (acrossPair(a, b)) continue;
    const ab = reach(a, b);
    const ba = reach(b, a);
    const path = ab ?? ba;
    if (!path) continue;
    const out = ab ? b : a;
    const inp = ab ? a : b;
    const isCap = dv.kinds.some((k) => k === "cap" || k === "capacitor");
    const name = dv.names.join(" + ");
    motifs.push({ type: "feedback", devices: dv.names, nets: [out, inp], note: `${name} feeds ${out} back to ${inp} (${isCap ? (path.length === 2 ? "Miller compensation / capacitive feedback" : "capacitive feedback") : "resistive feedback"})` });
  }
  return motifs;
}

const ANALYSIS_DETAIL = (sim: Cell["sim"]): Record<string, unknown> => {
  const d: Record<string, unknown> = {};
  if (sim.tran) d.tran = { stop: sim.stop, step: sim.step };
  if (sim.dc?.on) d.dc = { source: sim.dc.source, start: sim.dc.start, stop: sim.dc.stop, step: sim.dc.step };
  if (sim.ac?.on) d.ac = { input: sim.ac.input, start: sim.ac.start, stop: sim.ac.stop, points: sim.ac.points };
  if (sim.noise?.on) d.noise = { output: sim.noise.output, input: sim.noise.input, start: sim.noise.start, stop: sim.noise.stop };
  if (sim.stb?.on) d.stb = { probe: sim.stb.probe };
  if (sim.sp?.on) d.sp = { start: sim.sp.start, stop: sim.sp.stop };
  if (sim.sweep?.on) d.sweep = { target: sim.sweep.target, start: sim.sweep.start, stop: sim.sweep.stop, count: sim.sweep.count };
  if (sim.mc?.on) d.mc = { runs: sim.mc.runs, seed: sim.mc.seed, ...(sim.mc.mode ? { mode: sim.mc.mode } : {}) };
  return d;
};

const OP_KEEP = ["id", "ids", "ic", "vgs", "vds", "vdsat", "vth", "vov", "gm", "gds", "gmid", "gm_id", "region", "cgg", "ft", "vbe", "vce", "i", "v"];

/** A compact, high-signal engineering summary of one cell (~400–800 tokens as text). */
export function describeCircuit(project: Project, cell: Cell, env: Env, opts: DigestOptions = {}): CircuitDigest {
  const conn = connectivity(cell, env);
  const electrical = cell.parts.filter((p) => !["gnd", "vdd", "pin", "label", "noconn"].includes(p.kind));
  const devices = electrical.map((p) => deviceDigest(p, conn, env));
  const supplies = Object.keys(env.pdk.supplies).map((k) => supplyNetName(k, env.pdk));
  const pinRails = cell.parts.filter((p) => p.kind === "pin" && (p.dir === "power" || p.dir === "ground")).map((p) => ({ name: cleanNetName(p.name), ground: p.dir === "ground" }));
  const motifs = detectAnalogMotifs(devices, { ground: ["0", ...pinRails.filter((p) => p.ground).map((p) => p.name)], supplies: [...supplies, ...pinRails.filter((p) => !p.ground).map((p) => p.name)] });
  const issues = checksSafe(cell, env);
  const max = opts.maxIssues ?? 8;
  const digest: CircuitDigest = {
    cell: cell.name,
    pdk: { id: env.pdk.id, name: env.pdk.manifest.name, node: env.pdk.manifest.node, supplies: Object.fromEntries(Object.entries(env.pdk.supplies).map(([k, s]) => [k, s.nominal])), corner: project.corner },
    vars: { ...(project.params ?? {}), ...(cell.params ?? {}) },
    ports: cellPorts(cell).map((p) => ({ name: p.name, dir: p.dir })),
    devices,
    nets: { count: conn.nets.length, named: conn.nets.filter((n) => n.named).map((n) => n.name) },
    motifs,
    analyses: { enabled: enabledAnalyses(cell.sim), engine: cell.sim.engine ?? "ngspice", ...(cell.sim.temperature !== undefined ? { temperature: cell.sim.temperature } : {}), details: ANALYSIS_DETAIL(cell.sim) },
    specs: (cell.specs?.measurements ?? []).map((m) => ({
      name: m.name,
      kind: m.kind,
      analysis: m.analysis,
      ...(m.signal ? { signal: m.signal } : {}),
      ...(m.reference ? { reference: m.reference } : {}),
      ...(m.at !== undefined ? { at: m.at } : {}),
      ...(m.from !== undefined ? { from: m.from } : {}),
      ...(m.to !== undefined ? { to: m.to } : {}),
      ...(m.edge ? { edge: m.edge } : {}),
      ...(m.min !== undefined ? { min: m.min } : {}),
      ...(m.max !== undefined ? { max: m.max } : {}),
      ...(m.expr ? { expr: m.expr } : {}),
    })),
    checks: { errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length, issues: issues.slice(0, max).map((i) => compactIssueDigest(i, cell)) },
    otherCells: project.cells.filter((c) => c.id !== cell.id).map((c) => c.name),
    ...(cell.views?.length ? { views: cell.views.map((v) => ({ id: v.id, kind: v.kind, ...(v.subckt ? { subckt: v.subckt } : {}), ...(v.id === defaultCellView(cell)?.id ? { default: true } : {}) })) } : {}),
  };
  const ops = opts.op ? (opts.op instanceof Map ? [...opts.op.values()] : opts.op) : null;
  if (ops?.length) {
    digest.op = ops.map((o) => {
      const values: Record<string, number> = {};
      for (const [k, v] of o.values) if (OP_KEEP.includes(k.toLowerCase()) || ops.length <= 4) values[k] = sig(v);
      return { device: o.path, ...(o.region ? { region: o.region } : {}), values };
    });
  }
  if (opts.lint) {
    digest.lint = {
      errors: opts.lint.summary.errors,
      warnings: opts.lint.summary.warnings,
      findings: opts.lint.findings.filter((f) => f.severity !== "info").slice(0, max).map((f) => ({ severity: f.severity, rule: f.rule, ...(f.device ? { device: f.device } : {}), message: f.message })),
    };
  }
  return digest;
}

const fmtParam = (v: number | string) => (typeof v === "number" ? String(v) : `{${v}}`);

/** The digest as compact Markdown. */
export function formatDigestText(d: CircuitDigest): string {
  const L: string[] = [];
  L.push(`# ${d.cell} — ${d.pdk.name} (${d.pdk.node}), corner ${d.pdk.corner}`);
  L.push(`Supplies: ${Object.entries(d.pdk.supplies).map(([k, v]) => `${k}=${v} V`).join(", ")}${d.otherCells.length ? ` · other cells: ${d.otherCells.join(", ")}` : ""}`);
  if (Object.keys(d.vars).length) L.push(`Vars: ${Object.entries(d.vars).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  if (d.ports.length) L.push(`Ports: ${d.ports.map((p) => `${p.name}(${p.dir})`).join(", ")}`);
  if (d.views?.length) L.push(`Views: ${d.views.map((v) => `${v.id} (${v.kind}${v.subckt ? `, .subckt ${v.subckt}` : ""})${v.default ? ": a block of this cell netlists it, the cell having no schematic" : ""}`).join("; ")}`);
  L.push(`## Devices (${d.devices.length}) · ${d.nets.count} nets`);
  for (const dv of d.devices) {
    // Every size the device has (an inductor's s, d and nr, a varactor's nx), the usual four first.
    const first = ["w", "l", "nf", "m"], rank = (k: string) => (first.includes(k) ? first.indexOf(k) : first.length);
    const params = dv.params ? Object.entries(dv.params).sort(([a], [b]) => rank(a) - rank(b)).map(([k, v]) => `${k}=${fmtParam(v)}`).join(" ") : "";
    const pins = Object.entries(dv.pins).map(([k, v]) => `${k}:${v}`).join(" ");
    L.push(`- ${dv.name} ${dv.device ?? dv.kind}${params ? ` ${params}` : ""}${dv.value ? ` ${dv.value}` : ""} [${pins}]${dv.about ? ` (${dv.about})` : ""}`);
  }
  if (d.motifs.length) {
    L.push(`## Motifs`);
    for (const m of d.motifs) L.push(`- ${m.type}: ${m.note}`);
  }
  L.push(`## Analyses: ${d.analyses.enabled.join(", ") || "none"} (${d.analyses.engine}${d.analyses.temperature !== undefined ? `, ${d.analyses.temperature} °C` : ""})`);
  for (const [k, v] of Object.entries(d.analyses.details)) L.push(`- ${k}: ${Object.entries(v as Record<string, unknown>).map(([a, b]) => `${a}=${typeof b === "number" ? engNum(b) : b}`).join(" ")}`);
  if (d.specs.length) {
    L.push(`## Specs`);
    for (const s of d.specs) {
      const where = [s.reference ? `vs ${s.reference}` : "", s.at !== undefined ? `at ${engNum(s.at)}` : "", s.from !== undefined || s.to !== undefined ? `from ${s.from !== undefined ? engNum(s.from) : "start"} to ${s.to !== undefined ? engNum(s.to) : "end"}` : "", s.edge ? `${s.edge} edge` : ""].filter(Boolean).join(", ");
      L.push(`- ${s.name}: ${s.kind}${s.signal ? `(${s.signal})` : ""}${s.expr ? ` = ${s.expr}` : ""}${where ? ` ${where}` : ""} [${s.analysis}]${s.min !== undefined ? ` ≥ ${engNum(s.min)}` : ""}${s.max !== undefined ? ` ≤ ${engNum(s.max)}` : ""}`);
    }
  }
  L.push(`## Checks: ${d.checks.errors} errors, ${d.checks.warnings} warnings`);
  for (const i of d.checks.issues) L.push(`- ${i.severity === "error" ? "ERROR" : "warn"} ${i.title}${i.parts ? ` (${i.parts.join(", ")})` : ""} — ${i.fix}`);
  if (d.op?.length) {
    L.push(`## Operating point`);
    for (const o of d.op) L.push(`- ${o.device}${o.region ? ` [${o.region}]` : ""} ${Object.entries(o.values).map(([k, v]) => `${k}=${engNum(v)}`).join(" ")}`);
  }
  if (d.lint) {
    L.push(`## Analog lint: ${d.lint.errors} errors, ${d.lint.warnings} warnings`);
    for (const f of d.lint.findings) L.push(`- ${f.severity} ${f.rule}${f.device ? ` ${f.device}` : ""}: ${f.message}`);
  }
  return L.join("\n");
}
