// Export to xschem (.sch / .sym) so work can continue in the standard open-source flow.
//
// Connections are exported by name: every pin gets a net label instead of drawn wires.
// xschem's symbols have different pin positions from ours, so this is the form that is
// guaranteed to netlist identically; it is not meant to look like the original drawing.

import { evalExpr, fmt } from "../expr.ts";
import { resolveValue } from "../netlist.ts";
import { defaultAcInput, MAX_RUNS, sweepValues, toAnalyses } from "./analyses.ts";
import { connectivity } from "./connectivity.ts";
import { usedCells } from "./circuit.ts";
import type { Pdk, PdkDevice } from "../pdk.ts";
import { deviceSymbol } from "./pdk-symbol.ts";
import { cellPorts, localPins, partBox, partPins, PASSIVE_DEFAULT, supplyNetName, type Box, type Env } from "./symbols.ts";
import { defaultSim, GRID, isElectrical, isPassive, isSource, snap, uid, type Cell, type CellView, type DcRange, type ExternalSubckt, type FrequencyRange, type Part, type Project, type Wave, type Wire } from "./types.ts";

const HEADER = "v {xschem version=3.4.5 file_version=1.2}\nG {}\nK {}\nV {}\nS {}\nE {}\n";
const SCALE = 3;

/** Where xschem symbols usually put each pin role, unrotated. A PDK package overrides this per device. */
const XS_ROLE: Record<PdkDevice["kind"], Record<string, [number, number]>> = {
  nmos: { drain: [20, -30], gate: [-20, 0], source: [20, 30], bulk: [20, 0] },
  pmos: { drain: [20, 30], gate: [-20, 0], source: [20, -30], bulk: [20, 0] },
  resistor: { plus: [0, -30], minus: [0, 30] },
  capacitor: { plus: [0, -30], minus: [0, 30] },
  inductor: { plus: [0, -30], minus: [0, 30], substrate: [20, 0], centretap: [-20, 0] },
  diode: { anode: [0, -30], cathode: [0, 30] },
  npn: { collector: [20, -30], base: [-20, 0], emitter: [20, 30], substrate: [20, 0] },
  pnp: { collector: [20, 30], base: [-20, 0], emitter: [20, -30] },
};
const TWO_PIN: Record<string, [number, number]> = { p: [0, -30], n: [0, 30] };
/** Pins of xschem's own symbols (devices/*.sym), unrotated. */
const TWO_PIN_XS: Record<string, [number, number]> = { p: [0, -30], m: [0, 30] };
const XS_AMMETER: Record<string, [number, number]> = { plus: [0, -30], minus: [0, 30] };
const XS_CONTROLLED: Record<string, [number, number]> = { p: [0, -30], m: [0, 30], cp: [-40, -20], cm: [-40, 20] };
const XS_SWITCH: Record<string, [number, number]> = { P: [0, -30], M: [0, 30], CP: [-40, 0], CM: [-40, 20] };
/** xschem's own symbols for the ideal parts. */
const XS_IDEAL = { vsource: "vsource", isource: "isource", res: "res", cap: "capa", ind: "ind" } as const;

const xsSymBase = (path: string) => path.split(/[\\/]/).pop()!.replace(/\.sym$/i, "").toLowerCase();

/**
 * Where the pins of the xschem symbol `xsSymbol` that stands for a device are: the package's
 * `xschem.devices[id].pins`, else the package's own symbol when it was read from that same
 * `.sym` (core/model/pdk-symbol.ts), else where xschem symbols of the kind usually have them.
 */
function xsPins(dev: PdkDevice, override?: Record<string, [number, number]>, pdk?: Pick<Pdk, "symbols">, xsSymbol?: string): Record<string, [number, number]> {
  if (override) return { ...override };
  const sym = pdk && xsSymbol ? deviceSymbol(pdk, dev) : null;
  if (sym?.xschem && xsSymBase(sym.xschem) === xsSymBase(xsSymbol!)) return Object.fromEntries(sym.pins.map((p) => [p.name, [p.x, p.y] as [number, number]]));
  const out: Record<string, [number, number]> = {};
  for (const pin of dev.pins) {
    const at = XS_ROLE[dev.kind][pin.role];
    if (at) out[pin.name] = at;
  }
  return out;
}

function sourceValue(w: Wave, ac: Part["ac"], env: Env): string {
  const { pdk } = env;
  const r = (v: number | { supply: string }) => resolveValue(v, pdk);
  const small = ac && ac.mag !== 0 ? `ac ${fmt(ac.mag)} ${fmt(ac.phase)} ` : "";
  switch (w.type) {
    case "dc":
      return small ? `"dc ${fmt(r(w.v))} ${small.trim()}"` : fmt(r(w.v));
    case "pulse":
      return `"${small}pulse(${[r(w.v1), r(w.v2), w.delay, w.rise, w.fall, w.width, w.period].map(fmt).join(" ")})"`;
    case "sine":
      return `"${small}sin(${[r(w.offset), w.amplitude, w.freq, w.delay, w.damping, w.phase].map(fmt).join(" ")})"`;
    case "pwl":
      return `"${small}pwl(${w.points.map(([t, v]) => `${fmt(t)} ${fmt(v)}`).join(" ")})"`;
  }
}

/** What xschem's own library has no symbol for, by part kind (an RF port, a transmission line, …). */
const XS_NONE: Partial<Record<Part["kind"], string>> = {
  port: "RF port",
  tline: "transmission line",
  balun: "balun",
  sparam: "S-parameter block",
  verilog: "Verilog block",
  extsubckt: "imported subcircuit",
};

/**
 * Names of the parts that the export leaves out: a device the PDK's xschem library has no symbol
 * for, and a part kind xschem has none for (an RF port, a transmission line, an S-parameter or
 * Verilog block, an imported subcircuit). Every other part is written with xschem's own symbols.
 */
export function xschemSkipped(top: Cell, env: Env): string[] {
  const out: string[] = [];
  for (const cell of [...usedCells(top, env), top]) {
    for (const part of cell.parts) {
      if (part.kind === "device" && !env.pdk.xschem?.devices[part.device ?? ""]) out.push(`${part.name} (${env.pdk.devices.find((d) => d.id === part.device)?.label ?? part.device})`);
      else if (XS_NONE[part.kind]) out.push(`${part.name} (${XS_NONE[part.kind]})`);
    }
  }
  return out;
}

/**
 * What the xschem export of `top` leaves out, in one sentence with what to do, or "" when it
 * carries everything: the parts xschem has no symbol for, then the analyses it cannot run.
 */
