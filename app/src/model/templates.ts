// Starter circuit library: classic analog, mixed-signal, RF and oscillator topologies,
// built for whichever PDK the project uses. Devices come from the package (its default
// transistors, or the closest device of the needed kind), sizes are clamped to its limits
// and bias levels follow its supply, so every template passes the design checks and is
// ready to simulate on any PDK.

import { clampParam } from "../../../core/gmid.ts";
import type { DeviceKind, Pdk, PdkDevice } from "../../../core/pdk.ts";
import { addPart, addWires } from "./edit.ts";
import { localPins, partPins, type Env } from "./symbols.ts";
import { uid, type Cell, type Measurement, type Part, type Project, type SimSettings, type Volt } from "./types.ts";

export type TemplateCategory = "Analog" | "Mixed-Signal" | "RF" | "Oscillators";

export interface StarterTemplate {
  id: string;
  name: string;
  category: TemplateCategory;
  description: string;
  /** Short topology notes shown in the gallery. */
  highlights: string[];
  /** Analyses the template comes set up for. */
  analyses: string[];
}

export const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: "miller_opamp",
    name: "Two-stage Miller op-amp",
    category: "Analog",
    description: "NMOS differential pair with PMOS mirror load, PMOS common-source second stage and Miller compensation with a nulling resistor. Connected as a unity-gain buffer with a loop-stability probe in the feedback path.",
    highlights: ["Diff pair + active mirror load", "CS second stage", "Miller Cc + nulling Rz", "Tail current from a reference mirror", "iprobe for loop gain and phase margin"],
    analyses: ["Operating point", "Stability (loop gain, phase margin)"],
  },
  {
    id: "folded_cascode",
    name: "Folded-cascode OTA",
    category: "Analog",
    description: "NMOS input pair folded into PMOS cascodes, with a self-biased NMOS cascode mirror at the bottom. Cascode gate voltages come from wide-swing diode bias branches fed by one reference current.",
    highlights: ["NMOS input pair", "PMOS folding current sources + cascodes", "Wide-swing NMOS cascode mirror", "Single reference current", "Open-loop AC setup"],
    analyses: ["Operating point", "AC (gain, bandwidth, phase margin)"],
  },
  {
    id: "ring_vco",
    name: "Five-stage ring oscillator",
    category: "Oscillators",
    description: "Five minimum-size CMOS inverters in a ring. Initial conditions break the symmetry so the transient starts oscillating at once.",
    highlights: ["5 inverters in a loop", "Initial-condition start-up kick", "Frequency measurement included"],
    analyses: ["Transient (frequency)"],
  },
  {
    id: "strongarm",
    name: "StrongARM dynamic comparator",
    category: "Mixed-Signal",
    description: "Clocked tail, NMOS input pair, cross-coupled NMOS/PMOS latch and four PMOS precharge switches. A 10 mV input difference is resolved on every clock edge.",
    highlights: ["Clocked tail switch", "Cross-coupled latch", "Precharge of outputs and internal nodes", "Pulse clock and DC inputs"],
    analyses: ["Transient (decision and reset)"],
  },
  {
    id: "ldo",
    name: "Low-dropout regulator",
    category: "Analog",
    description: "Error amplifier driving a large PMOS pass device, resistive feedback divider, load current and output capacitor with ESR. A stability probe sits in the feedback path; a DC sweep of the load gives the load regulation.",
    highlights: ["PMOS pass device", "Feedback divider", "Load capacitor with ESR zero", "iprobe for loop stability", "Load-regulation DC sweep"],
    analyses: ["Operating point", "Stability", "DC sweep of load current"],
  },
  {
    id: "bandgap",
    name: "Bandgap reference core",
    category: "Analog",
    description: "Two-branch PTAT/CTAT core: bipolars at a 1:8 ratio with an error amplifier forcing equal branch voltages, and a third mirrored branch producing the reference. Uses the PDK's bipolars (or diodes) and its higher-voltage domain when the core supply is too low.",
    highlights: ["1:8 bipolar ratio (ΔVBE)", "PTAT resistor + CTAT VBE", "Error amplifier", "Temperature DC sweep"],
    analyses: ["Operating point", "DC sweep of temperature"],
  },
  {
    id: "rf_lna",
    name: "Common-source RF LNA",
    category: "RF",
    description: "Inductively degenerated cascode LNA between two 50 Ω RF ports: DC-blocked input, gate inductor, source degeneration, inductive load and output DC block. Set up for S-parameters with noise figure.",
    highlights: ["Inductive source degeneration + CEX", "Cascode for isolation", "LC output tank", "50 Ω ports 1 and 2", "S-parameters + noise figure"],
    analyses: ["Operating point", "S-parameters (S21, NF)"],
  },
];

