// Starter circuit library: classic analog, mixed-signal, RF and oscillator topologies,
// built for whichever PDK the project uses. Devices come from the package (its default
// transistors, or the closest device of the needed kind), sizes are clamped to its limits
// and bias levels follow its supply, so every template passes the design checks and is
// ready to simulate on any PDK.

import { clampParam } from "../gmid.ts";
import type { DeviceKind, Pdk, PdkDevice, PinRole } from "../pdk.ts";
import { addPart, addWires } from "./edit.ts";
import { connectivity, type Net } from "./connectivity.ts";
import { partPins, supplyNetName, type Env } from "./symbols.ts";
import { uid, type Cell, type Measurement, type Part, type Project, type SimSettings, type Volt, type Wave } from "./types.ts";

export type TemplateCategory = "Analog" | "Mixed-Signal" | "RF" | "Oscillators";

export interface StarterTemplate {
  id: string;
  name: string;
  category: TemplateCategory;
  description: string;
  /** One short sentence for the start page's card. */
  summary: string;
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
    summary: "Two gain stages with Miller compensation.",
    highlights: ["Diff pair + active mirror load", "CS second stage", "Miller Cc + nulling Rz", "Tail current from a reference mirror", "iprobe for loop gain and phase margin"],
    analyses: ["Operating point", "Stability (loop gain, phase margin)"],
  },
  {
    id: "folded_cascode",
    name: "Folded-cascode OTA",
    category: "Analog",
    description: "NMOS input pair folded into PMOS cascodes, with a self-biased NMOS cascode mirror at the bottom. Cascode gate voltages come from wide-swing diode bias branches fed by one reference current.",
    summary: "High-gain single stage with a wide output swing.",
    highlights: ["NMOS input pair", "PMOS folding current sources + cascodes", "Wide-swing NMOS cascode mirror", "Single reference current", "iprobe for loop gain and phase margin"],
    analyses: ["Operating point", "Stability (loop gain, phase margin)"],
  },
  {
    id: "ring_vco",
    name: "Five-stage ring oscillator",
    category: "Oscillators",
    description: "Five minimum-size CMOS inverters in a ring. Initial conditions break the symmetry so the transient starts oscillating at once.",
    summary: "Five inverters in a loop.",
    highlights: ["5 inverters in a loop", "Initial-condition start-up kick", "Frequency measurement included"],
    analyses: ["Transient (frequency)"],
  },
  {
    id: "strongarm",
    name: "StrongARM dynamic comparator",
    category: "Mixed-Signal",
    description: "Clocked tail, NMOS input pair, cross-coupled NMOS/PMOS latch and four PMOS precharge switches. A 10 mV input difference is resolved on every clock edge.",
    summary: "Clocked latch comparator for ADCs.",
    highlights: ["Clocked tail switch", "Cross-coupled latch", "Precharge of outputs and internal nodes", "Pulse clock and DC inputs"],
    analyses: ["Transient (decision and reset)"],
  },
  {
    id: "ldo",
    name: "Low-dropout regulator",
    category: "Analog",
    description: "Error amplifier driving a large PMOS pass device, resistive feedback divider, load current and output capacitor with ESR. A stability probe sits in the feedback path; a DC sweep of the load gives the load regulation.",
    summary: "PMOS pass device with resistive feedback.",
    highlights: ["PMOS pass device", "Feedback divider", "Load capacitor with ESR zero", "iprobe for loop stability", "Load-regulation DC sweep"],
    analyses: ["Operating point", "Stability", "DC sweep of load current"],
  },
  {
    id: "bandgap",
    name: "Bandgap reference core",
    category: "Analog",
    description: "Two-branch PTAT/CTAT core: bipolars at a 1:8 ratio with an error amplifier forcing equal branch voltages, and a third mirrored branch producing the reference. Uses the PDK's bipolars (or diodes) and its higher-voltage domain when the core supply is too low.",
    summary: "Temperature-stable voltage from bipolars.",
    highlights: ["1:8 bipolar ratio (ΔVBE)", "PTAT resistor + CTAT VBE", "Error amplifier", "Temperature DC sweep"],
    analyses: ["Operating point", "DC sweep of temperature"],
  },
  {
    id: "rf_lna",
    name: "Common-source RF LNA",
    category: "RF",
    description: "Inductively degenerated cascode LNA between two 50 Ω RF ports: DC-blocked input, gate inductor, source degeneration, inductive load and output DC block. Set up for S-parameters with noise figure.",
    summary: "Cascode low-noise amplifier for 50 Ω ports.",
    highlights: ["Inductive source degeneration + CEX", "Cascode for isolation", "LC output tank", "50 Ω ports 1 and 2", "S-parameters + noise figure"],
    analyses: ["Operating point", "S-parameters (S21, NF)"],
  },
  {
    id: "rf_lc_vco",
    name: "Cross-coupled LC VCO",
    category: "Oscillators",
    description: "Complementary cross-coupled pairs (NMOS and PMOS) across a differential LC tank (two inductors in series, a tank capacitor and loss resistors), fed by a tail current source, so each output swings between the rails. When the PDK names a differential varactor (`defaultDevices.varactor`), it sits across the tank beside CT with its well on a tuning source VTUNE; otherwise CT alone sets the frequency. Initial conditions kick the tank so the transient starts oscillating at once.",
    summary: "Differential LC oscillator around 2.5 GHz.",
    highlights: ["Complementary cross-coupled negative resistance", "Differential LC tank with loss resistors", "The PDK's MOS varactor on a tuning voltage", "Tail current source", "Initial-condition start-up kick", "Frequency and swing measurements"],
    analyses: ["Transient (frequency, swing)", "Phase noise (transient noise on ngspice)"],
  },
  {
    id: "rf_mixer",
    name: "Single-balanced active mixer",
    category: "RF",
    description: "NMOS RF transconductor under an LO-switched differential pair with a resistive IF load and an IF capacitor. A 50 Ω RF port (−30 dBm at 2.4 GHz) and a 50 Ω LO port (0 dBm at 2.3 GHz, −3 dBm on a 1.2 V process, so bias and LO stay under the gate rating) drive it through DC blocks, so the IF comes out at 100 MHz.",
    summary: "Gilbert-style down-converter with 50 Ω RF and LO ports.",
    highlights: ["RF transconductor + LO switching pair", "RF and LO ports in dBm", "Resistive IF load with an IF capacitor", "Gate bias through resistors", "Transient now, harmonic balance with Xyce"],
    analyses: ["Transient (IF swing)", "Harmonic balance (conversion gain) with Xyce"],
  },
  {
    id: "rf_pa",
    name: "Cascode class-AB power amplifier",
    category: "RF",
    description: "Cascode NMOS power stage biased near threshold (class AB) with a loaded drain tank, a capacitive output match to a 50 Ω port and a gate-inductor input match; about 12–16 dB of gain at 2.4 GHz, unconditionally stable. Set up for S-parameters, with the input port's power ready to sweep for P1dB, AM-AM / AM-PM and PAE.",
    summary: "Tuned cascode PA between 50 Ω ports.",
    highlights: ["Class-AB bias near threshold", "Cascode for breakdown and isolation", "Drain tank loaded for stability", "Output and input matching to 50 Ω", "Power sweep for P1dB / PAE ready"],
    analyses: ["Operating point", "S-parameters (S21, S11, K)", "Power sweep (P1dB, PAE)"],
  },
];

// ---------- building ----------

type Proto = Omit<Part, "id" | "rot" | "flip" | "x" | "y"> & { name: string };

/** Net spec: "0" ground, "vdd" the default supply, "vdd:<key>" another supply, anything else a net name. */
type NetSpec = string;

interface Pt {
  x: number;
  y: number;
}

/** A placed part: where each of its pins is, by device pin role (drain, gate…) or pin name (p, n, out…). */
interface Placed {
  part: Part;
  at: (pin: string) => Pt;
  has: (pin: string) => boolean;
}

const pt = (x: number, y: number): Pt => ({ x, y });
const isRail = (net: NetSpec) => net === "0" || net === "vdd" || net.startsWith("vdd:");

/**
 * Draws a starter circuit the way a textbook would: parts placed by hand, real wires between
 * them, ground and supply symbols at the rails and net labels only where a name is needed.
 * Every pin also says which net it belongs on, and `done()` checks the drawing against that,
 * so a misplaced wire fails loudly instead of quietly changing the circuit.
 */