export function xschemLeftOut(top: Cell, env: Env): string {
  const parts = xschemSkipped(top, env);
  const analyses = xschemAnalyses(top, env).notExported;
  const said: string[] = [];
  if (parts.length) said.push(`left out ${parts.join(", ")}, which xschem has no symbol for: add ${parts.length === 1 ? "it" : "them"} in xschem`);
  if (analyses.length) said.push(`without ${analyses.join(" and ")}`);
  return said.join("; ");
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/**
 * A part's name in xschem's netlist, which writes the name as the element's: SPICE reads the
 * element from its first letter, so a name that does not start with it gets it in front (`IP1`, a
 * current probe, is the ammeter `VIP1`, the name our netlist gives its 0 V source too).
 */
export const xsName = (letter: string, name: string) => (name.toLowerCase().startsWith(letter.toLowerCase()) ? name : `${letter}${name}`);

/** Name of a source in xschem's netlist: a drawn source keeps its name (with V or I in front when it lacks it), an automatic supply is Vsupply_<key>. */
function xsSourceIn(cell: Cell): (name: string) => string {
  return (name) => {
    if (name === "temp") return "temp";
    if (name.startsWith("supply_")) return `Vsupply_${name.slice("supply_".length)}`;
    const part = cell.parts.find((p) => isSource(p.kind) && p.name === name);
    return part ? xsName(part.kind === "isource" ? "I" : "V", name) : name;
  };
}

/**
 * The simulation commands of a cell as they go into the exported schematic: every enabled
 * analysis, the temperature and simulator options, and a loop for a sweep of the
 * temperature or of a source. `notExported` lists, in plain words, what xschem's flow has
 * no equivalent for.
 */
export function xschemAnalyses(cell: Cell, env: Env): { lines: string[]; notExported: string[] } {
  const sim = cell.sim;
  const { analyses, options } = toAnalyses(sim);
  const xsSource = xsSourceIn(cell);
  const lines: string[] = [];
  const notExported: string[] = [];
  const net = (n: string) => (n === "0" ? "0" : n);
  const range = (r: { source: string; start: number; stop: number; step: number }) => `${xsSource(r.source)} ${fmt(r.start)} ${fmt(r.stop)} ${fmt(r.stop < r.start ? -Math.abs(r.step) : Math.abs(r.step))}`;
  const frequency = (f: { scale: string; points: number; start: number; stop: number }) => `${f.scale} ${Math.round(f.points)} ${fmt(f.start)} ${fmt(f.stop)}`;
  if (sim.temperature !== undefined) lines.push(`.temp ${fmt(sim.temperature)}`);
  const opts = Object.entries(options ?? {}).filter(([, v]) => v !== undefined);
  if (opts.length) lines.push(`.options ${opts.map(([k, v]) => `${k}=${typeof v === "number" ? fmt(v) : v}`).join(" ")}`);
  for (const a of analyses) {
    if (a.type === "op") lines.push(".op");
    else if (a.type === "tran") lines.push(`.tran ${fmt(a.step)} ${fmt(a.stop)}${a.maxStep ? ` 0 ${fmt(a.maxStep)}` : a.uic ? " 0" : ""}${a.uic ? " uic" : ""}`);
    else if (a.type === "dc") lines.push(`.dc ${range(a)}${a.second ? ` ${range(a.second)}` : ""}`);
    else if (a.type === "ac") lines.push(`.ac ${frequency(a)}`);
    else if (a.type === "noise") lines.push(`.noise v(${net(a.output)}) ${xsSource(a.input)} ${frequency(a)}`);
    else if (a.type === "sp") lines.push(`.sp ${frequency(a)}${a.doNoise ? " 1" : " 0"}`);
    else if (a.type === "stb") notExported.push("loop stability analysis (Tian two-pass)");
  }
  // A sweep the run would refuse (simProblems: fewer than two values, more than MAX_RUNS, or log spacing
  // through zero) is not written either.
  const sw = sim.sweep;
  if (sw?.on && !(sw.count >= 2 && sw.count <= MAX_RUNS && Number.isFinite(sw.start) && Number.isFinite(sw.stop))) {
    notExported.push(`the parameter sweep (it needs 2 to ${MAX_RUNS} values: fix it under Simulate → Sweep)`);
  } else if (sw?.on && sw.scale === "log" && !(sw.start > 0 && sw.stop > 0)) {
    notExported.push("the parameter sweep (logarithmic spacing needs values above zero: fix it under Simulate → Sweep)");
  } else if (sim.sweep?.on) {
    const s = sim.sweep;
    const values = sweepValues(s).map(fmt).join(" ");
    const isSourceTarget = s.target !== "temp" && !s.target.includes(".");
    if (s.target === "temp" || isSourceTarget) {
      // ngspice repeats the analyses above once per value; each run is kept as its own plot.
      lines.push(".control", `foreach latchworks_value ${values}`, s.target === "temp" ? "  set temp = $latchworks_value" : `  alter ${xsSource(s.target)} dc = $latchworks_value`, "  run", "end", ".endc");
    } else {
      lines.push(`* Parameter sweep of ${s.target} over ${values}: set the value on the part and simulate once per value.`);
      notExported.push(`the parameter sweep of ${s.target} (a device size cannot be stepped from the simulation commands)`);
    }
  }
  if (sim.tran && sim.rampSupplies && sim.rampSupplies > 0) notExported.push(`the supply ramp (${fmt(sim.rampSupplies)} s): the sources start at their DC level`);
  if (sim.tran && sim.tranNoise?.on) notExported.push(`transient noise on ${sim.tranNoise.source}`);
  if (sim.mc?.on) {
    lines.push(`* Monte Carlo, ${sim.mc.runs} runs, seed ${sim.mc.seed}: choose the PDK's statistical models in the corner block and repeat the run.`);
    notExported.push(`Monte Carlo (${sim.mc.runs} runs)`);
  }
  return { lines, notExported };
}

function cellSch(cell: Cell, env: Env, top: boolean): string {
  const { pdk, project } = env;
  const conn = connectivity(cell, env);
  const netOf = (part: Part, pin: string) => conn.byPin.get(`${part.id}.${pin}`)?.name ?? `nc_${part.name}_${pin}`;
  const out: string[] = [HEADER.trimEnd()];
  const acInput = top ? toAnalyses(cell.sim).acInput : null;
  let n = 0;
  const label = (x: number, y: number, net: string) => out.push(`C {devices/lab_pin.sym} ${x} ${y} 0 0 {name=l${++n} lab=${net === "0" ? "GND" : net}}`);
  /** One of xschem's own symbols at (x, y), each of its pins labelled with its net. */
  const place = (sym: string, x: number, y: number, attrs: string, pins: Record<string, [number, number]>, nets: Record<string, string>) => {
    out.push(`C {devices/${sym}.sym} ${x} ${y} 0 0 {${attrs}}`);
    for (const [pin, [px, py]] of Object.entries(pins)) label(x + px, y + py, nets[pin]);
  };
  // Switch models (ngspice's `sw`), written in a code block of this schematic, inside its subcircuit.
  const models: string[] = [];
  // Parts the export adds (an op-amp's macro, a sense source) go in a row of their own below the
  // drawing, so none of their pins meets another part's: the labels carry the nets.
  const below = Math.max(0, ...cell.parts.map((p) => p.y)) * SCALE + 500;
  let extra = 0;
  const spot = (): [number, number] => [extra++ * 240, below];

  for (const part of cell.parts) {
    const x = part.x * SCALE;
    const y = part.y * SCALE;
    if (part.kind === "device") {
      const dev = pdk.devices.find((d) => d.id === part.device);
      const map = dev && pdk.xschem?.devices[dev.id];
      if (!dev || !map) continue;
      const params: Record<string, number> = {};
      for (const [k, def] of Object.entries(dev.params)) params[k] = part.params?.[k] ?? def.default;
      const xsNet = (pin: string) => (netOf(part, pin) === "0" ? "GND" : netOf(part, pin));
      const attrs = map.attrs.replace(/\{([^}]+)\}/g, (_, body: string) => (body.startsWith("net.") ? xsNet(body.slice(4)) : fmt(evalExpr(body, params))));
      out.push(`C {${map.symbol}} ${x} ${y} 0 0 {name=${part.name}\n${attrs}}`);
      for (const [pin, [px, py]] of Object.entries(xsPins(dev, map.pins, pdk, map.symbol))) label(x + px, y + py, netOf(part, pin));
    } else if (isSource(part.kind) && top) {
      // The source the AC or noise analysis is driven from gets the small-signal stimulus, as in the editor.
      const value = sourceValue(part.wave ?? { type: "dc", v: 0 }, part.ac ?? (part.name === acInput ? { mag: 1, phase: 0 } : undefined), env);
      const sym = XS_IDEAL[part.kind as "vsource" | "isource"];
      out.push(`C {devices/${sym}.sym} ${x} ${y} 0 0 {name=${xsName(part.kind === "isource" ? "I" : "V", part.name)} value=${value}${part.kind === "vsource" ? " savecurrent=false" : ""}}`);
      for (const [pin, [px, py]] of Object.entries(TWO_PIN)) label(x + px, y + py, netOf(part, pin));
    } else if (isPassive(part.kind)) {
      const kind = part.kind as "res" | "cap" | "ind";
      out.push(`C {devices/${XS_IDEAL[kind]}.sym} ${x} ${y} 0 0 {name=${xsName(kind === "res" ? "R" : kind === "cap" ? "C" : "L", part.name)} value=${fmt(part.value ?? PASSIVE_DEFAULT[kind])} m=1}`);
      for (const [pin, [px, py]] of Object.entries(TWO_PIN)) label(x + px, y + py, netOf(part, pin));
    } else if (part.kind === "iprobe") {
      // A current probe is xschem's ammeter: a 0 V source whose current is saved.
      place("ammeter", x, y, `name=V${part.name} savecurrent=true`, XS_AMMETER, { plus: netOf(part, "p"), minus: netOf(part, "n") });
    } else if (part.kind === "vcvs" || part.kind === "vccs") {
      place(part.kind, x, y, `name=${xsName(part.kind === "vcvs" ? "E" : "G", part.name)} value=${fmt(part.gain ?? 1)}`, XS_CONTROLLED, { p: netOf(part, "p"), m: netOf(part, "n"), cp: netOf(part, "cp"), cm: netOf(part, "cn") });
    } else if (part.kind === "ccvs" || part.kind === "cccs") {
      // The controlling current flows through a 0 V source between cp and cn, as our netlist writes it.
      const sense = `V${part.name}_sense`;
      place("ammeter", ...spot(), `name=${sense} savecurrent=false`, XS_AMMETER, { plus: netOf(part, "cp"), minus: netOf(part, "cn") });
      place(part.kind, x, y, `name=${xsName(part.kind === "ccvs" ? "H" : "F", part.name)} vnam=${sense} value=${fmt(part.gain ?? 1)}`, TWO_PIN_XS, { p: netOf(part, "p"), m: netOf(part, "n") });
    } else if (part.kind === "bsource") {
      place("bsource", x, y, `name=${xsName("B", part.name)} VAR=${part.behavKind === "current" ? "I" : "V"} FUNC="${esc((part.expr ?? "0").trim())}" m=1`, TWO_PIN_XS, { p: netOf(part, "p"), m: netOf(part, "n") });
    } else if (part.kind === "vswitch") {
      const model = `sw_${part.name.toLowerCase()}`;
      models.push(`.model ${model} sw vt=${fmt(part.vt ?? 0.9)} vh=${fmt(Math.abs(part.vh ?? 0.05))} ron=${fmt(part.ron ?? 10)} roff=${fmt(part.roff ?? 1e9)}`);
      place("switch_ngspice", x, y, `name=${xsName("S", part.name)} model=${model}`, XS_SWITCH, { P: netOf(part, "p"), M: netOf(part, "n"), CP: netOf(part, "cp"), CM: netOf(part, "cn") });
    } else if (part.kind === "mutual") {
      out.push(`C {devices/k.sym} ${x} ${y} 0 0 {name=${xsName("K", part.name)} K=${fmt(part.k ?? 0.7)} L1=${part.l1?.trim() ? xsName("L", part.l1.trim()) : ""} L2=${part.l2?.trim() ? xsName("L", part.l2.trim()) : ""}}`);
    } else if (part.kind === "opamp") {
      // xschem has no op-amp: its single-pole macro, part by part, as our netlist writes it (a
      // transconductance into gain ohms and the pole capacitor, buffered or clamped to the output).
      const gain = part.gain ?? 1e5;
      const mid = `oa_${part.name.toLowerCase()}_mid`;
      const inp = netOf(part, "inp"), inn = netOf(part, "inn"), o = netOf(part, "out");
      place("vccs", ...spot(), `name=G${part.name}_in value=1`, XS_CONTROLLED, { p: "0", m: mid, cp: inp, cm: inn });
      place("res", ...spot(), `name=R${part.name}_p value=${fmt(gain)} m=1`, TWO_PIN_XS, { p: mid, m: "0" });
      place("capa", ...spot(), `name=C${part.name}_p value=${fmt(1 / (2 * Math.PI * (part.gbw ?? 100e6)))} m=1`, TWO_PIN_XS, { p: mid, m: "0" });
      if (part.vhigh !== undefined && part.vlow !== undefined) {
        const vh = resolveValue(part.vhigh, pdk);
        const vl = resolveValue(part.vlow, pdk);
        const span = Math.max(Math.abs(vh - vl) / 2, 1e-3);
        place("bsource", ...spot(), `name=B${part.name}_out VAR=V FUNC="${fmt((vh + vl) / 2)} + ${fmt(span)} * tanh(v(${mid}) / ${fmt(span)})" m=1`, TWO_PIN_XS, { p: o, m: "0" });
      } else place("vcvs", ...spot(), `name=E${part.name}_out value=1`, XS_CONTROLLED, { p: o, m: "0", cp: mid, cm: "0" });
    } else if (part.kind === "pin" && part.name) {
      const sym = part.dir === "out" ? "opin" : part.dir === "inout" ? "iopin" : "ipin";
      out.push(`C {devices/${sym}.sym} ${x} ${y} 0 0 {name=p${++n} lab=${part.name}}`);
    } else if (part.kind === "noconn") {
      out.push(`C {devices/noconn.sym} ${x} ${y} 0 0 {name=nc${++n}}`);
    } else if (part.kind === "block") {
      const child = project.cells.find((c) => c.id === part.cell);
      if (!child) continue;
      out.push(`C {${child.name}.sym} ${x} ${y} 0 0 {name=${part.name.toLowerCase()}}`);
      for (const p of localPins({ ...part, rot: 0, flip: false }, env)) label(x + p.x, y + p.y, netOf(part, p.name));
    }
  }

  if (models.length) out.push(`C {devices/code.sym} -300 ${below} 0 0 {name=MODELS value="${esc(models.join("\n"))}"}`);
  if (top) {
    // Supplies that Latchworks provides automatically become explicit sources.
    const supplies = new Set<string>();
    for (const c of [cell, ...usedCells(cell, env)]) for (const p of c.parts) if (p.kind === "vdd") supplies.add(!p.supply || p.supply === "default" ? pdk.defaultSupply : p.supply);
    const maxY = Math.max(0, ...cell.parts.map((p) => p.y)) * SCALE + 200;
    let i = 0;
    for (const key of supplies) {
      const x = i++ * 160;
      const stimulated = acInput === `supply_${key}`;
      out.push(`C {devices/vsource.sym} ${x} ${maxY} 0 0 {name=Vsupply_${key} value=${stimulated ? `"dc ${pdk.supplies[key].nominal} ac 1 0"` : pdk.supplies[key].nominal} savecurrent=false}`);
      label(x, maxY - 30, supplyNetName(key, pdk));
      label(x, maxY + 30, "0");
    }
    const corner = (pdk.xschem?.cornerCode ?? "").replaceAll("{corner}", project.corner);
    const analyses = xschemAnalyses(cell, env).lines.join("\n");
    out.push(`C {devices/code_shown.sym} ${i * 160 + 200} ${maxY - 60} 0 0 {name=SIMULATION only_toplevel=true value="${esc(`${corner}\n${analyses}\n.save all`)}"}`);
  }
  return out.join("\n") + "\n";
}