// ---------- building ----------

type Proto = Omit<Part, "id" | "rot" | "flip" | "x" | "y"> & { name: string };

/** Net spec: "0" ground, "vdd" the default supply, "vdd:<key>" another supply, anything else a label. */
type NetSpec = string;

const STUB = 20;
const COL = 160;
const ROW = 140;

class Sheet {
  cell: Cell;
  env: Env;
  constructor(cell: Cell, pdk: Pdk) {
    this.cell = cell;
    const project: Project = { format: "latchworks.project/0", name: "templates", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    this.env = { pdk, project };
  }

  /** Places a part at grid position (col, row) and connects every pin to its net with a short stub. */
  add(col: number, row: number, proto: Proto, nets: Record<string, NetSpec>) {
    const x = 100 + col * COL;
    const y = 100 + row * ROW;
    const r = addPart(this.cell, { rot: 0, flip: false, x, y, ...proto });
    this.cell = r.cell;
    const local = localPins(r.part, this.env);
    const world = partPins(r.part, this.env);
    for (let i = 0; i < local.length; i++) {
      const net = nets[local[i].name];
      if (net === undefined) throw new Error(`Template part ${proto.name}: pin ${local[i].name} has no net`);
      const lx = local[i].x;
      const ly = local[i].y;
      const dx = Math.abs(lx) >= Math.abs(ly) ? Math.sign(lx) : 0;
      const dy = dx === 0 ? Math.sign(ly) : 0;
      const p = world[i];
      const end = { x: p.x + dx * STUB, y: p.y + dy * STUB };
      this.cell = addWires(this.cell, [{ x1: p.x, y1: p.y, x2: end.x, y2: end.y }]);
      this.terminal(end.x, end.y, net, dy);
    }
    return r.part;
  }

  private terminal(x: number, y: number, net: NetSpec, dy: number) {
    const rot = (dy < 0 ? 2 : 0) as Part["rot"];
    if (net === "0") this.cell = addPart(this.cell, { kind: "gnd", x, y, rot, flip: false, name: "" }).cell;
    else if (net === "vdd" || net.startsWith("vdd:")) {
      const supply = net === "vdd" ? this.env.pdk.defaultSupply : net.slice(4);
      this.cell = addPart(this.cell, { kind: "vdd", supply, x, y, rot: (dy > 0 ? 2 : 0) as Part["rot"], flip: false, name: "" }).cell;
    } else this.cell = addPart(this.cell, { kind: "label", name: net, x, y, rot: 0, flip: false }).cell;
  }
}

/** The device of a kind: the PDK's default for it, else the first of that kind (optionally in a given supply domain). */
function deviceOf(pdk: Pdk, kind: DeviceKind, supply?: string): PdkDevice | undefined {
  const all = pdk.devices.filter((d) => d.kind === kind && (!supply || d.supply === supply));
  const def = pdk.defaultDevices[kind];
  return all.find((d) => d.id === def) ?? all[0];
}

/** Parameters for a device: its defaults, with the sizes asked for clamped to what the PDK allows. */
function sized(dev: PdkDevice, want: { w?: number; l?: number | "min"; m?: number }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) out[k] = def.default;
  const lmin = dev.params.l ? (dev.params.l.choices?.length ? Math.min(...dev.params.l.choices) : dev.params.l.min ?? dev.params.l.default) : 0;
  if (dev.params.l && want.l !== undefined) out.l = clampParam(dev.params.l, want.l === "min" ? lmin : Math.max(lmin, want.l));
  if (dev.params.w && want.w !== undefined) out.w = clampParam(dev.params.w, want.w);
  if (dev.params.m && want.m !== undefined) out.m = clampParam(dev.params.m, want.m);
  return out;
}