class Sheet {
  cell: Cell;
  env: Env;
  private want = new Map<string, NetSpec>();
  constructor(cell: Cell, pdk: Pdk) {
    this.cell = cell;
    const project: Project = { format: "latchworks.project/0", name: "templates", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [cell] };
    this.env = { pdk, project };
  }

  /**
   * Places a part centred on (x, y). `nets` maps each pin (by device role, or by name for
   * other parts) to its net. A transistor's body is tied to its source when they share a net,
   * and otherwise gets its own rail symbol.
   */
  put(x: number, y: number, proto: Proto, nets: Record<string, NetSpec>, o: { rot?: Part["rot"]; flip?: boolean; bodyByHand?: boolean } = {}): Placed {
    const r = addPart(this.cell, { ...proto, rot: o.rot ?? 0, flip: !!o.flip, x, y });
    this.cell = r.cell;
    const dev = proto.kind === "device" ? this.env.pdk.devices.find((d) => d.id === proto.device) : undefined;
    const keyOf = (name: string) => dev?.pins.find((p) => p.name === name)?.role ?? name;
    const pins = partPins(r.part, this.env).map((p) => ({ ...p, key: keyOf(p.name) }));
    for (const p of pins) {
      const net = nets[p.key] ?? (p.key === "substrate" ? "0" : undefined);
      if (net === undefined) throw new Error(`Template part ${proto.name}: pin ${p.name} has no net`);
      this.want.set(`${r.part.id}.${p.name}`, net);
    }
    const find = (pin: string) => pins.find((p) => p.key === pin || p.name === pin);
    const placed: Placed = {
      part: r.part,
      at: (pin) => {
        const p = find(pin);
        if (!p) throw new Error(`Template part ${proto.name} has no ${pin} pin`);
        return pt(p.x, p.y);
      },
      has: (pin) => !!find(pin),
    };
    // The body: tied to the source (or emitter) when they share a net, else its own rail symbol.
    for (const body of ["bulk", "substrate"]) {
      if (!placed.has(body)) continue;
      const b = placed.at(body);
      const net = nets[body] ?? "0";
      const mate = ["source", "emitter"].find((k) => placed.has(k) && nets[k] === net);
      // A body on a signal (a varactor's tuning well) is wired by the caller.
      if (o.bodyByHand && !mate && !isRail(net)) continue;
      if (mate) {
        const s = placed.at(mate);
        const corner = b.x === x && s.y !== y ? pt(s.x, b.y) : pt(b.x, s.y);
        this.wire(b, corner, s);
      } else {
        if (!isRail(net)) throw new Error(`Template part ${proto.name}: its body must sit on a rail`);
        const out = pt(b.x + Math.sign(b.x - x) * 10, b.y + Math.sign(b.y - y) * 10);
        this.wire(b, out);
        this.rail(out, net);
      }
    }
    return placed;
  }

  /** A wire through the points, in order (keep each step horizontal or vertical). */
  wire(...pts: Pt[]) {
    const segs = pts.slice(1).map((b, i) => ({ x1: pts[i].x, y1: pts[i].y, x2: b.x, y2: b.y }));
    for (const s of segs) if (s.x1 !== s.x2 && s.y1 !== s.y2) throw new Error("Template wires must be horizontal or vertical");
    this.cell = addWires(this.cell, segs);
  }

  /** A ground or supply symbol whose connection point is `at`. */
  rail(at: Pt, net: NetSpec) {
    if (net === "0") return this.symbol(addPart(this.cell, { kind: "gnd", name: "", x: at.x, y: at.y, rot: 0, flip: false }), "0");
    const supply = net === "vdd" ? this.env.pdk.defaultSupply : net.slice(4);
    return this.symbol(addPart(this.cell, { kind: "vdd", supply, name: "", x: at.x, y: at.y, rot: 0, flip: false }), net);
  }

  gnd(at: Pt) {
    this.rail(at, "0");
  }

  vdd(at: Pt, net: NetSpec = "vdd") {
    this.rail(at, net);
  }

  /** A net label whose text sits just above `at`, which must be on a wire or a pin. */
  label(at: Pt, name: string) {
    this.symbol(addPart(this.cell, { kind: "label", name, x: at.x, y: at.y, rot: 0, flip: false }), name);
  }

  private symbol(r: { cell: Cell; part: Part }, net: NetSpec) {
    this.cell = r.cell;
    this.want.set(`${r.part.id}.p`, net);
  }

  /** Checks the drawing makes exactly the intended nets, and returns the cell. */
  done(): Cell {
    const con = connectivity(this.cell, this.env);
    const problems: string[] = [];
    const netOf = new Map<NetSpec, Net>();
    const specOf = new Map<Net, NetSpec>();
    const who = (key: string) => {
      const [id, pin] = key.split(".");
      const part = this.cell.parts.find((p) => p.id === id)!;
      return `${part.name || part.kind}.${pin}`;
    };
    for (const [key, spec] of this.want) {
      const net = con.byPin.get(key);
      if (!net) {
        problems.push(`${who(key)} is missing`);
        continue;
      }
      const seen = netOf.get(spec);
      if (seen && seen !== net) problems.push(`${spec} is split (${who(key)} is apart from the rest)`);
      if (!seen) netOf.set(spec, net);
      const other = specOf.get(net);
      if (other && other !== spec) problems.push(`${spec} and ${other} are shorted at ${who(key)}`);
      if (!other) specOf.set(net, spec);
      if (spec === "0" && !net.isGround) problems.push(`${who(key)} should be on ground`);
      if (spec !== "0" && isRail(spec) && net.supply !== (spec === "vdd" ? this.env.pdk.defaultSupply : spec.slice(4))) problems.push(`${who(key)} should be on ${spec}`);
    }
    for (const d of con.dangling) problems.push(`a wire end at (${d.x}, ${d.y}) touches nothing`);
    if (problems.length) throw new Error(`Starter circuit ${this.cell.name} is drawn wrong on ${this.env.pdk.manifest.name}: ${problems.slice(0, 6).join("; ")}`);
    return this.cell;
  }
}

/** The device of a kind: the PDK's default for it, else the first of that kind (optionally in a given supply domain). */
function deviceOf(pdk: Pdk, kind: DeviceKind, supply?: string): PdkDevice | undefined {
  const all = pdk.devices.filter((d) => d.kind === kind && (!supply || d.supply === supply));
  const def = pdk.defaultDevices[kind];
  return all.find((d) => d.id === def) ?? all[0];
}

/** Parameters for a device: its defaults, with the sizes asked for clamped to what the PDK allows. */
function sized(dev: PdkDevice, want: { w?: number; l?: number | "min"; m?: number; nx?: number }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, def] of Object.entries(dev.params)) out[k] = def.default;
  const lmin = dev.params.l ? (dev.params.l.choices?.length ? Math.min(...dev.params.l.choices) : dev.params.l.min ?? dev.params.l.default) : 0;
  if (dev.params.l && want.l !== undefined) out.l = clampParam(dev.params.l, want.l === "min" ? lmin : Math.max(lmin, want.l));
  if (dev.params.w && want.w !== undefined) out.w = clampParam(dev.params.w, want.w);
  if (dev.params.m && want.m !== undefined) out.m = clampParam(dev.params.m, want.m);
  if (dev.params.nx && want.nx !== undefined) out.nx = clampParam(dev.params.nx, want.nx);
  return out;
}