function cellSym(cell: Cell, env: Env): string {
  const pins = localPins({ id: "", kind: "block", cell: cell.id, x: 0, y: 0, rot: 0, flip: false, name: "" }, env);
  const ports = cellPorts(cell);
  const h = Math.max(...pins.map((p) => Math.abs(p.y)), 0) * 2 + 40;
  const out = [
    "v {xschem version=3.4.5 file_version=1.2}",
    'K {type=subcircuit\nformat="@name @pinlist @symname"\ntemplate="name=x1"}',
    "G {}\nV {}\nS {}\nE {}",
    `L 4 -40 ${-h / 2} 40 ${-h / 2} {}`,
    `L 4 -40 ${h / 2} 40 ${h / 2} {}`,
    `L 4 -40 ${-h / 2} -40 ${h / 2} {}`,
    `L 4 40 ${-h / 2} 40 ${h / 2} {}`,
    `T {@symname} -36 ${-h / 2 - 22} 0 0 0.3 0.3 {}`,
    `T {@name} -36 ${h / 2 + 4} 0 0 0.2 0.2 {}`,
  ];
  // Pins in port order, which is the order of the subcircuit's nodes.
  for (const port of ports) {
    const p = pins.find((x) => x.name === port.name)!;
    const left = p.x < 0;
    out.push(`L 4 ${p.x} ${p.y} ${left ? -40 : 40} ${p.y} {}`);
    out.push(`B 5 ${p.x - 2.5} ${p.y - 2.5} ${p.x + 2.5} ${p.y + 2.5} {name=${port.name} dir=${port.dir}}`);
    out.push(`T {${port.name}} ${left ? -35 : 35} ${p.y - 5} 0 ${left ? 0 : 1} 0.2 0.2 {}`);
  }
  return out.join("\n") + "\n";
}

/** File name -> contents for the given top cell and every block below it. */
export function exportXschem(top: Cell, env: Env): Record<string, string> {
  const files: Record<string, string> = {};
  for (const child of usedCells(top, env)) {
    files[`${child.name}.sch`] = cellSch(child, env, false);
    files[`${child.name}.sym`] = cellSym(child, env);
  }
  files[`${top.name}.sch`] = cellSch(top, env, true);
  if (cellPorts(top).length) files[`${top.name}.sym`] = cellSym(top, env);
  return files;
}

// ---------- Xschem (.sch / .sym) Importer ----------

export interface XschemImportResult {
  cells: Cell[];
  /** Standard cells the schematics place, as the project's imported subcircuits. */
  libraries: ExternalSubckt[];
  /** Non-fatal notes (e.g. unrecognized symbols skipped). */
  warnings: string[];
}

/** Parses a numeric literal with optional SPICE SI suffix (`1.8`, `10k`, `500n`, `2u`, `1meg`). */
function parseSpiceNum(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim().replace(/^["']|["']$/g, "");
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*(t|g|meg|k|m|u|µ|n|p|f|a)?[a-z]*$/i.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const mult: Record<string, number> = {
    t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, "µ": 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18,
  };
  // 15 significant digits: `30u` is 3e-5, not 2.9999999999999997e-05.
  return m[2] ? Number((n * (mult[m[2].toLowerCase()] ?? 1)).toPrecision(15)) : n;
}

/** Parses an xschem brace-delimited attribute block `{name=M1 W=1u L=0.15u ...}` into key/value pairs. */
function parseXschemAttrs(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  const len = block.length;
  while (i < len) {
    while (i < len && /\s/.test(block[i])) i++;
    if (i >= len) break;
    const eq = block.indexOf("=", i);
    if (eq < 0) break;
    const key = block.slice(i, eq).trim();
    i = eq + 1;
    let val = "";
    if (block[i] === '"') {
      i++;
      while (i < len && block[i] !== '"') {
        if (block[i] === "\\" && i + 1 < len) {
          i++;
          val += block[i] === "n" ? "\n" : block[i];
        } else {
          val += block[i];
        }
        i++;
      }
      if (block[i] === '"') i++;
    } else {
      const start = i;
      while (i < len && !/\s/.test(block[i])) i++;
      val = block.slice(start, i);
    }
    if (key) out[key] = val;
  }
  return out;
}

/** Extracts top-level xschem records (`C {...} x y rot flip {...}`, `N x1 y1 x2 y2 {...}`). */
function parseXschemRecords(text: string): {
  components: { sym: string; x: number; y: number; rot: number; flip: boolean; attrs: Record<string, string> }[];
  wires: { x1: number; y1: number; x2: number; y2: number; attrs: Record<string, string> }[];
} {
  const components: { sym: string; x: number; y: number; rot: number; flip: boolean; attrs: Record<string, string> }[] = [];
  const wires: { x1: number; y1: number; x2: number; y2: number; attrs: Record<string, string> }[] = [];
  let i = 0;
  const len = text.length;

  const readBraced = (): string => {
    while (i < len && text[i] !== "{") i++;
    if (i >= len) return "";
    i++; // skip '{'
    let depth = 1;
    const start = i;
    while (i < len && depth > 0) {
      if (text[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
      if (depth > 0) i++;
    }
    const content = text.slice(start, i);
    if (i < len && text[i] === "}") i++;
    return content;
  };

  while (i < len) {
    // Advance to start of line
    while (i < len && (text[i] === " " || text[i] === "\t" || text[i] === "\r" || text[i] === "\n")) i++;
    if (i >= len) break;
    const ch = text[i];
    if (ch === "C" && /\s/.test(text[i + 1] ?? "")) {
      i += 2;
      const sym = readBraced().trim();
      const restStart = i;
      const braceIdx = text.indexOf("{", i);
      const nums = text.slice(restStart, braceIdx >= 0 ? braceIdx : len).trim().split(/\s+/).map(Number);
      i = braceIdx >= 0 ? braceIdx : len;
      const attrs = parseXschemAttrs(readBraced());
      if (nums.length >= 4 && nums.every(Number.isFinite)) {
        components.push({ sym, x: nums[0], y: nums[1], rot: ((nums[2] % 4) + 4) % 4, flip: nums[3] !== 0, attrs });
      }
    } else if (ch === "N" && /\s/.test(text[i + 1] ?? "")) {
      i += 2;
      const braceIdx = text.indexOf("{", i);
      const nlIdx = text.indexOf("\n", i);
      const endNums = braceIdx >= 0 && (nlIdx < 0 || braceIdx < nlIdx) ? braceIdx : nlIdx >= 0 ? nlIdx : len;
      const nums = text.slice(i, endNums).trim().split(/\s+/).map(Number);
      i = endNums;
      const attrs = text[i] === "{" ? parseXschemAttrs(readBraced()) : {};
      if (nums.length >= 4 && nums.every(Number.isFinite)) {
        wires.push({ x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3], attrs });
      }
    } else {
      // Skip to end of record/line (respecting balanced braces)
      while (i < len && text[i] !== "\n") {
        if (text[i] === "{") readBraced();
        else i++;
      }
    }
  }
  return { components, wires };
}

/** Transforms a local xschem pin coordinate by xschem's (rot, flip). */
function xsPinWorld(cx: number, cy: number, px: number, py: number, rot: number, flip: boolean): [number, number] {
  let x = flip ? -px : px;
  let y = py;
  for (let r = 0; r < rot; r++) [x, y] = [-y, x];
  return [cx + x, cy + y];
}

/** Parses an xschem vsource/isource `value=...` string into Latchworks Wave + optional AC. */
function parseXschemSourceValue(raw: string | undefined): { wave: Wave; ac?: { mag: number; phase: number } } {
  const s = (raw ?? "0").trim();
  let ac: { mag: number; phase: number } | undefined;
  const acm = /\bac\s+([^\s)]+)(?:\s+([^\s)]+))?/i.exec(s);
  if (acm) {
    const mag = parseSpiceNum(acm[1]);
    const phase = parseSpiceNum(acm[2]) ?? 0;
    if (mag !== null && mag !== 0) ac = { mag, phase };
  }
  const pm = /\bpulse\s*\(([^)]+)\)/i.exec(s);
  if (pm) {
    const a = pm[1].trim().split(/[\s,]+/).map((t) => parseSpiceNum(t) ?? 0);
    return {
      wave: {
        type: "pulse",
        v1: a[0] ?? 0,
        v2: a[1] ?? 1.8,
        delay: a[2] ?? 0,
        rise: a[3] ?? 100e-12,
        fall: a[4] ?? 100e-12,
        width: a[5] ?? 5e-9,
        period: a[6] ?? 10e-9,
      },
      ...(ac ? { ac } : {}),
    };
  }
  const sm = /\bsin\s*\(([^)]+)\)/i.exec(s);
  if (sm) {
    const a = sm[1].trim().split(/[\s,]+/).map((t) => parseSpiceNum(t) ?? 0);
    return {
      wave: {
        type: "sine",
        offset: a[0] ?? 0,
        amplitude: a[1] ?? 0.5,
        freq: a[2] ?? 1e6,
        delay: a[3] ?? 0,
        damping: a[4] ?? 0,
        phase: a[5] ?? 0,
      },
      ...(ac ? { ac } : {}),
    };
  }
  const pwlm = /\bpwl\s*\(([^)]+)\)/i.exec(s);
  if (pwlm) {
    const nums = pwlm[1].trim().split(/[\s,]+/).map((t) => parseSpiceNum(t) ?? 0);
    const points: [number, number][] = [];
    for (let k = 0; k + 1 < nums.length; k += 2) points.push([nums[k], nums[k + 1]]);
    return { wave: { type: "pwl", points: points.length ? points : [[0, 0]] }, ...(ac ? { ac } : {}) };
  }
  const dcm = /\bdc\s+([^\s]+)/i.exec(s);
  const v = parseSpiceNum(dcm ? dcm[1] : s.split(/\s+/)[0]) ?? 0;
  return { wave: { type: "dc", v }, ...(ac ? { ac } : {}) };
}