/** Analog channel length: at least 0.5 µm and twice the minimum. */
function analogL(dev: PdkDevice): number {
  const l = dev.params.l;
  const lmin = l ? (l.choices?.length ? Math.min(...l.choices) : l.min ?? l.default) : 0.5;
  return Math.max(0.5, 2 * lmin);
}

const r3 = (v: number) => Number(v.toPrecision(3));

function mosParts(pdk: Pdk) {
  const n = deviceOf(pdk, "nmos");
  const p = deviceOf(pdk, "pmos");
  if (!n || !p) throw new Error(`${pdk.manifest.name} needs an NMOS and a PMOS for this template.`);
  return { n, p };
}

/** Connections of a MOS device by role, mapped to the device's own pin names. */
function mosNets(dev: PdkDevice, d: NetSpec, g: NetSpec, s: NetSpec, b: NetSpec): Record<string, NetSpec> {
  const by: Record<string, NetSpec> = { drain: d, gate: g, source: s, bulk: b };
  return Object.fromEntries(dev.pins.map((pin) => [pin.name, by[pin.role] ?? "0"]));
}

const dcV = (v: Volt) => ({ type: "dc" as const, v });

function base(name: string, sim: SimSettings): Cell {
  return { id: uid("c"), name, parts: [], wires: [], sim };
}

function withSpecs(cell: Cell, measurements: Omit<Measurement, "id">[], corners?: string[]): Cell {
  return { ...cell, specs: { measurements: measurements.map((m, i) => ({ id: `m${i + 1}`, ...m })), matrix: corners ? { corners } : {} } };
}

// ---------- the templates ----------

function millerOpamp(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const ln = analogL(n);
  const lp = analogL(p);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, stb: { on: true, probe: "IP1", scale: "dec", points: 20, start: 10, stop: 10e9 } }), pdk);
  s.add(0, 0, { kind: "isource", name: "I1", wave: dcV(20e-6) }, { p: "vdd", n: "nb" });
  s.add(0, 2, { kind: "device", name: "M5", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "nb", "nb", "0", "0"));
  s.add(2, 3, { kind: "device", name: "M6", device: n.id, params: sized(n, { w: 2, l: ln, m: 2 }) }, mosNets(n, "tail", "nb", "0", "0"));
  s.add(1, 2, { kind: "device", name: "M1", device: n.id, params: sized(n, { w: 4, l: ln }) }, mosNets(n, "x", "fb", "tail", "0"));
  s.add(3, 2, { kind: "device", name: "M2", device: n.id, params: sized(n, { w: 4, l: ln }) }, mosNets(n, "o1", "inp", "tail", "0"));
  s.add(1, 1, { kind: "device", name: "M3", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "x", "x", "vdd", "vdd"));
  s.add(3, 1, { kind: "device", name: "M4", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "o1", "x", "vdd", "vdd"));
  s.add(5, 1, { kind: "device", name: "M7", device: p.id, params: sized(p, { w: 8, l: lp, m: 4 }) }, mosNets(p, "out", "o1", "vdd", "vdd"));
  s.add(5, 3, { kind: "device", name: "M8", device: n.id, params: sized(n, { w: 2, l: ln, m: 8 }) }, mosNets(n, "out", "nb", "0", "0"));
  s.add(4, 0, { kind: "cap", name: "CC", value: 1e-12 }, { p: "o1", n: "cz" });
  s.add(6, 0, { kind: "res", name: "RZ", value: 2e3 }, { p: "cz", n: "out" });
  s.add(7, 2, { kind: "cap", name: "CL", value: 2e-12 }, { p: "out", n: "0" });
  s.add(6, 3, { kind: "iprobe", name: "IP1" }, { p: "out", n: "fb" });
  s.add(4, 4, { kind: "vsource", name: "V1", wave: dcV(r3(vdd / 2)), ac: { mag: 1, phase: 0 } }, { p: "inp", n: "0" });
  return withSpecs(s.cell, [
    { name: "Loop gain", analysis: "stb", kind: "gain", min: 40 },
    { name: "Unity-gain frequency", analysis: "stb", kind: "ugf", min: 1e6 },
    { name: "Phase margin", analysis: "stb", kind: "pm", min: 45 },
    { name: "Supply current", analysis: "op", kind: "current", signal: `supply_${pdk.defaultSupply}`, max: 1e-3 },
  ]);
}