/** The package's differential varactor: `defaultDevices.varactor`, a capacitor with plus, minus and a bulk (tuning) pin. */
function varactorOf(pdk: Pdk): PdkDevice | undefined {
  const id = pdk.defaultDevices.varactor;
  const dev = id ? pdk.devices.find((d) => d.id === id && d.kind === "capacitor") : undefined;
  const roles = new Set(dev?.pins.map((p) => p.role));
  return dev && !dev.simNote && ["plus", "minus", "bulk"].every((r) => roles.has(r as PinRole)) ? dev : undefined;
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

const dcV = (v: Volt) => ({ type: "dc" as const, v });

function base(name: string, sim: SimSettings): Cell {
  return { id: uid("c"), name, parts: [], wires: [], sim };
}

function withSpecs(cell: Cell, measurements: Omit<Measurement, "id">[], corners?: string[]): Cell {
  return { ...cell, specs: { measurements: measurements.map((m, i) => ({ id: `m${i + 1}`, ...m })), matrix: corners ? { corners } : {} } };
}

// ---------- the templates ----------
// Coordinates are sheet units (the grid is 10). A transistor centred on (x, y) has its gate at
// x − 30 (x + 30 when flipped), drain and source at y ∓ 30 and its body at x + 20 (x − 20).

type Mos = { d: NetSpec; g: NetSpec; s: NetSpec; b: NetSpec };
const mosNets = (m: Mos) => ({ drain: m.d, gate: m.g, source: m.s, bulk: m.b });

function mos(s: Sheet, x: number, y: number, name: string, dev: PdkDevice, params: Record<string, number>, m: Mos, flip = false): Placed {
  return s.put(x, y, { kind: "device", name, device: dev.id, params }, mosNets(m), { flip });
}

function millerOpamp(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const ln = analogL(n);
  const lp = analogL(p);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, stb: { on: true, probe: "IP1", scale: "dec", points: 20, start: 10, stop: 10e9 } }), pdk);
  // Bias: reference current into the diode M5.
  const i1 = s.put(120, 240, { kind: "isource", name: "I1", wave: dcV(20e-6) }, { p: "vdd", n: "ib" });
  const m5 = mos(s, 120, 350, "M5", n, sized(n, { w: 2, l: ln }), { d: "ib", g: "ib", s: "0", b: "0" }, true);
  s.vdd(i1.at("p"));
  s.wire(i1.at("n"), m5.at("drain"));
  s.wire(pt(170, 350), pt(170, 300), pt(120, 300));
  s.gnd(m5.at("source"));
  // First stage: NMOS pair with a PMOS mirror load and the tail source M6.
  const m6 = mos(s, 360, 350, "M6", n, sized(n, { w: 2, l: ln, m: 2 }), { d: "tail", g: "ib", s: "0", b: "0" });
  s.wire(m5.at("gate"), m6.at("gate"));
  s.gnd(m6.at("source"));
  const m1 = mos(s, 300, 240, "M1", n, sized(n, { w: 4, l: ln }), { d: "x", g: "fb", s: "tail", b: "0" });
  const m2 = mos(s, 420, 240, "M2", n, sized(n, { w: 4, l: ln }), { d: "o1", g: "inp", s: "tail", b: "0" }, true);
  s.wire(m1.at("source"), pt(300, 290), pt(420, 290), m2.at("source"));
  s.wire(m6.at("drain"), pt(360, 290));
  const m3 = mos(s, 300, 100, "M3", p, sized(p, { w: 4, l: lp }), { d: "x", g: "x", s: "vdd", b: "vdd" }, true);
  const m4 = mos(s, 420, 100, "M4", p, sized(p, { w: 4, l: lp }), { d: "o1", g: "x", s: "vdd", b: "vdd" });
  s.vdd(m3.at("source"));
  s.vdd(m4.at("source"));
  s.wire(m3.at("gate"), m4.at("gate"));
  s.wire(pt(360, 100), pt(360, 150), pt(300, 150));
  s.wire(m3.at("drain"), m1.at("drain"));
  s.wire(m4.at("drain"), m2.at("drain"));
  // Second stage, Miller compensation with its nulling resistor, and the load.
  const m7 = mos(s, 640, 100, "M7", p, sized(p, { w: 8, l: lp, m: 4 }), { d: "out", g: "o1", s: "vdd", b: "vdd" });
  const m8 = mos(s, 640, 350, "M8", n, sized(n, { w: 2, l: ln, m: 8 }), { d: "out", g: "ib", s: "0", b: "0" });
  s.vdd(m7.at("source"));
  s.gnd(m8.at("source"));
  s.wire(pt(420, 170), pt(590, 170), pt(590, 100), m7.at("gate"));
  s.wire(m7.at("drain"), m8.at("drain"));
  s.wire(pt(310, 350), pt(310, 430), pt(590, 430), pt(590, 350), m8.at("gate"));
  const cc = s.put(470, 190, { kind: "cap", name: "CC", value: 1e-12 }, { p: "o1", n: "cz" }, { rot: 3 });
  const rz = s.put(530, 190, { kind: "res", name: "RZ", value: 2e3 }, { p: "cz", n: "out" }, { rot: 3 });
  s.wire(pt(420, 190), cc.at("p"));
  s.wire(rz.at("n"), pt(640, 190));
  const cl = s.put(720, 260, { kind: "cap", name: "CL", value: 2e-12, offChip: true }, { p: "out", n: "0" });
  s.wire(pt(640, 230), cl.at("p"), pt(800, 230));
  s.gnd(cl.at("n"));
  s.label(pt(800, 230), "out");
  // Readable names for the inner nets (an agent or a script can connect to them by name).
  s.label(pt(170, 320), "ib");
  s.label(pt(390, 290), "tail");
  s.label(pt(330, 150), "x");
  s.label(pt(500, 170), "o1");
  s.label(pt(500, 190), "cz");
  // Unity-gain feedback through the loop-gain probe; the input source drives M2.
  const ip = s.put(780, 290, { kind: "iprobe", name: "IP1" }, { p: "out", n: "fb" }, { rot: 1 });
  s.wire(pt(780, 230), ip.at("p"));
  s.wire(ip.at("n"), pt(780, 470), pt(250, 470), pt(250, 240), m1.at("gate"));
  s.label(pt(500, 470), "fb");
  // The input a little over half the supply leaves the tail source M6 its VDSAT under the pair.
  const v1 = s.put(490, 320, { kind: "vsource", name: "V1", wave: dcV(r3(0.55 * vdd)), ac: { mag: 1, phase: 0 } }, { p: "inp", n: "0" });
  s.wire(m2.at("gate"), pt(490, 240), v1.at("p"));
  s.label(pt(470, 240), "inp");
  s.gnd(v1.at("n"));
  return withSpecs(s.done(), [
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
  // Half the supply: the input pair (its Vgs over the tail's) and the output, which the unity-gain
  // loop holds there (under the folding sources and their cascodes), both keep every device in
  // saturation, also on a 1.2 V package.
  const vcm = r3(0.5 * vdd);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, stb: { on: true, probe: "IP1", scale: "dec", points: 20, start: 1, stop: 10e9 } }), pdk);
  // Bias generator: one reference current, mirrored into diode branches that set the four
  // bias voltages, which reach the core by name.
  const i1 = s.put(100, 140, { kind: "isource", name: "I1", wave: dcV(10e-6) }, { p: "vdd", n: "nb1" });
  const mb1 = mos(s, 100, 260, "MB1", n, sized(n, { w: 2, l: ln }), { d: "nb1", g: "nb1", s: "0", b: "0" }, true);
  s.vdd(i1.at("p"));
  s.wire(i1.at("n"), mb1.at("drain"));
  s.wire(pt(150, 260), pt(150, 210), pt(100, 210));
  s.gnd(mb1.at("source"));
  const mb3 = mos(s, 220, 100, "MB3", p, sized(p, { w: 4, l: lp }), { d: "pb1", g: "pb1", s: "vdd", b: "vdd" });
  const mb2 = mos(s, 220, 260, "MB2", n, sized(n, { w: 2, l: ln }), { d: "pb1", g: "nb1", s: "0", b: "0" });
  s.vdd(mb3.at("source"));
  s.gnd(mb2.at("source"));
  s.wire(mb1.at("gate"), mb2.at("gate"));
  s.wire(mb3.at("drain"), mb2.at("drain"));
  s.wire(mb3.at("gate"), pt(170, 100), pt(170, 180), pt(220, 180));
  const mb5 = mos(s, 340, 100, "MB5", p, sized(p, { w: 1, l: 3 * lp }), { d: "pb2", g: "pb2", s: "vdd", b: "vdd" }, true);
  const mb4 = mos(s, 340, 260, "MB4", n, sized(n, { w: 2, l: ln }), { d: "pb2", g: "nb1", s: "0", b: "0" });
  s.vdd(mb5.at("source"));
  s.gnd(mb4.at("source"));
  s.wire(mb5.at("drain"), mb4.at("drain"));
  s.wire(mb5.at("gate"), pt(380, 100), pt(380, 150), pt(340, 150));
  s.wire(pt(160, 260), pt(160, 330), pt(290, 330), pt(290, 260), mb4.at("gate"));
  const mb6 = mos(s, 460, 100, "MB6", p, sized(p, { w: 4, l: lp }), { d: "nb2", g: "pb1", s: "vdd", b: "vdd" });
  const mb7 = mos(s, 460, 260, "MB7", n, sized(n, { w: 0.5, l: 2 * ln }), { d: "nb2", g: "nb2", s: "0", b: "0" }, true);
  s.vdd(mb6.at("source"));
  s.gnd(mb7.at("source"));
  s.wire(mb6.at("drain"), mb7.at("drain"));
  s.wire(mb7.at("gate"), pt(510, 260), pt(510, 180), pt(460, 180));
  s.wire(pt(220, 200), pt(410, 200), pt(410, 100), mb6.at("gate"));
  // Bias names, written where each voltage leaves the generator.
  s.wire(pt(160, 330), pt(160, 370), pt(130, 370));
  s.label(pt(130, 370), "nb1");
  s.wire(pt(410, 200), pt(410, 220), pt(380, 220)); // not on MB5's tap, which ends at 150
  s.label(pt(380, 220), "pb1");
  s.wire(pt(340, 190), pt(310, 190));
  s.label(pt(310, 190), "pb2");
  s.wire(pt(510, 180), pt(540, 180));
  s.label(pt(540, 180), "nb2");
  // Core: input pair folded into PMOS cascodes, wide-swing NMOS cascode mirror below.
  const L = 680, R = 920, C = 800;
  const m3 = mos(s, L, 100, "M3", p, sized(p, { w: 4, l: lp, m: 2 }), { d: "f1", g: "pb1", s: "vdd", b: "vdd" }, true);
  const m4 = mos(s, R, 100, "M4", p, sized(p, { w: 4, l: lp, m: 2 }), { d: "f2", g: "pb1", s: "vdd", b: "vdd" });
  s.vdd(m3.at("source"));
  s.vdd(m4.at("source"));
  s.wire(m3.at("gate"), m4.at("gate"));
  s.label(pt(C, 100), "pb1");
  const m5 = mos(s, L, 200, "M5", p, sized(p, { w: 4, l: lp }), { d: "mirr", g: "pb2", s: "f1", b: "vdd" }, true);
  const m6 = mos(s, R, 200, "M6", p, sized(p, { w: 4, l: lp }), { d: "out", g: "pb2", s: "f2", b: "vdd" });
  s.wire(m5.at("gate"), m6.at("gate"));
  s.label(pt(C, 200), "pb2");
  s.wire(m3.at("drain"), m5.at("source"));
  s.wire(m4.at("drain"), m6.at("source"));
  const m1 = mos(s, L + 90, 270, "M1", n, sized(n, { w: 8, l: ln }), { d: "f1", g: "inp", s: "tail", b: "0" });
  const m2 = mos(s, R - 90, 270, "M2", n, sized(n, { w: 8, l: ln }), { d: "f2", g: "inn", s: "tail", b: "0" }, true);
  s.wire(m1.at("drain"), pt(L + 90, 150), pt(L, 150));
  s.wire(m2.at("drain"), pt(R - 90, 150), pt(R, 150));
  const m0 = mos(s, C, 410, "M0", n, sized(n, { w: 2, l: ln, m: 2 }), { d: "tail", g: "nb1", s: "0", b: "0" });
  s.wire(m1.at("source"), pt(L + 90, 320), pt(R - 90, 320), m2.at("source"));
  s.wire(m0.at("drain"), pt(C, 320));
  s.gnd(m0.at("source"));
  s.wire(m0.at("gate"), pt(C - 60, 410));
  s.label(pt(C - 60, 410), "nb1");
  s.wire(m1.at("gate"), pt(L + 40, 270));
  s.label(pt(L + 40, 270), "inp");
  s.wire(m2.at("gate"), pt(R - 40, 270));
  s.label(pt(R - 40, 270), "inn");
  const m7 = mos(s, L, 370, "M7", n, sized(n, { w: 6, l: ln }), { d: "mirr", g: "nb2", s: "x9", b: "0" }, true);
  const m8 = mos(s, R, 370, "M8", n, sized(n, { w: 6, l: ln }), { d: "out", g: "nb2", s: "x10", b: "0" });
  s.wire(m7.at("gate"), m8.at("gate"));
  s.label(pt(C + 60, 370), "nb2");
  s.wire(m5.at("drain"), m7.at("drain"));
  s.wire(m6.at("drain"), m8.at("drain"));
  const m9 = mos(s, L, 490, "M9", n, sized(n, { w: 2, l: 2 * ln }), { d: "x9", g: "mirr", s: "0", b: "0" }, true);
  const m10 = mos(s, R, 490, "M10", n, sized(n, { w: 2, l: 2 * ln }), { d: "x10", g: "mirr", s: "0", b: "0" });
  s.wire(m7.at("source"), m9.at("drain"));
  s.wire(m8.at("source"), m10.at("drain"));
  s.wire(m9.at("gate"), m10.at("gate"));
  s.wire(pt(L, 330), pt(L - 50, 330), pt(L - 50, 540), pt(C, 540), pt(C, 490));
  s.gnd(m9.at("source"));
  s.gnd(m10.at("source"));
  const cl = s.put(R + 80, 310, { kind: "cap", name: "CL", value: 1e-12, offChip: true }, { p: "out", n: "0" });
  s.wire(pt(R, 270), pt(R + 80, 270), cl.at("p"));
  s.wire(pt(R + 80, 270), pt(R + 120, 270));
  s.label(pt(R + 120, 270), "out");
  s.gnd(cl.at("n"));
  // Unity-gain feedback through the loop-gain probe, from the output back to the inverting input:
  // the loop sets the output's DC level (an open-loop bench leaves it to a millivolt of offset),
  // and the stability analysis reads the open-loop gain. VP holds the input at the common mode.
  const vp = s.put(100, 480, { kind: "vsource", name: "VP", wave: dcV(vcm), ac: { mag: 1, phase: 0 } }, { p: "inp", n: "0" });
  s.wire(vp.at("p"), pt(vp.at("p").x, 430), pt(vp.at("p").x + 40, 430));
  s.label(pt(vp.at("p").x + 40, 430), "inp");
  s.gnd(vp.at("n"));
  const ip = s.put(220, 470, { kind: "iprobe", name: "IP1" }, { p: "out", n: "inn" }, { rot: 1 });
  s.wire(ip.at("p"), pt(ip.at("p").x + 40, ip.at("p").y));
  s.label(pt(ip.at("p").x + 40, ip.at("p").y), "out");
  s.wire(ip.at("n"), pt(ip.at("n").x + 40, ip.at("n").y));
  s.label(pt(ip.at("n").x + 40, ip.at("n").y), "inn");
  return withSpecs(s.done(), [
    { name: "Loop gain", analysis: "stb", kind: "gain" },
    { name: "Unity-gain frequency", analysis: "stb", kind: "ugf" },
    { name: "Phase margin", analysis: "stb", kind: "pm" },
  ]);
}