export interface BeautifyOptions {
  /** Optional environment for exact symbol bounding boxes & pin locations. */
  env?: Env;
  /** Schematic grid step in sheet units (default `GRID = 10`). */
  grid?: number;
  /** Maximum distance (in sheet units) to snap a floating label onto a wire (default 200). */
  maxLabelSnapDist?: number;
}

export interface XschemImportOptions {
  /** Auto-beautify imported schematics (snap grid, merge colinear wires, align floating labels). Default true. */
  beautify?: boolean;
  /** The package's standard-cell SPICE netlist (`layout.stdCells.cdl`), so a standard cell's symbol becomes that cell's subcircuit. */
  stdCellNetlist?: string;
  /** Where that netlist came from, kept on each imported subcircuit. */
  stdCellSource?: string;
}

/**
 * Cleans up a schematic cell:
 * 1. Snaps all off-grid part positions and wire endpoints to the schematic grid.
 * 2. Merges redundant colinear touching/overlapping wire segments (preserving connectivity).
 * 3. Aligns floating net labels onto their nearest wire endpoint or segment without overlapping part boxes.
 */
export function beautifySchematic(cell: Cell, opts: BeautifyOptions = {}): Cell {
  const grid = opts.grid && opts.grid > 0 ? opts.grid : GRID;
  const snapG = (v: number) => Math.round(v / grid) * grid;
  const maxLabelDist = opts.maxLabelSnapDist ?? 200;

  // 1. Snap parts and wires to grid; drop zero-length wires.
  const snappedParts: Part[] = cell.parts.map((p) => ({
    ...p,
    x: snapG(p.x),
    y: snapG(p.y),
  }));
  const snappedWires: Wire[] = [];
  for (const w of cell.wires) {
    const x1 = snapG(w.x1), y1 = snapG(w.y1), x2 = snapG(w.x2), y2 = snapG(w.y2);
    if (x1 === x2 && y1 === y2) continue;
    snappedWires.push({ ...w, x1, y1, x2, y2 });
  }

  // 2. Merge redundant colinear touching/overlapping horizontal and vertical wire segments.
  const horizByY = new Map<number, { id: string; lo: number; hi: number }[]>();
  const vertByX = new Map<number, { id: string; lo: number; hi: number }[]>();
  const diagonal: Wire[] = [];

  for (const w of snappedWires) {
    if (w.y1 === w.y2) {
      const lo = Math.min(w.x1, w.x2), hi = Math.max(w.x1, w.x2);
      const row = horizByY.get(w.y1);
      if (row) row.push({ id: w.id, lo, hi });
      else horizByY.set(w.y1, [{ id: w.id, lo, hi }]);
    } else if (w.x1 === w.x2) {
      const lo = Math.min(w.y1, w.y2), hi = Math.max(w.y1, w.y2);
      const col = vertByX.get(w.x1);
      if (col) col.push({ id: w.id, lo, hi });
      else vertByX.set(w.x1, [{ id: w.id, lo, hi }]);
    } else {
      diagonal.push(w);
    }
  }

  const mergedWires: Wire[] = [...diagonal];
  for (const [y, segs] of horizByY) {
    segs.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    let cur = { ...segs[0] };
    for (let i = 1; i < segs.length; i++) {
      const s = segs[i];
      if (s.lo <= cur.hi) {
        cur.hi = Math.max(cur.hi, s.hi);
      } else {
        mergedWires.push({ id: cur.id, x1: cur.lo, y1: y, x2: cur.hi, y2: y });
        cur = { ...s };
      }
    }
    mergedWires.push({ id: cur.id, x1: cur.lo, y1: y, x2: cur.hi, y2: y });
  }
  for (const [x, segs] of vertByX) {
    segs.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    let cur = { ...segs[0] };
    for (let i = 1; i < segs.length; i++) {
      const s = segs[i];
      if (s.lo <= cur.hi) {
        cur.hi = Math.max(cur.hi, s.hi);
      } else {
        mergedWires.push({ id: cur.id, x1: x, y1: cur.lo, x2: x, y2: cur.hi });
        cur = { ...s };
      }
    }
    mergedWires.push({ id: cur.id, x1: x, y1: cur.lo, x2: x, y2: cur.hi });
  }

  // 3. Align floating net labels onto their nearest wire endpoint/segment without overlapping part boxes.
  if (mergedWires.length === 0) {
    return { ...cell, parts: snappedParts, wires: mergedWires };
  }

  const partBoxes: Box[] = [];
  const pinSet = new Set<string>();
  for (const p of snappedParts) {
    if (!isElectrical(p.kind)) continue;
    if (opts.env) {
      partBoxes.push(partBox(p, opts.env));
      for (const pin of partPins(p, opts.env)) pinSet.add(`${snapG(pin.x)},${snapG(pin.y)}`);
    } else {
      partBoxes.push({ x1: p.x - 20, y1: p.y - 20, x2: p.x + 20, y2: p.y + 20 });
    }
  }

  const strictlyInsideBox = (x: number, y: number) =>
    partBoxes.some((b) => x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2);

  const onWire = (x: number, y: number) =>
    mergedWires.some((w) => {
      if (w.y1 === w.y2) return y === w.y1 && x >= Math.min(w.x1, w.x2) && x <= Math.max(w.x1, w.x2);
      if (w.x1 === w.x2) return x === w.x1 && y >= Math.min(w.y1, w.y2) && y <= Math.max(w.y1, w.y2);
      return (x === w.x1 && y === w.y1) || (x === w.x2 && y === w.y2);
    });

  const alignedParts = snappedParts.map((p) => {
    if (p.kind !== "label") return p;
    // Keep labels intentionally attached directly to a device pin.
    if (pinSet.has(`${p.x},${p.y}`)) return p;
    // Already cleanly on a wire and outside part bodies.
    if (onWire(p.x, p.y) && !strictlyInsideBox(p.x, p.y)) return p;

    let bestClear: { x: number; y: number; d: number } | null = null;
    let bestAny: { x: number; y: number; d: number } | null = null;

    const consider = (cx: number, cy: number) => {
      const d = Math.hypot(cx - p.x, cy - p.y);
      if (d > maxLabelDist) return;
      if (!bestAny || d < bestAny.d) bestAny = { x: cx, y: cy, d };
      if (!strictlyInsideBox(cx, cy) && (!bestClear || d < bestClear.d)) {
        bestClear = { x: cx, y: cy, d };
      }
    };

    for (const w of mergedWires) {
      consider(w.x1, w.y1);
      consider(w.x2, w.y2);
      if (w.y1 === w.y2) {
        const lo = Math.min(w.x1, w.x2), hi = Math.max(w.x1, w.x2);
        const px = Math.max(lo, Math.min(hi, snapG(p.x)));
        consider(px, w.y1);
        // Sample grid points along segment if closest point is inside a part box
        if (strictlyInsideBox(px, w.y1)) {
          for (let gx = lo; gx <= hi; gx += grid) consider(gx, w.y1);
        }
      } else if (w.x1 === w.x2) {
        const lo = Math.min(w.y1, w.y2), hi = Math.max(w.y1, w.y2);
        const py = Math.max(lo, Math.min(hi, snapG(p.y)));
        consider(w.x1, py);
        if (strictlyInsideBox(w.x1, py)) {
          for (let gy = lo; gy <= hi; gy += grid) consider(w.x1, gy);
        }
      }
    }

    const chosen = bestClear ?? bestAny;
    if (!chosen) return p;
    return { ...p, x: (chosen as { x: number; y: number }).x, y: (chosen as { x: number; y: number }).y };
  });

  return { ...cell, parts: alignedParts, wires: mergedWires };
}

/** Each attribute a package's `attrs` text sets straight from a parameter (`MF={m}` → MF: m), lower-cased. */
function attrParams(attrs: string): Map<string, { param: string; scale?: number }> {
  const out = new Map<string, { param: string; scale?: number }>();
  // A unit written after the value (`w={w}e-6`, `W={w}u`) is the scale the attribute holds it at.
  for (const m of attrs.matchAll(/([A-Za-z_]\w*)=\{([A-Za-z_]\w*)\}([eE][+-]?\d+|[munpf])?(?=\s|$)/g)) {
    const scale = m[3] ? parseSpiceNum(`1${m[3]}`) : null;
    out.set(m[1].toLowerCase(), { param: m[2], ...(scale ? { scale } : {}) });
  }
  return out;
}

/** Each attribute a package's `attrs` text gives a pin's net through (`body={net.b}` → body: b), lower-cased. */
function attrNetPins(attrs: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of attrs.matchAll(/([A-Za-z_]\w*)=\{net\.([A-Za-z_]\w*)\}/g)) out.set(m[1].toLowerCase(), m[2]);
  return out;
}

/** The `.subckt <name> ... .ends` of a SPICE library (continuation lines joined), with its ports. */
function spiceSubckt(text: string, name: string): { ports: string[]; raw: string } | null {
  const lines = text.replace(/\r/g, "").replace(/\n\+/g, " ").split("\n");
  const at = lines.findIndex((l) => {
    const t = l.trim().split(/\s+/);
    return t[0]?.toLowerCase() === ".subckt" && t[1]?.toLowerCase() === name.toLowerCase();
  });
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^\s*\.ends\b/i.test(l));
  if (end < 0) return null;
  const ports = lines[at].trim().split(/\s+/).slice(2).filter((w) => !w.includes("="));
  return { ports, raw: lines.slice(at, end + 1).join("\n") };
}

/**
 * The view an instance's `spice_sym_def` gives: its `.subckt` written inline, or read from a file
 * it includes (`.include ../mag/osc.sim.spice`, also inside `tcleval(… [file normalize …])`), found
 * in `files` by its path as written or by its name. The subcircuit is the one the instance's
 * `schematic` attribute names (`osc_parax.sim` is `osc_parax`), else the first. A netlist Magic
 * extracted is an extracted view, any other a SPICE view.
 */