function foldedCascode(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const ln = analogL(n);
  const lp = analogL(p);
  const vcm = r3(0.6 * vdd);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, ac: { on: true, input: "VP", scale: "dec", points: 20, start: 1, stop: 10e9 } }), pdk);
  // Reference current and bias branches.
  s.add(0, 0, { kind: "isource", name: "I1", wave: dcV(10e-6) }, { p: "vdd", n: "nb1" });
  s.add(0, 2, { kind: "device", name: "MB1", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "nb1", "nb1", "0", "0"));
  s.add(1, 1, { kind: "device", name: "MB3", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "pb1", "pb1", "vdd", "vdd"));
  s.add(1, 3, { kind: "device", name: "MB2", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "pb1", "nb1", "0", "0"));
  s.add(2, 1, { kind: "device", name: "MB5", device: p.id, params: sized(p, { w: 1, l: lp }) }, mosNets(p, "pb2", "pb2", "vdd", "vdd"));
  s.add(2, 3, { kind: "device", name: "MB4", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "pb2", "nb1", "0", "0"));
  s.add(3, 0, { kind: "device", name: "MB6", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "nb2", "pb1", "vdd", "vdd"));
  s.add(3, 2, { kind: "device", name: "MB7", device: n.id, params: sized(n, { w: 0.5, l: ln }) }, mosNets(n, "nb2", "nb2", "0", "0"));
  // Input pair and tail.
  s.add(4, 3, { kind: "device", name: "M1", device: n.id, params: sized(n, { w: 4, l: ln }) }, mosNets(n, "f1", "inp", "tail", "0"));
  s.add(6, 3, { kind: "device", name: "M2", device: n.id, params: sized(n, { w: 4, l: ln }) }, mosNets(n, "f2", "inn", "tail", "0"));
  s.add(5, 4, { kind: "device", name: "M0", device: n.id, params: sized(n, { w: 2, l: ln, m: 2 }) }, mosNets(n, "tail", "nb1", "0", "0"));
  // Folding current sources and PMOS cascodes.
  s.add(7, 0, { kind: "device", name: "M3", device: p.id, params: sized(p, { w: 4, l: lp, m: 2 }) }, mosNets(p, "f1", "pb1", "vdd", "vdd"));
  s.add(9, 0, { kind: "device", name: "M4", device: p.id, params: sized(p, { w: 4, l: lp, m: 2 }) }, mosNets(p, "f2", "pb1", "vdd", "vdd"));
  s.add(7, 1, { kind: "device", name: "M5", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "mirr", "pb2", "f1", "vdd"));
  s.add(9, 1, { kind: "device", name: "M6", device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, "out", "pb2", "f2", "vdd"));
  // Wide-swing NMOS cascode mirror.
  s.add(7, 2, { kind: "device", name: "M7", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "mirr", "nb2", "x9", "0"));
  s.add(9, 2, { kind: "device", name: "M8", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "out", "nb2", "x10", "0"));
  s.add(7, 3, { kind: "device", name: "M9", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "x9", "mirr", "0", "0"));
  s.add(9, 3, { kind: "device", name: "M10", device: n.id, params: sized(n, { w: 2, l: ln }) }, mosNets(n, "x10", "mirr", "0", "0"));
  s.add(10, 2, { kind: "cap", name: "CL", value: 1e-12 }, { p: "out", n: "0" });
  s.add(4, 5, { kind: "vsource", name: "VP", wave: dcV(vcm), ac: { mag: 1, phase: 0 } }, { p: "inp", n: "0" });
  s.add(6, 5, { kind: "vsource", name: "VN", wave: dcV(vcm) }, { p: "inn", n: "0" });
  return withSpecs(s.cell, [
    { name: "DC gain", analysis: "ac", kind: "gain", signal: "out" },
    { name: "Unity-gain frequency", analysis: "ac", kind: "ugf", signal: "out" },
    { name: "Phase margin", analysis: "ac", kind: "pm", signal: "out" },
  ]);
}