function ringVco(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const nodes = ["r1", "r2", "r3", "r4", "r5"];
  // The supply starts at its level too: a uic run starts every node without an .ic at 0 V, and the
  // supply jumping up in the first step kicks every node past the rails.
  const ic = [...nodes.map((net, i) => ({ net, value: i % 2 === 0 ? 0 : vdd })), { net: supplyNetName(pdk.defaultSupply, pdk), value: vdd }];
  const s = new Sheet(base(name, { tran: true, stop: 10e-9, step: 2e-12, op: false, uic: true, ic }), pdk);
  const step = 160;
  nodes.forEach((inNet, i) => {
    const outNet = nodes[(i + 1) % nodes.length];
    const x = 160 + i * step;
    const mp = mos(s, x, 100, `MP${i + 1}`, p, sized(p, { w: 2, l: "min" }), { d: outNet, g: inNet, s: "vdd", b: "vdd" });
    const mn = mos(s, x, 220, `MN${i + 1}`, n, sized(n, { w: 1, l: "min" }), { d: outNet, g: inNet, s: "0", b: "0" });
    s.vdd(mp.at("source"));
    s.gnd(mn.at("source"));
    // Gates tied, input from the left; drains tied, output to the right.
    s.wire(mp.at("gate"), mn.at("gate"));
    s.wire(mp.at("drain"), mn.at("drain"));
    // Stage load standing in for wiring: marked off-chip, since the layout's own parasitics replace it.
    const c = s.put(x + 70, 220, { kind: "cap", name: `C${i + 1}`, value: 5e-15, offChip: true }, { p: outNet, n: "0" });
    s.gnd(c.at("n"));
    const next = i + 1 < nodes.length ? x + step - 30 : x + 110;
    s.wire(pt(x, 160), pt(x + 70, 160), c.at("p"));
    s.wire(pt(x + 70, 160), pt(next, 160));
    s.label(pt(x + 40, 160), outNet);
    if (i > 0) return;
    s.wire(pt(x - 60, 160), pt(x - 30, 160));
  });
  // The last output closes the ring back into the first input.
  const last = 160 + 4 * step;
  s.wire(pt(last + 110, 160), pt(last + 110, 300), pt(100, 300), pt(100, 160), pt(130, 160));
  return withSpecs(s.done(), [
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
  const L = 300, R = 460;
  // Cross-coupled latch: PMOS M5/M6 on top of NMOS M3/M4, gates crossed over.
  const m5 = mos(s, L, 100, "M5", p, sized(p, { w: wp, l: "min" }), { d: "outn", g: "outp", s: "vdd", b: "vdd" }, true);
  const m6 = mos(s, R, 100, "M6", p, sized(p, { w: wp, l: "min" }), { d: "outp", g: "outn", s: "vdd", b: "vdd" });
  const m3 = mos(s, L, 220, "M3", n, sized(n, { w: wn, l: "min" }), { d: "outn", g: "outp", s: "di1", b: "0" }, true);
  const m4 = mos(s, R, 220, "M4", n, sized(n, { w: wn, l: "min" }), { d: "outp", g: "outn", s: "di2", b: "0" });
  s.vdd(m5.at("source"));
  s.vdd(m6.at("source"));
  s.wire(m5.at("drain"), m3.at("drain"));
  s.wire(m6.at("drain"), m4.at("drain"));
  s.wire(m5.at("gate"), m3.at("gate"));
  s.wire(m6.at("gate"), m4.at("gate"));
  s.wire(pt(L + 30, 170), pt(R, 170));
  s.wire(pt(L, 150), pt(R - 30, 150));
  // Input pair and the clocked tail.
  const m1 = mos(s, L, 340, "M1", n, sized(n, { w: 2 * wn, l: "min" }), { d: "di1", g: "inp", s: "tail", b: "0" });
  const m2 = mos(s, R, 340, "M2", n, sized(n, { w: 2 * wn, l: "min" }), { d: "di2", g: "inn", s: "tail", b: "0" }, true);
  s.wire(m3.at("source"), m1.at("drain"));
  s.wire(m4.at("source"), m2.at("drain"));
  const m0 = mos(s, (L + R) / 2, 450, "M0", n, sized(n, { w: 2 * wn, l: "min" }), { d: "tail", g: "clk", s: "0", b: "0" });
  s.wire(m1.at("source"), pt(L, 390), pt(R, 390), m2.at("source"));
  s.wire(m0.at("drain"), pt((L + R) / 2, 390));
  s.gnd(m0.at("source"));
  // Precharge switches on the outputs (M7, M8) and on the internal nodes (M9, M10).
  const m7 = mos(s, L - 120, 100, "M7", p, sized(p, { w: wp, l: "min" }), { d: "outn", g: "clk", s: "vdd", b: "vdd" });
  const m8 = mos(s, R + 120, 100, "M8", p, sized(p, { w: wp, l: "min" }), { d: "outp", g: "clk", s: "vdd", b: "vdd" }, true);
  const m9 = mos(s, L - 120, 260, "M9", p, sized(p, { w: wp, l: "min" }), { d: "di1", g: "clk", s: "vdd", b: "vdd" });
  const m10 = mos(s, R + 120, 260, "M10", p, sized(p, { w: wp, l: "min" }), { d: "di2", g: "clk", s: "vdd", b: "vdd" }, true);
  for (const m of [m7, m8, m9, m10]) s.vdd(m.at("source"));
  s.wire(m7.at("drain"), pt(L - 120, 150), pt(L, 150));
  s.wire(m8.at("drain"), pt(R + 120, 170), pt(R, 170));
  s.wire(m9.at("drain"), pt(L - 120, 300), pt(L, 300));
  s.wire(m10.at("drain"), pt(R + 120, 300), pt(R, 300));
  // Output load capacitors and names.
  const cn = s.put(L - 60, 200, { kind: "cap", name: "CN", value: 5e-15, offChip: true }, { p: "outn", n: "0" });
  const cp = s.put(R + 60, 210, { kind: "cap", name: "CP", value: 5e-15, offChip: true }, { p: "outp", n: "0" });
  s.wire(pt(L - 60, 150), cn.at("p"));
  s.wire(pt(R + 60, 170), cp.at("p"));
  s.gnd(cn.at("n"));
  s.gnd(cp.at("n"));
  s.label(pt(L - 90, 150), "outn");
  s.label(pt(R + 90, 170), "outp");
  // Clock and input names at the gates.
  const tagAt = (from: Pt, dx: number, net: string) => {
    s.wire(from, pt(from.x + dx, from.y));
    s.label(pt(from.x + dx, from.y), net);
  };
  tagAt(m7.at("gate"), -30, "clk");
  tagAt(m9.at("gate"), -30, "clk");
  tagAt(m8.at("gate"), 30, "clk");
  tagAt(m10.at("gate"), 30, "clk");
  tagAt(m0.at("gate"), -30, "clk");
  tagAt(m1.at("gate"), -30, "inp");
  tagAt(m2.at("gate"), 30, "inn");
  // Stimulus: the clock and a 10 mV input difference.
  const sources: [string, NetSpec, Wave][] = [
    ["VCLK", "clk", { type: "pulse", v1: 0, v2: { supply: "default" }, delay: period / 2, rise: 50e-12, fall: 50e-12, width: period / 2, period }],
    ["VINP", "inp", dcV(r3(vcm + 0.01))],
    ["VINN", "inn", dcV(vcm)],
  ];
  sources.forEach(([ref, net, wave], i) => {
    const v = s.put(680 + i * 100, 440, { kind: "vsource", name: ref, wave }, { p: net, n: "0" });
    s.wire(v.at("p"), pt(v.at("p").x, 390), pt(v.at("p").x + 40, 390));
    s.label(pt(v.at("p").x + 40, 390), net);
    s.gnd(v.at("n"));
  });
  return withSpecs(s.done(), [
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
  // Error amplifier (the dominant pole) driving the PMOS pass device.
  const u1 = s.put(200, 200, { kind: "opamp", name: "U1", gain: 1e3, gbw: 50e3, vhigh: { supply: "default" }, vlow: 0 }, { inp: "fb", inn: "vref", out: "gate" });
  const mp = mos(s, 320, 140, "MP", p, sized(p, { w: 10, l: "min", m: 40 }), { d: "vout", g: "gate", s: "vdd", b: "vdd" });
  s.vdd(mp.at("source"));
  s.wire(u1.at("out"), pt(260, 200), pt(260, 140), mp.at("gate"));
  const vref = s.put(140, 290, { kind: "vsource", name: "VREF", wave: dcV(r3(vout / 2)) }, { p: "vref", n: "0" });
  s.wire(u1.at("inn"), pt(140, 210), vref.at("p"));
  s.gnd(vref.at("n"));
  // Output, the loop-gain probe, and the feedback divider back to the amplifier.
  const ip = s.put(320, 270, { kind: "iprobe", name: "IP1" }, { p: "vout", n: "vs" }, { rot: 1 });
  s.wire(mp.at("drain"), ip.at("p"));
  const r1 = s.put(320, 350, { kind: "res", name: "R1", value: 100e3 }, { p: "vs", n: "fb" });
  const r2 = s.put(320, 440, { kind: "res", name: "R2", value: 100e3 }, { p: "fb", n: "0" });
  s.wire(ip.at("n"), r1.at("p"));
  s.wire(r1.at("n"), r2.at("p"));
  s.gnd(r2.at("n"));
  s.wire(pt(320, 395), pt(100, 395), pt(100, 190), u1.at("inp"));
  // Load: output capacitor with its ESR, the swept load current and a resistive load.
  s.wire(pt(320, 200), pt(660, 200));
  s.label(pt(660, 200), "vout");
  const cl = s.put(420, 250, { kind: "cap", name: "CL", value: 100e-12, offChip: true }, { p: "vout", n: "esr" });
  const resr = s.put(420, 330, { kind: "res", name: "RESR", value: 0.1 }, { p: "esr", n: "0" });
  s.wire(pt(420, 200), cl.at("p"));
  s.wire(cl.at("n"), resr.at("p"));
  s.gnd(resr.at("n"));
  const iload = s.put(520, 250, { kind: "isource", name: "ILOAD", wave: dcV(0.5e-3) }, { p: "vout", n: "0" });
  const rl = s.put(620, 250, { kind: "res", name: "RL", value: r3(vout / 0.5e-3), offChip: true }, { p: "vout", n: "0" });
  for (const x of [iload, rl]) {
    s.wire(pt(x.at("p").x, 200), x.at("p"));
    s.gnd(x.at("n"));
  }
  return withSpecs(s.done(), [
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
  // Three matched PMOS sources sharing one gate line, drawn above the supply.
  const cols = [150, 350, 550];
  const mosfets = [["M1", "va"], ["M2", "vb"], ["M3", "vref"]].map(([ref, d], i) =>
    mos(s, cols[i], 100, ref, p, sized(p, { w: 4, l: lp }), { d, g: "gp", s: rail, b: rail }),
  );
  for (const m of mosfets) {
    s.vdd(m.at("source"), rail);
    s.wire(m.at("gate"), pt(m.at("gate").x, 30));
  }
  s.wire(pt(cols[0] - 30, 30), pt(640, 30), pt(640, 410));
  // The "diodes": the PDK's PNP, else an NPN or a diode, else an ideal exponential. Every
  // kind is drawn with its live terminal on top, so the wiring above is the same for all.
  const pnp = deviceOf(pdk, "pnp");
  const npn = deviceOf(pdk, "npn");
  const diode = deviceOf(pdk, "diode");
  const junction = (x: number, y: number, ref: string, node: string, m: number): Pt => {
    const bjt = pnp ?? npn;
    if (bjt) {
      const nets = pnp ? { emitter: node, base: "0", collector: "0", substrate: "0" } : { collector: node, base: node, emitter: "0", substrate: "0" };
      const q = s.put(x, y, { kind: "device", name: ref, device: bjt.id, params: sized(bjt, { m }) }, nets);
      const low = q.at(pnp ? "collector" : "emitter");
      if (pnp) s.wire(q.at("base"), pt(q.at("base").x, low.y), low);
      else s.wire(q.at("base"), pt(q.at("base").x, y - 50), pt(x, y - 50));
      s.gnd(low);
      return q.at(pnp ? "emitter" : "collector");
    }
    if (diode) {
      const d = s.put(x, y, { kind: "device", name: ref.replace(/^Q/, "D"), device: diode.id, params: sized(diode, { m }) }, { anode: node, cathode: "0" });
      s.gnd(d.at("cathode"));
      return d.at("anode");
    }
    const b = s.put(x, y, { kind: "bsource", name: ref.replace(/^Q/, "B"), behavKind: "current", expr: `${m}e-16*(exp(V(${node})/0.02585)-1)` }, { p: node, n: "0" });
    s.gnd(b.at("n"));
    return b.at("p");
  };
  // Branch 1: Q1 alone. Branches 2 and 3: a resistor above the junction.
  s.wire(mosfets[0].at("drain"), junction(cols[0], 290, "Q1", "va", 1));
  const r1 = s.put(cols[1], 190, { kind: "res", name: "R1", value: 10e3 }, { p: "vb", n: "vq2" });
  s.wire(mosfets[1].at("drain"), r1.at("p"));
  s.wire(r1.at("n"), junction(cols[1], 290, "Q2", "vq2", 8));
  const r2 = s.put(cols[2], 190, { kind: "res", name: "R2", value: 90e3 }, { p: "vref", n: "vq3" });
  s.wire(mosfets[2].at("drain"), r2.at("p"));
  s.wire(r2.at("n"), junction(cols[2], 290, "Q3", "vq3", 1));
  // The error amplifier forces va = vb by driving the shared gate.
  const u1 = s.put(260, 410, { kind: "opamp", name: "U1", gain: 1e4, gbw: 10e6, vhigh: { supply }, vlow: 0 }, { inp: "vb", inn: "va", out: "gp" });
  s.wire(pt(cols[0], 160), pt(210, 160), pt(210, 420), u1.at("inn"));
  s.wire(pt(cols[1], 140), pt(300, 140), pt(300, 370), pt(220, 370), pt(220, 400), u1.at("inp"));
  s.wire(u1.at("out"), pt(640, 410));
  s.wire(pt(cols[2], 145 - 5), pt(600, 140));
  s.label(pt(210, 160), "va");
  s.label(pt(300, 140), "vb");
  s.label(pt(600, 140), "vref");
  s.label(pt(400, 30), "gp");
  return withSpecs(s.done(), [
    { name: "Reference voltage", analysis: "op", kind: "op", signal: "vref", min: 0.9, max: 1.5 },
    { name: "Reference drift", analysis: "dc", kind: "pkpk", signal: "vref", max: 0.15 },
  ]);
}

function rfLna(pdk: Pdk, name: string): Cell {
  const { n } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vbias = r3(0.5 * vdd);
  const s = new Sheet(base(name, { tran: false, stop: 1e-6, step: 1e-9, op: true, sp: { on: true, doNoise: true, scale: "dec", points: 20, start: 100e6, stop: 20e9 } }), pdk);
  // Cascode: M1 (inductively degenerated) under M2, whose gate sits at VDD.
  const m2 = mos(s, 400, 220, "M2", n, sized(n, { w: 4, l: "min", m: 10 }), { d: "out", g: "vdd", s: "dm", b: "0" });
  const m1 = mos(s, 400, 330, "M1", n, sized(n, { w: 4, l: "min", m: 10 }), { d: "dm", g: "g", s: "src", b: "0" });
  s.wire(m2.at("source"), m1.at("drain"));
  s.wire(m2.at("gate"), pt(370, 190));
  s.vdd(pt(370, 190));
  const ls = s.put(400, 430, { kind: "ind", name: "LS", value: 1e-9 }, { p: "src", n: "0" });
  s.wire(m1.at("source"), ls.at("p"));
  s.gnd(ls.at("n"));
  // Output tank: LD resonates with CD; RD sets the gain and keeps the stage unconditionally stable.
  const ld = s.put(360, 110, { kind: "ind", name: "LD", value: 4e-9 }, { p: "vdd", n: "out" });
  const rd = s.put(440, 110, { kind: "res", name: "RD", value: 500 }, { p: "vdd", n: "out" });
  s.vdd(ld.at("p"));
  s.vdd(rd.at("p"));
  s.wire(ld.at("n"), rd.at("n"), pt(540, 140));
  s.wire(pt(400, 140), m2.at("drain"));
  const cd = s.put(540, 190, { kind: "cap", name: "CD", value: 1e-12 }, { p: "out", n: "0" });
  s.wire(pt(540, 140), cd.at("p"));
  s.gnd(cd.at("n"));
  const cout = s.put(600, 140, { kind: "cap", name: "COUT", value: 10e-12 }, { p: "out", n: "rfout" }, { rot: 3 });
  s.wire(pt(540, 140), cout.at("p"));
  const p2 = s.put(680, 190, { kind: "port", name: "P2", portNum: 2, z0: 50, wave: dcV(0) }, { p: "rfout", n: "0" });
  s.wire(cout.at("n"), pt(680, 140), p2.at("p"));
  s.gnd(p2.at("n"));
  // Input match near 2.4 GHz: LG resonates with Cgs + CEX; LS sets the real part (gm·LS/Cgs ≈ 50 Ω).
  const p1 = s.put(100, 370, { kind: "port", name: "P1", portNum: 1, z0: 50, wave: dcV(0) }, { p: "rfin", n: "0" });
  const cin = s.put(170, 330, { kind: "cap", name: "CIN", value: 10e-12 }, { p: "rfin", n: "gi" }, { rot: 3 });
  const lg = s.put(260, 330, { kind: "ind", name: "LG", value: 12e-9 }, { p: "gi", n: "g" }, { rot: 3 });
  s.wire(p1.at("p"), pt(100, 330), cin.at("p"));
  s.gnd(p1.at("n"));
  s.wire(cin.at("n"), lg.at("p"));
  s.wire(lg.at("n"), m1.at("gate"));
  const cex = s.put(330, 370, { kind: "cap", name: "CEX", value: 0.3e-12 }, { p: "g", n: "src" });
  s.wire(pt(330, 330), cex.at("p"));
  s.wire(cex.at("n"), ls.at("p"));
  // Gate bias through RB from VB.
  const rb = s.put(330, 270, { kind: "res", name: "RB", value: 10e3 }, { p: "vb", n: "g" });
  s.wire(rb.at("n"), pt(330, 330));
  const vb = s.put(250, 240, { kind: "vsource", name: "VB", wave: dcV(vbias) }, { p: "vb", n: "0" });
  s.wire(rb.at("p"), pt(330, 210), pt(250, 210), vb.at("p"));
  s.gnd(vb.at("n"));
  return withSpecs(s.done(), [
    { name: "S21 at 2.4 GHz", analysis: "sp", kind: "gain_at", signal: "s_2_1", at: 2.4e9, min: 0 },
    { name: "NF at 2.4 GHz", analysis: "sp", kind: "sp_nf", at: 2.4e9, max: 5 },
    { name: "Min stability K", analysis: "sp", kind: "sp_k", min: 1 },
  ]);
}

function rfLcVco(pdk: Pdk, name: string): Cell {
  const { n, p } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  // Complementary cross-coupled pairs (NMOS under, PMOS over the tank): each output swings between
  // the rails, so no device stands more than the supply. An NMOS pair alone on a tank tied to the
  // supply swings its drains up to twice the supply, past the devices' rating.
  const cm = r3(vdd / 2);
  const vk = varactorOf(pdk);
  // The supply and the tuning source start at their levels too: a uic run starts every node without
  // an .ic at 0 V, and a source stepping up at once kicks the tank.
  const ic = [{ net: "outp", value: r3(cm + 0.15) }, { net: "outn", value: r3(cm - 0.15) }, { net: supplyNetName(pdk.defaultSupply, pdk), value: vdd }, ...(vk ? [{ net: "vtune", value: vdd }] : [])];
  const s = new Sheet(base(name, { tran: true, stop: 20e-9, step: 2e-12, op: false, uic: true, ic, hb: { on: false, f1: 2.5e9, harmonics: 7, oscillator: true, oscNode: "outp" } }), pdk);
  // About a third of the supply each side, in the current-limited regime: I·R = 0.5 mA/V·vdd · 1 kΩ.
  const itail = Math.round(5 * vdd) / 10 * 1e-3;
  const pd = sized(p, { w: 10, l: "min", m: 4 });
  const nd = sized(n, { w: 10, l: "min", m: 2 });
  const m3 = mos(s, 300, 220, "M3", p, pd, { d: "outp", g: "outn", s: "vdd", b: "vdd" });
  const m4 = mos(s, 500, 220, "M4", p, pd, { d: "outn", g: "outp", s: "vdd", b: "vdd" }, true);
  s.vdd(m3.at("source"));
  s.vdd(m4.at("source"));
  const m1 = mos(s, 300, 420, "M1", n, nd, { d: "outp", g: "outn", s: "tail", b: "0" });
  const m2 = mos(s, 500, 420, "M2", n, nd, { d: "outn", g: "outp", s: "tail", b: "0" }, true);
  s.wire(m3.at("drain"), m1.at("drain"));
  s.wire(m4.at("drain"), m2.at("drain"));
  s.wire(m1.at("source"), pt(300, 480), pt(500, 480), m2.at("source"));
  const i1 = s.put(400, 540, { kind: "isource", name: "I1", wave: dcV(itail) }, { p: "tail", n: "0" });
  s.wire(pt(400, 480), i1.at("p"));
  s.gnd(i1.at("n"));
  // The tank between the outputs: two inductors in series, each with its loss resistor across it,
  // and a capacitor.
  const ct = s.put(400, 280, { kind: "cap", name: "CT", value: vk ? 0.6e-12 : 1e-12 }, { p: "outp", n: "outn" }, { rot: 3 });
  s.wire(pt(300, 280), ct.at("p"));
  s.wire(ct.at("n"), pt(500, 280));
  const l1 = s.put(360, 320, { kind: "ind", name: "L1", value: 2e-9 }, { p: "outp", n: "mid" }, { rot: 3 });
  const l2 = s.put(440, 320, { kind: "ind", name: "L2", value: 2e-9 }, { p: "mid", n: "outn" }, { rot: 3 });
  const r1 = s.put(360, 360, { kind: "res", name: "R1", value: 500 }, { p: "outp", n: "mid" }, { rot: 3 });
  const r2 = s.put(440, 360, { kind: "res", name: "R2", value: 500 }, { p: "mid", n: "outn" }, { rot: 3 });
  s.wire(pt(300, 320), l1.at("p"));
  s.wire(l1.at("n"), l2.at("p"));
  s.wire(l2.at("n"), pt(500, 320));
  s.wire(pt(300, 360), r1.at("p"));
  s.wire(r1.at("n"), r2.at("p"));
  s.wire(r2.at("n"), pt(500, 360));
  s.wire(pt(400, 320), pt(400, 360));
  // A differential varactor (gates on the tank, well on VTUNE) takes about 0.4 pF of the 1 pF.
  if (vk) {
    const cv = s.put(400, 100, { kind: "device", name: "CV1", device: vk.id, params: sized(vk, { w: 1e9, l: 1e9, m: 2, nx: 1e9 }) }, { plus: "outp", minus: "outn", bulk: "vtune", substrate: "0" }, { rot: 1, bodyByHand: true });
    s.wire(cv.at("plus"), pt(cv.at("plus").x + 40, cv.at("plus").y));
    s.label(pt(cv.at("plus").x + 40, cv.at("plus").y), "outp");
    s.wire(cv.at("minus"), pt(cv.at("minus").x - 40, cv.at("minus").y));
    s.label(pt(cv.at("minus").x - 40, cv.at("minus").y), "outn");
    const vt = s.put(660, 90, { kind: "vsource", name: "VTUNE", wave: dcV(vdd) }, { p: "vtune", n: "0" });
    s.gnd(vt.at("n"));
    s.wire(cv.at("bulk"), pt(cv.at("bulk").x, 40), pt(vt.at("p").x, 40), vt.at("p"));
    s.label(pt(530, 40), "vtune");
  }
  // Cross-coupling by name: each gate sits on the other side's output.
  s.wire(m3.at("gate"), pt(230, 220));
  s.wire(m4.at("gate"), pt(570, 220));
  s.wire(m1.at("gate"), pt(230, 420));
  s.wire(m2.at("gate"), pt(570, 420));
  s.label(pt(230, 220), "outn");
  s.label(pt(570, 220), "outp");
  s.label(pt(230, 420), "outn");
  s.label(pt(570, 420), "outp");
  s.label(pt(340, 280), "outp");
  s.label(pt(460, 280), "outn");
  s.label(pt(450, 480), "tail");
  return withSpecs(s.done(), [
    { name: "Oscillation frequency", analysis: "tran", kind: "freq", signal: "outp", from: 8e-9, min: 0.5e9, max: 10e9 },
    { name: "Single-ended swing", analysis: "tran", kind: "pkpk", signal: "outp", from: 8e-9, min: r3(0.1 * vdd) },
  ]);
}

/** An RF port driven by a tone: available power in dBm at `freq`, on 0 V DC. */
const rfPort = (name: string, portNum: number, powerDbm: number, freq: number): Proto => ({ kind: "port", name, portNum, z0: 50, wave: dcV(0), powerDbm, freq });

function rfMixer(pdk: Pdk, name: string): Cell {
  const { n } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vb1 = r3(Math.max(0.55, 0.4 * vdd));
  // The LO drive and its bias: the LO's peak into the gate (the port's open-circuit voltage, 0.63 V
  // at 0 dBm) on top of the bias stays under the gate's rating; a 1.2 V process takes the LO 3 dB
  // lower, so the bias still leaves the transconductor M1 its VDSAT.
  const vgsMax = n.ratings.vgsMax ?? pdk.supplies[pdk.defaultSupply].max ?? vdd;
  const loDbm = vdd < 1.5 ? -3 : 0;
  const loPeak = 2 * Math.sqrt(2 * 50 * 1e-3 * 10 ** (loDbm / 10));
  const vb2 = r3(Math.min(0.7 * vdd, vgsMax - loPeak - 0.05));
  const s = new Sheet(base(name, { tran: true, stop: 40e-9, step: 5e-12, op: false, hb: { on: false, f1: 2.4e9, f2: 2.3e9, harmonics: 5 } }), pdk);
  // IF load and the IF capacitor.
  const rl1 = s.put(400, 100, { kind: "res", name: "RL1", value: 1e3 }, { p: "vdd", n: "ifp" });
  const rl2 = s.put(600, 100, { kind: "res", name: "RL2", value: 1e3 }, { p: "vdd", n: "ifn" });
  s.vdd(rl1.at("p"));
  s.vdd(rl2.at("p"));
  const cl = s.put(500, 140, { kind: "cap", name: "CL", value: 0.5e-12 }, { p: "ifp", n: "ifn" }, { rot: 3 });
  // LO switching pair over the RF transconductor.
  const sw = sized(n, { w: 4, l: "min" });
  const m2 = mos(s, 400, 220, "M2", n, sw, { d: "ifp", g: "lop", s: "tail", b: "0" });
  const m3 = mos(s, 600, 220, "M3", n, sw, { d: "ifn", g: "vb2", s: "tail", b: "0" }, true);
  s.wire(rl1.at("n"), m2.at("drain"));
  s.wire(rl2.at("n"), m3.at("drain"));
  s.wire(pt(400, 140), cl.at("p"));
  s.wire(cl.at("n"), pt(600, 140));
  s.wire(m2.at("source"), pt(400, 280), pt(600, 280), m3.at("source"));
  const m1 = mos(s, 500, 340, "M1", n, sized(n, { w: 8, l: "min" }), { d: "tail", g: "g1", s: "0", b: "0" });
  s.wire(pt(500, 280), m1.at("drain"));
  s.gnd(m1.at("source"));
  // RF in: port 1 through a DC block, gate bias through RB1.
  const p1 = s.put(300, 380, rfPort("P1", 1, -30, 2.4e9), { p: "rfin", n: "0" });
  const cin = s.put(380, 340, { kind: "cap", name: "CIN", value: 5e-12 }, { p: "rfin", n: "g1" }, { rot: 3 });
  s.wire(p1.at("p"), pt(300, 340), cin.at("p"));
  s.gnd(p1.at("n"));
  s.wire(cin.at("n"), m1.at("gate"));
  const rb1 = s.put(440, 410, { kind: "res", name: "RB1", value: 5e3 }, { p: "g1", n: "vb1" });
  s.wire(rb1.at("p"), pt(440, 340));
  const v1 = s.put(440, 500, { kind: "vsource", name: "VB1", wave: dcV(vb1) }, { p: "vb1", n: "0" });
  s.wire(rb1.at("n"), v1.at("p"));
  s.gnd(v1.at("n"));
  // LO in: port 2 through a DC block onto M2; M3's gate is held at the LO bias.
  const p2 = s.put(200, 260, rfPort("P2", 2, loDbm, 2.3e9), { p: "loin", n: "0" });
  const clo = s.put(300, 220, { kind: "cap", name: "CLO", value: 5e-12 }, { p: "loin", n: "lop" }, { rot: 3 });
  s.wire(p2.at("p"), pt(200, 220), clo.at("p"));
  s.gnd(p2.at("n"));
  s.wire(clo.at("n"), m2.at("gate"));
  const rb2 = s.put(350, 160, { kind: "res", name: "RB2", value: 5e3 }, { p: "vb2", n: "lop" });
  s.wire(rb2.at("n"), pt(350, 220));
  s.wire(rb2.at("p"), pt(350, 110));
  s.label(pt(350, 110), "vb2");
  const v2 = s.put(700, 300, { kind: "vsource", name: "VB2", wave: dcV(vb2) }, { p: "vb2", n: "0" });
  s.wire(m3.at("gate"), pt(700, 220), v2.at("p"));
  s.gnd(v2.at("n"));
  s.label(pt(670, 220), "vb2");
  s.label(pt(450, 140), "ifp");
  s.label(pt(550, 140), "ifn");
  return withSpecs(s.done(), [
    { name: "IF swing", analysis: "tran", kind: "pkpk", signal: "ifp", from: 20e-9, min: 1e-3 },
    { name: "IF bias", analysis: "op", kind: "op", signal: "ifp", min: r3(0.2 * vdd), max: vdd },
  ]);
}

function rfPa(pdk: Pdk, name: string): Cell {
  const { n } = mosParts(pdk);
  const vdd = pdk.supplies[pdk.defaultSupply].nominal;
  const vbias = r3(0.25 * vdd + 0.3);
  const sim: SimSettings = {
    tran: false,
    stop: 20e-9,
    step: 2e-12,
    op: true,
    sp: { on: true, doNoise: false, scale: "dec", points: 20, start: 500e6, stop: 10e9 },
    // Ready for a power sweep of P1 (P1dB, AM-AM / AM-PM, PAE): turn it on with a transient or harmonic balance.
    sweep: { on: false, target: "P1.powerDbm", start: -30, stop: 10, count: 21, scale: "lin" },
    hb: { on: false, f1: 2.4e9, harmonics: 7 },
  };
  const s = new Sheet(base(name, sim), pdk);
  const big = sized(n, { w: 10, l: "min", m: 8 });
  const m2 = mos(s, 400, 220, "M2", n, big, { d: "out", g: "vdd", s: "dm", b: "0" });
  const m1 = mos(s, 400, 330, "M1", n, big, { d: "dm", g: "g", s: "0", b: "0" });
  s.wire(m2.at("source"), m1.at("drain"));
  s.gnd(m1.at("source"));
  s.wire(m2.at("gate"), pt(370, 190));
  s.vdd(pt(370, 190));
  // Drain tank (LD with CD and the drain capacitance, near 2.4 GHz) and a capacitive output match: series COUT, shunt CM.
  const ld = s.put(400, 110, { kind: "ind", name: "LD", value: 2.7e-9 }, { p: "vdd", n: "out" });
  s.vdd(ld.at("p"));
  s.wire(ld.at("n"), m2.at("drain"));
  // RD loads the tank: it sets the load line and keeps the stage stable.
  const rd = s.put(340, 110, { kind: "res", name: "RD", value: 430 }, { p: "vdd", n: "out" });
  s.vdd(rd.at("p"));
  s.wire(rd.at("n"), ld.at("n"));
  const cd = s.put(480, 170, { kind: "cap", name: "CD", value: 0.6e-12 }, { p: "out", n: "0" });
  s.wire(ld.at("n"), pt(480, 140), cd.at("p"));
  s.gnd(cd.at("n"));
  const cout = s.put(540, 140, { kind: "cap", name: "COUT", value: 1e-12 }, { p: "out", n: "o2" }, { rot: 3 });
  s.wire(pt(480, 140), cout.at("p"));
  const lm = s.put(630, 140, { kind: "ind", name: "LM", value: 0.2e-9 }, { p: "o2", n: "rfout" }, { rot: 3 });
  s.wire(cout.at("n"), lm.at("p"));
  const cm = s.put(700, 190, { kind: "cap", name: "CM", value: 1.6e-12 }, { p: "rfout", n: "0" });
  s.wire(lm.at("n"), pt(700, 140), cm.at("p"));
  s.gnd(cm.at("n"));
  const p2 = s.put(760, 190, { kind: "port", name: "P2", portNum: 2, z0: 50, wave: dcV(0) }, { p: "rfout", n: "0" });
  s.wire(pt(700, 140), pt(760, 140), p2.at("p"));
  s.gnd(p2.at("n"));
  // Input: port 1 (−20 dBm at 2.4 GHz), DC block and a gate inductor resonating the gate capacitance; class-AB bias through RB.
  const p1 = s.put(100, 370, rfPort("P1", 1, -20, 2.4e9), { p: "rfin", n: "0" });
  const cin = s.put(170, 330, { kind: "cap", name: "CIN", value: 100e-12 }, { p: "rfin", n: "gi" }, { rot: 3 });
  s.wire(p1.at("p"), pt(100, 330), cin.at("p"));
  s.gnd(p1.at("n"));
  const lg = s.put(260, 330, { kind: "ind", name: "LG", value: 27e-9 }, { p: "gi", n: "g" }, { rot: 3 });
  s.wire(cin.at("n"), lg.at("p"));
  s.wire(lg.at("n"), m1.at("gate"));
  const rb = s.put(330, 270, { kind: "res", name: "RB", value: 2e3 }, { p: "vb", n: "g" });
  s.wire(rb.at("n"), pt(330, 330));
  const vb = s.put(250, 240, { kind: "vsource", name: "VB", wave: dcV(vbias) }, { p: "vb", n: "0" });
  s.wire(rb.at("p"), pt(330, 210), pt(250, 210), vb.at("p"));
  s.gnd(vb.at("n"));
  return withSpecs(s.done(), [
    { name: "S21 at 2.4 GHz", analysis: "sp", kind: "gain_at", signal: "s_2_1", at: 2.4e9, min: 6 },
    { name: "Output return loss at 2.4 GHz", analysis: "sp", kind: "sp_rl", signal: "s_2_2", at: 2.4e9, min: 6 },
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
  rf_lc_vco: rfLcVco,
  rf_mixer: rfMixer,
  rf_pa: rfPa,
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