function symDefView(def: string, schematic: string | undefined, files: Record<string, string>): CellView | null {
  let text = def;
  const inc = /\.include\s+(?:\[file\s+normalize\s+)?["']?([^\s\]"')]+)/i.exec(def);
  if (inc) {
    const path = inc[1].replace(/\\/g, "/");
    const base = path.split("/").pop()!.toLowerCase();
    const hit = files[path] ?? Object.entries(files).find(([k]) => k.replace(/\\/g, "/").split("/").pop()!.toLowerCase() === base)?.[1];
    if (hit === undefined) return null;
    text = hit;
  }
  const names = [...text.replace(/\r/g, "").matchAll(/^\s*\.subckt\s+(\S+)/gim)].map((m) => m[1]);
  if (!names.length) return null;
  const want = schematic?.split("/").pop()!.split(".")[0].toLowerCase();
  const subckt = names.find((n) => n.toLowerCase() === want) ?? names[0];
  const sub = spiceSubckt(text, subckt);
  if (!sub) return null;
  const extracted = /created from \S+\.ext\b/i.test(text);
  // The rest of the file (its other subcircuits) stays with it, so a subcircuit it places is defined.
  const code = text.replace(/\r/g, "").trim();
  return { id: uid("v"), name: subckt, kind: extracted ? "extracted" : "spice", code, subckt };
}

/** Pin positions of an xschem symbol (`B 5` boxes), by pin name. */
function symbolPins(content: string): Record<string, [number, number]> {
  const pins: Record<string, [number, number]> = {};
  for (const line of content.split(/\r?\n/)) {
    const m = /^B\s+5\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+\{([^}]*)\}/.exec(line.trim());
    if (!m) continue;
    const attrs = parseXschemAttrs(m[5]);
    if (attrs.name) pins[attrs.name] = [(Number(m[1]) + Number(m[3])) / 2, (Number(m[2]) + Number(m[4])) / 2];
  }
  return pins;
}

/** One electrical pin of an imported part: where xschem has it, and its net by attribute when the symbol takes the net that way. */
interface XsPin {
  part: Part;
  pin: string;
  x: number;
  y: number;
  /** The net an attribute gives this pin (a standard cell's `VGND=VSS`, IHP's `body=sub`). */
  net?: string;
}

/** What xschem connects in one schematic, in xschem's own coordinates. */
interface XsSheet {
  cell: Cell;
  wires: { x1: number; y1: number; x2: number; y2: number }[];
  /** Points that name their net: labels, pins, ground and supply symbols. */
  named: { x: number; y: number; name: string }[];
  pins: XsPin[];
}

const GROUND_NAMES = new Set(["0", "gnd"]);
const OUR_GROUND_NAMES = new Set(["0", "gnd", "vss"]);

/**
 * xschem's nets: a wire joins its two ends, a point on a wire (an end, a pin, a label) joins it,
 * and points with the same name are one net. Returns each pin's net (by `${partId}.${pin}`) and
 * each net's name (the first label on it, `0` for ground, else `net<k>`).
 */
function xschemNets(sheet: XsSheet): { pinNet: Map<string, string>; names: Map<string, string> } {
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    let c = k;
    while (c !== r) {
      const n = parent.get(c)!;
      parent.set(c, r);
      c = n;
    }
    return r;
  };
  const add = (k: string) => {
    if (!parent.has(k)) parent.set(k, k);
    return k;
  };
  const union = (a: string, b: string) => {
    const ra = find(add(a));
    const rb = find(add(b));
    if (ra !== rb) parent.set(ra, rb);
  };
  const pt = (x: number, y: number) => add(`${x},${y}`);
  const onWire = (w: XsSheet["wires"][number], x: number, y: number) => {
    if (x < Math.min(w.x1, w.x2) - 1e-6 || x > Math.max(w.x1, w.x2) + 1e-6) return false;
    if (y < Math.min(w.y1, w.y2) - 1e-6 || y > Math.max(w.y1, w.y2) + 1e-6) return false;
    return Math.abs((w.x2 - w.x1) * (y - w.y1) - (w.y2 - w.y1) * (x - w.x1)) < 1e-6;
  };
  sheet.wires.forEach((w) => union(pt(w.x1, w.y1), pt(w.x2, w.y2)));
  const points: [number, number][] = [
    ...sheet.wires.flatMap((w): [number, number][] => [[w.x1, w.y1], [w.x2, w.y2]]),
    ...sheet.pins.map((p): [number, number] => [p.x, p.y]),
    ...sheet.named.map((n): [number, number] => [n.x, n.y]),
  ];
  for (const [x, y] of points) {
    for (const w of sheet.wires) if (onWire(w, x, y)) union(pt(x, y), pt(w.x1, w.y1));
  }
  const nameKey = (n: string) => (GROUND_NAMES.has(n.toLowerCase()) ? "name:0" : `name:${n}`);
  for (const n of sheet.named) union(pt(n.x, n.y), nameKey(n.name));
  const pinNet = new Map<string, string>();
  for (const p of sheet.pins) {
    const k = `${p.part.id}.${p.pin}`;
    if (p.net) union(k, nameKey(p.net));
    else union(k, pt(p.x, p.y));
  }
  const names = new Map<string, string>();
  // Ground keeps its name on a net that also carries a label (gnd and VSS on one wire).
  for (const k of parent.keys()) if (k.startsWith("name:") && names.get(find(k)) !== "0") names.set(find(k), k.slice(5));
  const taken = new Set(names.values());
  let unnamed = 0;
  const autoName = () => {
    let n = `net${++unnamed}`;
    while (taken.has(n)) n = `net${++unnamed}`;
    return n;
  };
  for (const p of sheet.pins) {
    const root = find(`${p.part.id}.${p.pin}`);
    if (!names.has(root)) names.set(root, autoName());
    pinNet.set(`${p.part.id}.${p.pin}`, root);
  }
  return { pinNet, names };
}

/** Whether the schematic as imported joins its parts' pins exactly as xschem does (same partition of the pins, same names). */
function sameNets(sheet: XsSheet, env: Env): boolean {
  const xs = xschemNets(sheet);
  let conn;
  try {
    conn = connectivity(sheet.cell, env);
  } catch {
    return false;
  }
  const ourToXs = new Map<object, string>();
  const xsToOur = new Map<string, object>();
  for (const p of sheet.pins) {
    const k = `${p.part.id}.${p.pin}`;
    const ours = conn.byPin.get(k);
    const theirs = xs.pinNet.get(k)!;
    if (!ours) return false;
    if ((ourToXs.get(ours) ?? theirs) !== theirs || (xsToOur.get(theirs) ?? ours) !== ours) return false;
    ourToXs.set(ours, theirs);
    xsToOur.set(theirs, ours);
    const name = xs.names.get(theirs)!;
    const named = !/^net\d+$/.test(name);
    // Our ground takes the names a pin or label means ground by (`vss` too).
    if (named && (name === "0" ? !ours.isGround : ours.name.toLowerCase() !== name.toLowerCase() && !(ours.isGround && OUR_GROUND_NAMES.has(name.toLowerCase())))) return false;
  }
  return true;
}

/**
 * The same schematic wired by name: every pin of every part gets a label (or a ground symbol)
 * with its xschem net, and no wires; the parts' places are spread `spread` times apart, so a
 * symbol larger than xschem's does not land its pins on a neighbour's. Used when xschem's
 * drawing cannot be kept with the same nets.
 */
function wireByLabels(sheet: XsSheet, env: Env, at0: Map<string, { x: number; y: number }>, spread: number): void {
  const xs = xschemNets(sheet);
  const cell = sheet.cell;
  cell.wires = [];
  cell.parts = cell.parts
    .filter((p) => p.kind !== "label" && p.kind !== "gnd" && p.kind !== "vdd")
    .map((p) => {
      const o = at0.get(p.id);
      return o ? { ...p, x: snap(o.x * spread), y: snap(o.y * spread) } : p;
    });
  for (const p of sheet.pins) {
    const part = cell.parts.find((q) => q.id === p.part.id);
    const at = part && partPins(part, env).find((q) => q.name.toLowerCase() === p.pin.toLowerCase());
    if (!at) continue;
    const name = xs.names.get(xs.pinNet.get(`${p.part.id}.${p.pin}`)!)!;
    cell.parts.push(
      GROUND_NAMES.has(name.toLowerCase())
        ? { id: uid("p"), kind: "gnd", x: at.x, y: at.y, rot: 0, flip: false, name: "" }
        : { id: uid("p"), kind: "label", x: at.x, y: at.y, rot: 0, flip: false, name },
    );
  }
}

/**
 * Imports one or more xschem `.sch` (and optional `.sym`) files into Latchworks cells.
 * Recognizes PDK devices from `pdk.xschem.devices` (and each device's fixed-size `variants`),
 * ideal passives/sources, ammeters, pins, net labels, wires, `.param`/simulation commands,
 * hierarchical sub-schematics and, given the library's netlist, standard cells.
 *
 * Wires are kept as drawn, with a short wire from where xschem's symbol has each pin to where
 * ours does; when that would not give exactly xschem's nets, the schematic is wired by labels
 * on every pin instead, with a warning. Either way the nets are xschem's.
 */