function ringVco(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const nodes = ["r1", "r2", "r3", "r4", "r5"];
  const ic = nodes.map((net, i) => ({ net, value: i % 2 === 0 ? 0 : vdd }));
  const s = new Sheet(base(name, { tran: true, stop: 10e-9, step: 2e-12, op: false, uic: true, ic }), pdk);
  nodes.forEach((inNet, i) => {
    const outNet = nodes[(i + 1) % nodes.length];
    s.add(i, 0, { kind: "device", name: `MP${i + 1}`, device: p.id, params: sized(p, { w: 2, l: "min" }) }, mosNets(p, outNet, inNet, "vdd", "vdd"));
    s.add(i, 1, { kind: "device", name: `MN${i + 1}`, device: n.id, params: sized(n, { w: 1, l: "min" }) }, mosNets(n, outNet, inNet, "0", "0"));
    s.add(i, 2, { kind: "cap", name: `C${i + 1}`, value: 5e-15 }, { p: outNet, n: "0" });
  });
  return withSpecs(s.cell, [
    { name: "Oscillation frequency", analysis: "tran", kind: "freq", signal: "r1", from: 2e-9, min: 1e6 },
    { name: "Swing", analysis: "tran", kind: "pkpk", signal: "r1", from: 2e-9, min: 0.5 * vdd },
  ]);
}

function strongArm(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vcm = r3(0.7 * vdd);
  const period = 4e-9;
  const s = new Sheet(base(name, { tran: true, stop: 4 * period, step: 2e-12, op: false }), pdk);
  const wn = 2;
  const wp = 2;
  s.add(0, 0, { kind: "device", name: "M7", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "outn", "clk", "vdd", "vdd"));
  s.add(1, 0, { kind: "device", name: "M5", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "outn", "outp", "vdd", "vdd"));
  s.add(2, 0, { kind: "device", name: "M6", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "outp", "outn", "vdd", "vdd"));
  s.add(3, 0, { kind: "device", name: "M8", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "outp", "clk", "vdd", "vdd"));
  s.add(0, 1, { kind: "device", name: "M9", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "di1", "clk", "vdd", "vdd"));
  s.add(1, 1, { kind: "device", name: "M3", device: n.id, params: sized(n, { w: wn, l: "min" }) }, mosNets(n, "outn", "outp", "di1", "0"));
  s.add(2, 1, { kind: "device", name: "M4", device: n.id, params: sized(n, { w: wn, l: "min" }) }, mosNets(n, "outp", "outn", "di2", "0"));
  s.add(3, 1, { kind: "device", name: "M10", device: p.id, params: sized(p, { w: wp, l: "min" }) }, mosNets(p, "di2", "clk", "vdd", "vdd"));
  s.add(1, 2, { kind: "device", name: "M1", device: n.id, params: sized(n, { w: 2 * wn, l: "min" }) }, mosNets(n, "di1", "inp", "tail", "0"));
  s.add(2, 2, { kind: "device", name: "M2", device: n.id, params: sized(n, { w: 2 * wn, l: "min" }) }, mosNets(n, "di2", "inn", "tail", "0"));
  s.add(1, 3, { kind: "device", name: "M0", device: n.id, params: sized(n, { w: 2 * wn, l: "min" }) }, mosNets(n, "tail", "clk", "0", "0"));
  s.add(4, 0, { kind: "cap", name: "CN", value: 5e-15 }, { p: "outn", n: "0" });
  s.add(5, 0, { kind: "cap", name: "CP", value: 5e-15 }, { p: "outp", n: "0" });
  s.add(3, 3, { kind: "vsource", name: "VCLK", wave: { type: "pulse", v1: 0, v2: { supply: "default" }, delay: period / 2, rise: 50e-12, fall: 50e-12, width: period / 2, period } }, { p: "clk", n: "0" });
  s.add(4, 2, { kind: "vsource", name: "VINP", wave: dcV(r3(vcm + 0.01)) }, { p: "inp", n: "0" });
  s.add(5, 2, { kind: "vsource", name: "VINN", wave: dcV(vcm) }, { p: "inn", n: "0" });
  return withSpecs(s.cell, [
    { name: "OUTP high", analysis: "tran", kind: "max", signal: "outp" },
    { name: "OUTN low", analysis: "tran", kind: "min", signal: "outn", from: period },
  ]);
}

