// Export to xschem (.sch / .sym) so work can continue in the standard open-source flow.
//
// Connections are exported by name: every pin gets a net label instead of drawn wires.
// xschem's symbols have different pin positions from ours, so this is the form that is
// guaranteed to netlist identically; it is not meant to look like the original drawing.

import { evalExpr, fmt } from "../../../core/expr.ts";
import { resolveValue } from "../../../core/netlist.ts";
import { sweepValues, toAnalyses } from "./analyses.ts";
import { connectivity } from "./connectivity.ts";
import { usedCells } from "./circuit.ts";
import type { PdkDevice } from "../../../core/pdk.ts";
import { cellPorts, localPins, PASSIVE_DEFAULT, supplyNetName, type Env } from "./symbols.ts";
import { isPassive, isSource, type Cell, type Part, type Wave } from "./types.ts";

const HEADER = "v {xschem version=3.4.5 file_version=1.2}\nG {}\nK {}\nV {}\nS {}\nE {}\n";
const SCALE = 3;

/** Where xschem symbols usually put each pin role, unrotated. A PDK package overrides this per device. */
const XS_ROLE: Record<PdkDevice["kind"], Record<string, [number, number]>> = {
  nmos: { drain: [20, -30], gate: [-20, 0], source: [20, 30], bulk: [20, 0] },
  pmos: { drain: [20, 30], gate: [-20, 0], source: [20, -30], bulk: [20, 0] },
  resistor: { plus: [0, -30], minus: [0, 30] },
  capacitor: { plus: [0, -30], minus: [0, 30] },
  diode: { anode: [0, -30], cathode: [0, 30] },
  npn: { collector: [20, -30], base: [-20, 0], emitter: [20, 30], substrate: [20, 0] },
  pnp: { collector: [20, 30], base: [-20, 0], emitter: [20, -30] },
};
const TWO_PIN: Record<string, [number, number]> = { p: [0, -30], n: [0, 30] };
/** xschem's own symbols for the ideal parts. */
const XS_IDEAL = { vsource: "vsource", isource: "isource", res: "res", cap: "capa", ind: "ind" } as const;

function xsPins(dev: PdkDevice, override?: Record<string, [number, number]>): Record<string, [number, number]> {
  if (override) return override;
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

/** Names of the parts that the export leaves out because the PDK's xschem library has no symbol for them. */
export function xschemSkipped(top: Cell, env: Env): string[] {
  const out: string[] = [];
  for (const cell of [...usedCells(top, env), top]) {
    for (const part of cell.parts) {
      if (part.kind === "device" && !env.pdk.xschem?.devices[part.device ?? ""]) out.push(`${part.name} (${env.pdk.devices.find((d) => d.id === part.device)?.label ?? part.device})`);
    }
  }
  return out;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Name of a source in xschem's netlist: a drawn source keeps its name, an automatic supply is Vsupply_<key>. */
const xsSource = (name: string) => (name === "temp" ? "temp" : name.startsWith("supply_") ? `Vsupply_${name.slice("supply_".length)}` : name);

/**
 * The simulation commands of a cell as they go into the exported schematic: every enabled
 * analysis, the temperature and simulator options, and a loop for a sweep of the
 * temperature or of a source. `notExported` lists, in plain words, what xschem's flow has
 * no equivalent for.
 */
export function xschemAnalyses(cell: Cell, env: Env): { lines: string[]; notExported: string[] } {
  const sim = cell.sim;
  const { analyses, options } = toAnalyses(sim);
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
    else if (a.type === "tran") lines.push(`.tran ${fmt(a.step)} ${fmt(a.stop)}${a.maxStep ? ` 0 ${fmt(a.maxStep)}` : ""}`);
    else if (a.type === "dc") lines.push(`.dc ${range(a)}${a.second ? ` ${range(a.second)}` : ""}`);
    else if (a.type === "ac") lines.push(`.ac ${frequency(a)}`);
    else if (a.type === "noise") lines.push(`.noise v(${net(a.output)}) ${xsSource(a.input)} ${frequency(a)}`);
  }
  if (sim.sweep?.on) {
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
      for (const [pin, [px, py]] of Object.entries(xsPins(dev, map.pins))) label(x + px, y + py, netOf(part, pin));
    } else if (isSource(part.kind) && top) {
      // The source the AC or noise analysis is driven from gets the small-signal stimulus, as in the editor.
      const value = sourceValue(part.wave ?? { type: "dc", v: 0 }, part.ac ?? (part.name === acInput ? { mag: 1, phase: 0 } : undefined), env);
      const sym = XS_IDEAL[part.kind as "vsource" | "isource"];
      out.push(`C {devices/${sym}.sym} ${x} ${y} 0 0 {name=${part.name} value=${value}${part.kind === "vsource" ? " savecurrent=false" : ""}}`);
      for (const [pin, [px, py]] of Object.entries(TWO_PIN)) label(x + px, y + py, netOf(part, pin));
    } else if (isPassive(part.kind)) {
      const kind = part.kind as "res" | "cap" | "ind";
      out.push(`C {devices/${XS_IDEAL[kind]}.sym} ${x} ${y} 0 0 {name=${part.name} value=${fmt(part.value ?? PASSIVE_DEFAULT[kind])} m=1}`);
      for (const [pin, [px, py]] of Object.entries(TWO_PIN)) label(x + px, y + py, netOf(part, pin));
    } else if (part.kind === "pin" && part.name) {
      out.push(`C {devices/${part.dir === "out" ? "opin" : "ipin"}.sym} ${x} ${y} 0 0 {name=p${++n} lab=${part.name}}`);
    } else if (part.kind === "block") {
      const child = project.cells.find((c) => c.id === part.cell);
      if (!child) continue;
      out.push(`C {${child.name}.sym} ${x} ${y} 0 0 {name=${part.name.toLowerCase()}}`);
      for (const p of localPins({ ...part, rot: 0, flip: false }, env)) label(x + p.x, y + p.y, netOf(part, p.name));
    }
  }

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