export function importXschem(files: Record<string, string>, pdk: Pdk, opts: XschemImportOptions = {}): XschemImportResult {
  const warnings: string[] = [];
  const schEntries = Object.entries(files).filter(([k]) => k.toLowerCase().endsWith(".sch"));
  if (schEntries.length === 0) throw new Error("No .sch files found to import.");

  const baseOf = (path: string) => path.replace(/\\/g, "/").split("/").pop()!.replace(/\.(sch|sym)$/i, "");

  // Index PDK xschem symbols -> device id (both exact path and basename), with the fixed sizes of a variant.
  type SymMatch = { dev: PdkDevice; pins?: Record<string, [number, number]>; attrs: string; fixed?: Record<string, number> };
  // Several devices may share one symbol (SKY130's two PNPs are pnp_05v5.sym): each keeps the
  // literal attributes its template writes (`model=pnp_05v5_W3p40L3p40`), which tell them apart.
  const devBySym = new Map<string, SymMatch[]>();
  for (const [devId, map] of Object.entries(pdk.xschem?.devices ?? {})) {
    const dev = pdk.devices.find((d) => d.id === devId);
    if (!dev) continue;
    const entries: [string, Record<string, number> | undefined][] = [[map.symbol, undefined], ...Object.entries(map.variants ?? {})];
    for (const [symbol, fixed] of entries) {
      const m: SymMatch = { dev, pins: map.pins, attrs: map.attrs, ...(fixed ? { fixed } : {}) };
      for (const key of new Set([symbol.toLowerCase(), baseOf(symbol).toLowerCase()])) devBySym.set(key, [...(devBySym.get(key) ?? []), m]);
    }
  }
  /** The device a placed symbol is: of those drawn with it, the one whose template's literal attributes it
   *  matches most, none of them contradicted (an attribute the instance leaves out, a `spiceprefix`, is no
   *  contradiction); else the first. */
  const matchSymbol = (key: string, attrs: Record<string, string>): SymMatch | undefined => {
    const all = devBySym.get(key);
    if (!all || all.length < 2) return all?.[0];
    const lower = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v.trim().toLowerCase()]));
    const literals = (t: string) => [...t.matchAll(/(\w+)=([^\s{}]+)(?=\s|$)/g)].map(([, k, v]) => [k.toLowerCase(), v.toLowerCase()] as const);
    let best: SymMatch | undefined;
    let bestScore = -1;
    for (const m of all) {
      const lits = literals(m.attrs).filter(([k]) => lower.has(k));
      if (lits.some(([k, v]) => lower.get(k) !== v)) continue;
      if (lits.length > bestScore) [best, bestScore] = [m, lits.length];
    }
    return best ?? all[0];
  };

  // First pass: create stub Cell objects so hierarchical blocks can reference child cell ids.
  const cellByBase = new Map<string, Cell>();
  for (const [fname] of schEntries) {
    const name = baseOf(fname);
    cellByBase.set(name.toLowerCase(), { id: uid("c"), name, parts: [], wires: [], sim: defaultSim() });
  }

  const libraries: ExternalSubckt[] = [];
  const tempProject: Project = {
    format: "latchworks.project/0",
    name: "imported",
    pdk: { id: pdk.id, version: pdk.version },
    corner: pdk.simulator.ngspice.defaultCorner,
    cells: [...cellByBase.values()],
    libraries,
  };
  const tempEnv: Env = { pdk, project: tempProject };

  // Pin positions of the symbols given with the schematics (hierarchical blocks, standard cells).
  const symPinMap = new Map<string, Record<string, [number, number]>>();
  for (const [fname, content] of Object.entries(files)) {
    if (fname.toLowerCase().endsWith(".sym")) symPinMap.set(baseOf(fname).toLowerCase(), symbolPins(content));
  }
  const missingSymbols = new Set<string>();

  const sheets: XsSheet[] = [];
  const rawLabelsByCell = new Map<Cell, { x: number; y: number; lab: string; used: boolean }[]>();

  for (const [fname, content] of schEntries) {
    const cell = cellByBase.get(baseOf(fname).toLowerCase())!;
    const { components, wires: xsWires } = parseXschemRecords(content);
    const hasWires = xsWires.length > 0;
    // When importing a label-only xschem export (SCALE=3), divide by 3; for hand-drawn xschem with wires, scale 1:1 snapped to 10.
    const posScale = hasWires ? 1 : 1 / SCALE;
    const toLw = (v: number) => snap(v * posScale);
    const sheet: XsSheet = { cell, wires: xsWires.map((w) => ({ x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2 })), named: [], pins: [] };
    sheets.push(sheet);

    const labels: { x: number; y: number; lab: string; used: boolean }[] = [];
    rawLabelsByCell.set(cell, labels);
    const parts: Part[] = [];
    const wires: Wire[] = xsWires.map((w) => ({ id: uid("w"), x1: toLw(w.x1), y1: toLw(w.y1), x2: toLw(w.x2), y2: toLw(w.y2) }));
    const params: Record<string, string> = {};

    // The analyses a code block names, resolved against the sheet's sources once every part is read.
    const analysisLines: { ac?: FrequencyRange; dc?: DcRange & { second?: DcRange }; noise?: { output: string; reference?: string; input: string } & FrequencyRange } = {};
    // Current-controlled sources with the source they sense, switches with their model, and the sheet's `.model … sw` lines.
    const controlled: { part: Part; vnam: string }[] = [];
    // Each ammeter read as a current probe, with its name on the sheet (what a vnam names).
    const ammeters = new Map<Part, string>();
    const switches: { part: Part; model: string }[] = [];
    const swModels = new Map<string, Record<string, number>>();
    for (const comp of components) {
      const symLow = comp.sym.toLowerCase();
      const symBase = baseOf(comp.sym).toLowerCase();
      const lx = toLw(comp.x);
      const ly = toLw(comp.y);
      const rot = (comp.rot % 4) as 0 | 1 | 2 | 3;
      const flip = comp.flip;
      const name = comp.attrs.name ?? "";
      const pinsAt = (part: Part, map: Record<string, [number, number]>, nets: Record<string, string> = {}) => {
        for (const [pin, [px, py]] of Object.entries(map)) {
          const [x, y] = xsPinWorld(comp.x, comp.y, px, py, rot, flip);
          sheet.pins.push({ part, pin, x, y, ...(nets[pin] ? { net: nets[pin] } : {}) });
        }
      };

      if (symBase === "lab_pin" || symBase === "lab_wire") {
        const lab = (comp.attrs.lab ?? "").trim();
        if (lab) {
          labels.push({ x: comp.x, y: comp.y, lab, used: false });
          sheet.named.push({ x: comp.x, y: comp.y, name: lab });
        }
        continue;
      }
      if (symBase === "gnd") {
        parts.push({ id: uid("p"), kind: "gnd", x: lx, y: ly, rot, flip, name: "" });
        sheet.named.push({ x: comp.x, y: comp.y, name: "0" });
        continue;
      }
      if (symBase === "vdd") {
        parts.push({ id: uid("p"), kind: "vdd", x: lx, y: ly, rot, flip, name: "", supply: pdk.defaultSupply });
        sheet.named.push({ x: comp.x, y: comp.y, name: (comp.attrs.lab ?? "").trim() || supplyNetName(pdk.defaultSupply, pdk) });
        continue;
      }
      if (symBase === "noconn") {
        parts.push({ id: uid("p"), kind: "noconn", x: lx, y: ly, rot, flip, name: "" });
        continue;
      }
      if (symBase === "ipin" || symBase === "opin" || symBase === "iopin") {
        const lab = (comp.attrs.lab ?? name) || "p";
        // A port named as a supply rail is one (so a PMOS bulk on it is on the supply).
        const dir = /^[ad]?(vdd|vcc|vpwr)[a-z0-9_]*$/i.test(lab) ? "power" : symBase === "opin" ? "out" : symBase === "iopin" ? "inout" : "in";
        parts.push({ id: uid("p"), kind: "pin", x: lx, y: ly, rot, flip, name: lab, dir });
        sheet.named.push({ x: comp.x, y: comp.y, name: lab });
        continue;
      }
      // Buttons and titles: nothing to import.
      if (symBase === "launcher" || symBase === "title" || symBase === "title-2" || symBase === "title-3") continue;
      if (symBase === "code" || symBase === "code_shown" || symBase === "ngspice_get_value" || symBase === "simulator_commands" || symBase === "simulator_commands_shown") {
        const code = comp.attrs.value ?? "";
        for (const rawLine of code.split(/\r?\n/)) {
          const line = rawLine.trim();
          // `.tran` on its own, or `tran` inside a .control block.
          const tr = /^\.?tran\s+(\S+)\s+(\S+)/i.exec(line);
          if (tr) {
            const step = parseSpiceNum(tr[1]);
            const stop = parseSpiceNum(tr[2]);
            if (step && stop) {
              cell.sim.tran = true;
              cell.sim.step = step;
              cell.sim.stop = stop;
              // Starting from zero instead of the operating point: an oscillator needs it to start.
              if (/\buic\b/i.test(line)) cell.sim.uic = true;
            }
          }
          // `.op`, `.ac`, `.dc`, `.noise` on their own, or without the dot inside a .control block.
          if (/^\.?op(\s*[;$].*)?$/i.test(line) || /^\.op\b/i.test(line)) cell.sim.op = true;
          const freq = (t: string[]) => {
            const [scale, points, start, stop] = [t[0]?.toLowerCase(), parseSpiceNum(t[1] ?? ""), parseSpiceNum(t[2] ?? ""), parseSpiceNum(t[3] ?? "")];
            return (scale === "dec" || scale === "oct" || scale === "lin") && points && start !== null && stop ? { scale: scale as "dec" | "oct" | "lin", points, start, stop } : null;
          };
          const words = line.replace(/\s*,\s*/g, ",").split(/\s+/);
          const cmd = words[0].toLowerCase().replace(/^\./, "");
          if (cmd === "ac") {
            const f = freq(words.slice(1));
            if (f) analysisLines.ac = f;
          } else if (cmd === "dc" && words.length >= 5) {
            const range = (t: string[]) => {
              const [start, stop, step] = t.slice(1, 4).map((w) => parseSpiceNum(w));
              return t[0] && start !== null && stop !== null && step ? { source: t[0], start, stop, step } : null;
            };
            const first = range(words.slice(1, 5));
            if (first) analysisLines.dc = { ...first, ...(words.length >= 9 && range(words.slice(5, 9)) ? { second: range(words.slice(5, 9))! } : {}) };
          } else if (cmd === "noise" && words.length >= 7) {
            // noise v(out[,ref]) src dec n f1 f2
            const out = /^v\(([^,)]+)(?:,([^)]+))?\)$/i.exec(words[1]);
            const f = freq(words.slice(3));
            if (out && f) analysisLines.noise = { output: out[1], ...(out[2] ? { reference: out[2] } : {}), input: words[2], ...f };
          }
          const sw = /^\.model\s+(\S+)\s+sw\b(.*)$/i.exec(line);
          if (sw) {
            const values: Record<string, number> = {};
            for (const [, k, v] of sw[2].matchAll(/(\w+)\s*=\s*(\S+)/g)) {
              const num = parseSpiceNum(v);
              if (num !== null) values[k.toLowerCase()] = num;
            }
            swModels.set(sw[1].toLowerCase(), values);
          }
          const tm = /^\.temp\s+(\S+)/i.exec(line);
          if (tm) {
            const tv = parseSpiceNum(tm[1]);
            if (tv !== null) cell.sim.temperature = tv;
          }
          const pm = /^\.param\s+(.+)$/i.exec(line);
          if (pm) {
            for (const pair of pm[1].trim().split(/\s+/)) {
              const eq = pair.indexOf("=");
              if (eq > 0) params[pair.slice(0, eq)] = pair.slice(eq + 1);
            }
          }
        }
        continue;
      }
      if (symBase === "vsource" || symBase === "isource") {
        const { wave, ac } = parseXschemSourceValue(comp.attrs.value);
        const part: Part = {
          id: uid("p"),
          kind: symBase,
          x: lx,
          y: ly,
          rot,
          flip,
          name: name || (symBase === "vsource" ? "V1" : "I1"),
          wave,
          ...(ac ? { ac } : {}),
        };
        parts.push(part);
        pinsAt(part, TWO_PIN);
        continue;
      }
      // An ammeter is a current probe: a 0 V source, which our netlist names V<name>, so `Vmeas`
      // is the probe `meas` and i(vmeas) reads its current as in xschem.
      if (symBase === "ammeter") {
        const probe = /^v./i.test(name) ? name.slice(1) : name || "meas";
        const part: Part = { id: uid("p"), kind: "iprobe", x: lx, y: ly, rot, flip, name: probe };
        parts.push(part);
        ammeters.set(part, name);
        pinsAt(part, TWO_PIN);
        continue;
      }
      // xschem's controlled sources, behavioural source, switch and coupling (devices/*.sym).
      if (symBase === "vcvs" || symBase === "vccs") {
        const part: Part = { id: uid("p"), kind: symBase, x: lx, y: ly, rot, flip, name: name || (symBase === "vcvs" ? "E1" : "G1"), gain: parseSpiceNum(comp.attrs.value) ?? 1 };
        parts.push(part);
        pinsAt(part, { p: [0, -30], n: [0, 30], cp: [-40, -20], cn: [-40, 20] });
        continue;
      }
      if (symBase === "ccvs" || symBase === "cccs") {
        // Its control is the current of the 0 V source `vnam` names; the pass below puts that source's nets on cp and cn.
        const part: Part = { id: uid("p"), kind: symBase, x: lx, y: ly, rot, flip, name: name || (symBase === "ccvs" ? "H1" : "F1"), gain: parseSpiceNum(comp.attrs.value) ?? 1 };
        parts.push(part);
        pinsAt(part, TWO_PIN);
        controlled.push({ part, vnam: (comp.attrs.vnam ?? "").trim() });
        continue;
      }
      if (symBase === "bsource") {
        const expr = (comp.attrs.FUNC ?? comp.attrs.func ?? "0").trim().replace(/^'(.*)'$/s, "$1");
        const part: Part = { id: uid("p"), kind: "bsource", x: lx, y: ly, rot, flip, name: name || "B1", behavKind: /^i$/i.test((comp.attrs.VAR ?? comp.attrs.var ?? "V").trim()) ? "current" : "voltage", expr };
        parts.push(part);
        pinsAt(part, TWO_PIN);
        continue;
      }
      if (symBase === "switch_ngspice") {
        const part: Part = { id: uid("p"), kind: "vswitch", x: lx, y: ly, rot, flip, name: name || "S1" };
        parts.push(part);
        pinsAt(part, { p: [0, -30], n: [0, 30], cp: [-40, 0], cn: [-40, 20] });
        switches.push({ part, model: (comp.attrs.model ?? "").trim() });
        continue;
      }
      if (symBase === "k") {
        const attr = (k: string) => Object.entries(comp.attrs).find(([a]) => a.toLowerCase() === k)?.[1]?.trim() ?? "";
        parts.push({ id: uid("p"), kind: "mutual", x: lx, y: ly, rot, flip, name: name || "K1", l1: attr("l1"), l2: attr("l2"), k: parseSpiceNum(attr("k")) ?? 0.7 });
        continue;
      }
      if (symBase === "res" || symBase === "capa" || symBase === "cap" || symBase === "ind") {
        const kind = symBase === "res" ? "res" : symBase === "ind" ? "ind" : "cap";
        const val = parseSpiceNum(comp.attrs.value) ?? PASSIVE_DEFAULT[kind];
        const part: Part = { id: uid("p"), kind, x: lx, y: ly, rot, flip, name: name || kind[0].toUpperCase() + "1", value: val };
        parts.push(part);
        pinsAt(part, TWO_PIN);
        continue;
      }
      const pdkMatch = matchSymbol(symLow, comp.attrs) ?? matchSymbol(symBase, comp.attrs);
      if (pdkMatch) {
        const { dev, pins: xsOverride, attrs: template, fixed } = pdkMatch;
        const devParams: Record<string, number> = {};
        const attrLower: Record<string, string> = {};
        for (const [k, v] of Object.entries(comp.attrs)) attrLower[k.toLowerCase()] = v;
        // The attribute each parameter is written as (`MF={m}`), then its own name, then xschem's `mult`.
        const byAttr = attrParams(template);
        for (const [pk, def] of Object.entries(dev.params)) {
          const written = [...byAttr].filter(([, p]) => p.param === pk).map(([a, p]) => ({ raw: attrLower[a], scale: p.scale })).find((v) => v.raw !== undefined);
          const rawVal = written?.raw ?? attrLower[pk.toLowerCase()] ?? (pk === "m" ? attrLower.mult : undefined);
          let num = parseSpiceNum(rawVal);
          if (num !== null) {
            // The template's own scale (`w={w}e-6`: metres) for a value written at a scale (`2e-6`,
            // `0.7u`); else metres -> µm when the parameter is in µm and the value came with a metric
            // suffix. A plain number (`W=1`) is taken as the parameter's own, as before.
            if (written?.scale && rawVal && /[eE][-+]?\d+|[a-zµ]$/i.test(rawVal.trim())) num = Number((num / written.scale).toPrecision(12));
            else if (def.unit === "um" && rawVal && /[unpf]$/i.test(rawVal.trim())) num *= 1e6;
            devParams[pk] = num;
          } else {
            devParams[pk] = def.default;
          }
        }
        Object.assign(devParams, fixed);
        const nets: Record<string, string> = {};
        for (const [attr, pin] of attrNetPins(template)) if (attrLower[attr]) nets[pin] = attrLower[attr];
        const part: Part = { id: uid("p"), kind: "device", device: dev.id, x: lx, y: ly, rot, flip, name: name || "M1", params: devParams };
        parts.push(part);
        const xsMap = xsPins(dev, xsOverride, pdk, comp.sym);
        for (const pin of Object.keys(nets)) if (!xsMap[pin]) xsMap[pin] = [0, 0];
        pinsAt(part, xsMap, nets);
        continue;
      }
      const childCell = cellByBase.get(symBase);
      if (childCell && childCell !== cell) {
        const part: Part = { id: uid("p"), kind: "block", cell: childCell.id, x: lx, y: ly, rot, flip, name: name || "X1" };
        // `spice_sym_def` puts a netlist of its own in place of the cell's schematic for this
        // instance (an author's extraction, `.include ../mag/osc.sim.spice`): a view of the cell,
        // chosen by this block.
        const def = comp.attrs.spice_sym_def;
        if (def) {
          const view = symDefView(def, comp.attrs.schematic, files);
          if (view) {
            const views = (childCell.views ??= []);
            const old = views.find((v) => v.code === view.code);
            if (!old) views.push(view);
            part.view = (old ?? view).id;
          } else warnings.push(`${cell.name}: ${name || "a block"} netlists ${symBase} from its own text (spice_sym_def) that the import cannot read, so it runs ${symBase}'s schematic. Give the included file with the schematics, or add it as a view of ${symBase}.`);
        }
        parts.push(part);
        const symPins = symPinMap.get(symBase);
        if (symPins) pinsAt(part, symPins);
        else missingSymbols.add(`${baseOf(comp.sym)}.sym`);
        continue;
      }
      // A standard cell: `<prefix><cell>` in the library's netlist, its supplies given as attributes (VGND=VSS).
      const prefix = comp.attrs.prefix;
      const sub = prefix !== undefined && opts.stdCellNetlist ? spiceSubckt(opts.stdCellNetlist, `${prefix}${baseOf(comp.sym)}`) : null;
      if (sub) {
        const subName = `${prefix}${baseOf(comp.sym)}`;
        let lib = libraries.find((l) => l.name.toLowerCase() === subName.toLowerCase());
        if (!lib) {
          lib = { id: uid("lib"), name: subName, ports: sub.ports, raw: sub.raw, source: opts.stdCellSource ?? "standard cells" };
          libraries.push(lib);
        }
        const part: Part = { id: uid("p"), kind: "extsubckt", subcktId: lib.id, x: lx, y: ly, rot, flip, name: name || "x1" };
        parts.push(part);
        const symPins = symPinMap.get(symBase);
        const nets: Record<string, string> = {};
        const map: Record<string, [number, number]> = {};
        for (const port of sub.ports) {
          const attr = Object.entries(comp.attrs).find(([k]) => k.toLowerCase() === port.toLowerCase());
          if (attr) {
            nets[port] = attr[1];
            map[port] = [0, 0];
          } else {
            const at = symPins?.[port] ?? Object.entries(symPins ?? {}).find(([k]) => k.toLowerCase() === port.toLowerCase())?.[1];
            if (at) map[port] = at;
          }
        }
        if (!symPins) missingSymbols.add(comp.sym);
        pinsAt(part, map, nets);
        continue;
      }
      if (prefix !== undefined && !opts.stdCellNetlist) {
        warnings.push(`${cell.name}: skipped standard cell ${name || "unnamed"} (${comp.sym}): import with the package's standard-cell netlist to keep it.`);
        continue;
      }
      warnings.push(`${cell.name}: skipped unrecognized xschem symbol "${comp.sym}" (${name || "unnamed"})`);
    }

    for (const { part, model } of switches) {
      const m = swModels.get(model.toLowerCase());
      if (!m) {
        warnings.push(`${cell.name}: switch ${part.name} names the model ${model || "(none)"}, which no .model line on the sheet gives; it uses the default threshold and resistances.`);
        continue;
      }
      if (m.vt !== undefined) part.vt = m.vt;
      if (m.vh !== undefined) part.vh = m.vh;
      if (m.ron !== undefined) part.ron = m.ron;
      if (m.roff !== undefined) part.roff = m.roff;
    }
    // A current-controlled source senses the current of a 0 V source (an ammeter, read as a probe):
    // ours carries that source between its cp and cn pins, so the probe's nets go onto them.
    const sensed = new Map<Part, Part>();
    for (const { part, vnam } of controlled) {
      const sense = vnam ? [...ammeters].find(([, n]) => n.toLowerCase() === vnam.toLowerCase())?.[0] : undefined;
      if (!sense) {
        warnings.push(`${cell.name}: ${part.name} senses the current of ${vnam || "(none)"}, which is not a 0 V source (ammeter) on the sheet; wire its cp and cn pins across the current to sense.`);
        continue;
      }
      if (sensed.has(sense)) {
        // Ours carries its sensing source inside; two sources in series would each carry the current, but the sheet's one ammeter cannot be both.
        warnings.push(`${cell.name}: ${part.name} senses ${vnam}, which ${sensed.get(sense)!.name} already senses; its cp and cn are left open. Put a 0 V source of its own in series with the current and name it in vnam.`);
        continue;
      }
      sensed.set(sense, part);
      parts.splice(parts.indexOf(sense), 1);
      for (const p of sheet.pins) {
        if (p.part !== sense) continue;
        p.part = part;
        p.pin = p.pin === "p" ? "cp" : "cn";
      }
    }
    cell.parts = parts;
    cell.wires = wires;
    if (Object.keys(params).length) cell.params = params;
    // A source as the sheet names it (SPICE is case-blind), or the temperature.
    const sourceName = (n: string) => (n.toLowerCase() === "temp" ? "temp" : parts.find((q) => isSource(q.kind) && q.name.toLowerCase() === n.toLowerCase())?.name ?? n);
    if (analysisLines.ac) cell.sim.ac = { on: true, input: defaultAcInput(cell) ?? "", ...analysisLines.ac };
    if (analysisLines.dc) {
      const { second, ...first } = analysisLines.dc;
      cell.sim.dc = { on: true, ...first, source: sourceName(first.source), ...(second ? { second: { on: true, ...second, source: sourceName(second.source) } } : {}) };
    }
    if (analysisLines.noise) cell.sim.noise = { on: true, ...analysisLines.noise, input: sourceName(analysisLines.noise.input) };

    // A net named as our ground (`vss`) that xschem keeps apart from its ground (a 0 V source
    // between them, or no ground on the sheet at all, as in a block whose VSS is a port): a port
    // keeps its name as a ground pin of its own; labels get another name.
    const xs = xschemNets(sheet);
    const ground = sheet.named.find((n) => GROUND_NAMES.has(n.name.toLowerCase()));
    const groundRoot = ground && [...xs.names].find(([, n]) => n === "0")?.[0];
    for (const alias of new Set(sheet.named.map((n) => n.name).filter((n) => OUR_GROUND_NAMES.has(n.toLowerCase()) && !GROUND_NAMES.has(n.toLowerCase())))) {
      const root = [...xs.names].find(([, n]) => n === alias)?.[0];
      if (!root || (ground && root === groundRoot)) continue;
      const port = parts.find((p) => p.kind === "pin" && p.name === alias);
      if (port) {
        port.dir = "ground";
        continue;
      }
      const renamed = `${alias}_net`;
      for (const n of sheet.named) if (n.name === alias) n.name = renamed;
      for (const l of labels) if (l.lab === alias) l.lab = renamed;
      for (const p of sheet.pins) if (p.net === alias) p.net = renamed;
      warnings.push(`${cell.name}: net ${alias} renamed ${renamed}: here a net named ${alias} is ground, and xschem keeps this one apart from ground.`);
    }
  }
  for (const sym of missingSymbols) warnings.push(`Add ${sym} to the import: without it, its pins' wires are not connected.`);

  // Third pass: labels sitting on a part's xschem pin go onto that part's own pin.
  for (const sheet of sheets) {
    const labels = rawLabelsByCell.get(sheet.cell) ?? [];
    for (const p of sheet.pins) {
      const at = partPins(p.part, tempEnv).find((q) => q.name.toLowerCase() === p.pin.toLowerCase());
      if (!at) continue;
      if (p.net) {
        sheet.cell.parts.push(
          GROUND_NAMES.has(p.net.toLowerCase())
            ? { id: uid("p"), kind: "gnd", x: at.x, y: at.y, rot: 0, flip: false, name: "" }
            : { id: uid("p"), kind: "label", x: at.x, y: at.y, rot: 0, flip: false, name: p.net },
        );
        continue;
      }
      const hit = labels.find((l) => Math.hypot(l.x - p.x, l.y - p.y) <= 6);
      if (!hit) continue;
      hit.used = true;
      if (GROUND_NAMES.has(hit.lab.toLowerCase())) {
        sheet.cell.parts.push({ id: uid("p"), kind: "gnd", x: at.x, y: at.y, rot: 0, flip: false, name: "" });
      } else {
        sheet.cell.parts.push({ id: uid("p"), kind: "label", x: at.x, y: at.y, rot: 0, flip: false, name: hit.lab });
      }
    }
  }
  // Any remaining standalone labels (e.g. attached to drawn wires) keep their scaled positions.
  for (const [cell, labels] of rawLabelsByCell.entries()) {
    const posScale = cell.wires.length > 0 ? 1 : 1 / SCALE;
    for (const l of labels) {
      if (l.used) continue;
      cell.parts.push({ id: uid("p"), kind: "label", x: snap(l.x * posScale), y: snap(l.y * posScale), rot: 0, flip: false, name: l.lab });
    }
  }

  // Fourth pass: where xschem's symbol has a pin somewhere else than ours, a wire joins the two;
  // none where nothing is left at xschem's point (its label moved onto our pin), and a drawn wire
  // that ends there and already runs over our pin is cut back to it (no tip past the pin).
  for (const sheet of sheets) {
    if (sheet.wires.length === 0) continue;
    const drawn = [...sheet.cell.wires];
    const on = (w: Wire, x: number, y: number) =>
      (w.x1 === w.x2 && x === w.x1 && y >= Math.min(w.y1, w.y2) && y <= Math.max(w.y1, w.y2)) || (w.y1 === w.y2 && y === w.y1 && x >= Math.min(w.x1, w.x2) && x <= Math.max(w.x1, w.x2));
    const marks = sheet.cell.parts.filter((q) => q.kind === "label" || q.kind === "gnd" || q.kind === "vdd" || q.kind === "pin");
    const pinsAt = sheet.cell.parts.filter((q) => isElectrical(q.kind)).flatMap((q) => partPins(q, tempEnv).map((pp) => ({ part: q.id, name: pp.name, x: pp.x, y: pp.y })));
    for (const p of sheet.pins) {
      if (p.net) continue;
      const at = partPins(p.part, tempEnv).find((q) => q.name.toLowerCase() === p.pin.toLowerCase());
      if (!at) continue;
      const from = { x: snap(p.x), y: snap(p.y) };
      if (from.x === at.x && from.y === at.y) continue;
      const wiresThere = drawn.filter((w) => on(w, from.x, from.y));
      // Another xschem pin abutting this one there joins it with no wire or label.
      const others =
        marks.some((q) => q.x === from.x && q.y === from.y) ||
        pinsAt.some((q) => q.x === from.x && q.y === from.y && !(q.part === p.part.id && q.name === at.name)) ||
        sheet.pins.some((q) => q !== p && !q.net && snap(q.x) === from.x && snap(q.y) === from.y);
      if (!wiresThere.length && !others) continue;
      const lone = wiresThere.length === 1 && !others ? wiresThere[0] : undefined;
      // A lone wire from xschem's point that runs over our pin is cut back towards it: to our pin, or
      // to the junction nearest xschem's point when something joins the part the cut would take off
      // (another wire ending on it, a label or mark, a pin of either drawing), so no tip is left.
      if (lone && on(lone, at.x, at.y) && ((lone.x1 === from.x && lone.y1 === from.y) || (lone.x2 === from.x && lone.y2 === from.y))) {
        const vertical = from.x === at.x;
        const onCut = (x: number, y: number) =>
          !(x === from.x && y === from.y) && (vertical ? x === at.x && y >= Math.min(from.y, at.y) && y <= Math.max(from.y, at.y) : y === at.y && x >= Math.min(from.x, at.x) && x <= Math.max(from.x, at.x));
        const occupied = [
          ...drawn.filter((w) => w !== lone).flatMap((w) => [{ x: w.x1, y: w.y1 }, { x: w.x2, y: w.y2 }]),
          ...marks.map((q) => ({ x: q.x, y: q.y })),
          ...pinsAt.filter((q) => !(q.part === p.part.id && q.name === at.name)).map((q) => ({ x: q.x, y: q.y })),
          ...sheet.pins.filter((q) => q !== p && !q.net).map((q) => ({ x: snap(q.x), y: snap(q.y) })),
        ].filter((q) => onCut(q.x, q.y));
        const dist = (q: { x: number; y: number }) => Math.abs(q.x - from.x) + Math.abs(q.y - from.y);
        const to = occupied.reduce((best, q) => (dist(q) < dist(best) ? q : best), at);
        if (lone.x1 === from.x && lone.y1 === from.y) Object.assign(lone, { x1: to.x, y1: to.y });
        else Object.assign(lone, { x2: to.x, y2: to.y });
        if (lone.x1 === lone.x2 && lone.y1 === lone.y2) {
          sheet.cell.wires = sheet.cell.wires.filter((w) => w !== lone);
          drawn.splice(drawn.indexOf(lone), 1);
        }
        continue;
      }
      const corner = { x: at.x, y: from.y };
      for (const [a, b] of [[from, corner], [corner, at]] as const) {
        if (a.x !== b.x || a.y !== b.y) sheet.cell.wires.push({ id: uid("w"), x1: a.x, y1: a.y, x2: b.x, y2: b.y });
      }
    }
  }

  const shouldBeautify = opts.beautify ?? true;
  for (const sheet of sheets) {
    const at0 = new Map(sheet.cell.parts.map((p) => [p.id, { x: p.x, y: p.y }]));
    if (shouldBeautify) Object.assign(sheet.cell, beautifySchematic(sheet.cell, { env: tempEnv }));
    // The nets must be xschem's: a drawing that does not give them is wired by labels instead,
    // the parts spread further apart until no pin lands on another net's.
    if (sheet.pins.length === 0 || sameNets(sheet, tempEnv)) continue;
    const drawn = { parts: sheet.cell.parts, wires: sheet.cell.wires };
    const spread = [1, 2, 3, 4].find((k) => {
      Object.assign(sheet.cell, drawn);
      wireByLabels(sheet, tempEnv, at0, k);
      return sameNets(sheet, tempEnv);
    });
    if (spread) warnings.push(`${sheet.cell.name}: wired by net labels on every pin, since xschem's drawing does not fit this tool's symbols with the same nets.`);
    else {
      Object.assign(sheet.cell, drawn);
      warnings.push(`${sheet.cell.name}: its nets differ from xschem's; check its wiring before simulating.`);
    }
  }
  return { cells: [...cellByBase.values()], libraries, warnings };
}

/** Alias for `importXschem` (with auto-beautify enabled by default). */
export const importXschemSchematic = importXschem;