function ldo(pdk: Pdk, name: string): Cell {
  const { p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vout = r3(0.75 * vdd);
  const s = new Sheet(
    base(name, {
      tran: false,
      stop: 1e-6,
      step: 1e-9,
      op: true,
      stb: { on: true, probe: "IP1", scale: "dec", points: 20, start: 1, stop: 1e9 },
      dc: { on: true, source: "ILOAD", start: 0, stop: 2e-3, step: 1e-4 },
    }),
    pdk,
  );
  // Error amplifier as the dominant pole; the small output capacitor keeps the output pole above crossover.
  s.add(1, 1, { kind: "opamp", name: "U1", gain: 1e3, gbw: 50e3, vhigh: { supply: "default" }, vlow: 0 }, { inp: "fb", inn: "vref", out: "gate" });
  s.add(3, 1, { kind: "device", name: "MP", device: p.id, params: sized(p, { w: 10, l: "min", m: 40 }) }, mosNets(p, "vout", "gate", "vdd", "vdd"));
  s.add(4, 2, { kind: "iprobe", name: "IP1" }, { p: "vout", n: "vs" });
  s.add(5, 1, { kind: "res", name: "R1", value: 100e3 }, { p: "vs", n: "fb" });
  s.add(5, 3, { kind: "res", name: "R2", value: 100e3 }, { p: "fb", n: "0" });
  s.add(6, 1, { kind: "cap", name: "CL", value: 100e-12 }, { p: "vout", n: "esr" });
  s.add(6, 3, { kind: "res", name: "RESR", value: 0.1 }, { p: "esr", n: "0" });
  s.add(7, 1, { kind: "isource", name: "ILOAD", wave: dcV(0.5e-3) }, { p: "vout", n: "0" });
  s.add(8, 1, { kind: "res", name: "RL", value: r3(vout / 0.5e-3) }, { p: "vout", n: "0" });
  s.add(0, 3, { kind: "vsource", name: "VREF", wave: dcV(r3(vout / 2)) }, { p: "vref", n: "0" });
  return withSpecs(s.cell, [
    { name: "Output voltage", analysis: "op", kind: "op", signal: "vout", min: vout * 0.95, max: vout * 1.05 },
    { name: "Loop gain", analysis: "stb", kind: "gain", min: 40 },
    { name: "Phase margin", analysis: "stb", kind: "pm", min: 45 },
  ]);
}

function bandgap(pdk: Pdk, name: string): Cell {
  // A bandgap needs about 1.6 V of headroom: use a higher-voltage domain when the core supply is lower.
  const coreV = pdk.supplies[pdk.defaultSupply].nominal;
  let supply = pdk.defaultSupply;
  if (coreV < 1.6) {
    const higher = Object.entries(pdk.supplies)
      .filter(([k, v]) => v.nominal >= 1.6 && deviceOf(pdk, "pmos", k))
      .sort((a, b) => a[1].nominal - b[1].nominal)[0];
    if (higher) supply = higher[0];
  }
  const p = deviceOf(pdk, "pmos", supply) ?? mosParts(pdk).p;
  const vdd = pdk.supplies[supply].nominal;
  const rail: NetSpec = supply === pdk.defaultSupply ? "vdd" : `vdd:${supply}`;
  const s = new Sheet(
    base(name, {
      tran: false,
      stop: 1e-6,
      step: 1e-9,
      op: true,
      dc: { on: true, source: "temp", start: -40, stop: 125, step: 5 },
      nodeset: [
        { net: "va", value: 0.65 },
        { net: "vb", value: 0.65 },
        { net: "gp", value: r3(vdd - 0.9) },
      ],
    }),
    pdk,
  );
  const lp = Math.max(1, analogL(p));
  for (const [i, d] of [["M1", "va"], ["M2", "vb"], ["M3", "vref"]].entries()) {
    s.add(1 + i * 2, 0, { kind: "device", name: d[0], device: p.id, params: sized(p, { w: 4, l: lp }) }, mosNets(p, d[1], "gp", rail, rail));
  }
  // The "diodes": the PDK's PNP, else an NPN or a diode, else an ideal exponential.
  const pnp = deviceOf(pdk, "pnp");
  const npn = deviceOf(pdk, "npn");
  const diode = deviceOf(pdk, "diode");
  const junction = (col: number, row: number, ref: string, node: string, m: number) => {
    const bjt = pnp ?? npn;
    if (bjt) {
      const by: Record<string, NetSpec> = pnp ? { emitter: node, base: "0", collector: "0", substrate: "0" } : { collector: node, base: node, emitter: "0", substrate: "0" };
      s.add(col, row, { kind: "device", name: ref, device: bjt.id, params: sized(bjt, { m }) }, Object.fromEntries(bjt.pins.map((pin) => [pin.name, by[pin.role] ?? "0"])));
    } else if (diode) {
      const by: Record<string, NetSpec> = { anode: node, cathode: "0" };
      s.add(col, row, { kind: "device", name: ref.replace(/^Q/, "D"), device: diode.id, params: sized(diode, { m }) }, Object.fromEntries(diode.pins.map((pin) => [pin.name, by[pin.role] ?? "0"])));
    } else {
      s.add(col, row, { kind: "bsource", name: ref.replace(/^Q/, "B"), behavKind: "current", expr: `${m}e-16*(exp(V(${node})/0.02585)-1)` }, { p: node, n: "0" });
    }
  };
  junction(1, 2, "Q1", "va", 1);
  s.add(3, 1, { kind: "res", name: "R1", value: 10e3 }, { p: "vb", n: "vq2" });
  junction(3, 3, "Q2", "vq2", 8);
  s.add(5, 1, { kind: "res", name: "R2", value: 90e3 }, { p: "vref", n: "vq3" });
  junction(5, 3, "Q3", "vq3", 1);
  s.add(2, 4, { kind: "opamp", name: "U1", gain: 1e4, gbw: 10e6, vhigh: { supply }, vlow: 0 }, { inp: "vb", inn: "va", out: "gp" });
  return withSpecs(s.cell, [
    { name: "Reference voltage", analysis: "op", kind: "op", signal: "vref", min: 0.9, max: 1.5 },
    { name: "Reference drift", analysis: "dc", kind: "pkpk", signal: "vref", max: 0.15 },
  ]);
}

function rfLna(pdk: Pdk, name: string): Cell {
  const { n } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vbias = r3(0.5 * vdd);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, sp: { on: true, doNoise: true, scale: "dec", points: 20, start: 100e6, stop: 20e9 } }), pdk);
  // Input match near 2.4 GHz: LG resonates with Cgs + CEX; LS sets the real part (gm·LS/Cgs ≈ 50 Ω).
  s.add(0, 1, { kind: "port", name: "P1", portNum: 1, z0: 50, wave: dcV(0) }, { p: "rfin", n: "0" });
  s.add(1, 0, { kind: "cap", name: "CIN", value: 10e-12 }, { p: "rfin", n: "gi" });
  s.add(1, 2, { kind: "ind", name: "LG", value: 12e-9 }, { p: "gi", n: "g" });
  s.add(2, 0, { kind: "vsource", name: "VB", wave: dcV(vbias) }, { p: "vb", n: "0" });
  s.add(2, 2, { kind: "res", name: "RB", value: 10e3 }, { p: "vb", n: "g" });
  s.add(2, 4, { kind: "cap", name: "CEX", value: 0.3e-12 }, { p: "g", n: "src" });
  s.add(3, 3, { kind: "device", name: "M1", device: n.id, params: sized(n, { w: 4, l: "min", m: 10 }) }, mosNets(n, "dm", "g", "src", "0"));
  s.add(3, 4, { kind: "ind", name: "LS", value: 1e-9 }, { p: "src", n: "0" });
  s.add(3, 2, { kind: "device", name: "M2", device: n.id, params: sized(n, { w: 4, l: "min", m: 10 }) }, mosNets(n, "out", "vdd", "dm", "0"));
  // Output tank: LD resonates with CD; RD sets the gain and keeps the stage unconditionally stable.
  s.add(4, 0, { kind: "ind", name: "LD", value: 4e-9 }, { p: "vdd", n: "out" });
  s.add(5, 0, { kind: "res", name: "RD", value: 500 }, { p: "vdd", n: "out" });
  s.add(4, 2, { kind: "cap", name: "CD", value: 1e-12 }, { p: "out", n: "0" });
  s.add(5, 2, { kind: "cap", name: "COUT", value: 10e-12 }, { p: "out", n: "rfout" });
  s.add(6, 3, { kind: "port", name: "P2", portNum: 2, z0: 50, wave: dcV(0) }, { p: "rfout", n: "0" });
  return withSpecs(s.cell, [
    { name: "S21 at 2.4 GHz", analysis: "sp", kind: "gain_at", signal: "s_2_1", at: 2.4e9, min: 0 },
    { name: "NF at 2.4 GHz", analysis: "sp", kind: "sp_nf", at: 2.4e9, max: 5 },
    { name: "Min stability K", analysis: "sp", kind: "sp_k", min: 1 },
  ]);
}

const BUILDERS: Record<string, (pdk: Pdk, name: string) => Cell> = {
  miller_opamp: millerOpamp,
  folded_cascode: foldedCascode,
  ring_vco: ringVco,
  strongarm: strongArm,
  ldo,
  bandgap,
  rf_lna: rfLna,
};

/** A new cell holding the template, built for `pdk`. `name` defaults to the template id. */
export function createTemplateCell(templateId: string, pdk: Pdk, name?: string): Cell {
  const build = BUILDERS[templateId];
  if (!build) throw new Error(`No starter circuit called "${templateId}".`);
  return build(pdk, name ?? templateId);
}

/** A cell name not yet used in the project: "ldo", "ldo_2", ... */
export function freeCellName(project: Project, wanted: string): string {
  const taken = new Set(project.cells.map((c) => c.name.toLowerCase()));
  if (!taken.has(wanted.toLowerCase())) return wanted;
  for (let i = 2; ; i++) if (!taken.has(`${wanted}_${i}`.toLowerCase())) return `${wanted}_${i}`;
}

/** A one-cell project holding a template, for tests, the CLI and quick starts. */
export function templateProject(templateId: string, pdk: Pdk): Project {
  const cell = createTemplateCell(templateId, pdk);
  return { format: "latchworks.project/0", name: templateId, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
}

