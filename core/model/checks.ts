// Live design checks. Rules and limits come from the PDK package; every issue says how to fix it.

import { expandBusExpr, parseIteratedName, sliceBusForInstance } from "../bus.ts";
import { evalExpr } from "../expr.ts";
import { chipScope } from "../chip-parts.ts";
import { resolveValue, type Instance } from "../netlist.ts";
import { isMos, ratedVoltage, type PdkDevice } from "../pdk.ts";
import { lvsOptionClash, offParamStep, paramValueProblem, sizePairProblem, withheldValueWarning } from "../device-offer.ts";
import { evalParamExpr } from "../subckt.ts";
import { parseVerilog } from "../verilog.ts";
import { eng } from "../format.ts";
import { sparamModel } from "./sparam.ts";
import { connectivity, type Connectivity, type Net } from "./connectivity.ts";
import { cellDesignVars, usedCells } from "./circuit.ts";
import { extractedViewStale, resolveBlockView } from "./cell-views.ts";
import { configuredForRun } from "./view-config.ts";
import { cellPorts, DEFAULT_VERILOG, partPins, supplyNetName, type Env } from "./symbols.ts";
import { isControlled, isElectrical, isPassive, isSource, type Cell, type Part, type Wave } from "./types.ts";
import { cellWithEvaluatedLiterals } from "./expr-literals.ts";

export interface Issue {
  id: string;
  severity: "error" | "warning";
  title: string;
  fix: string;
  parts: string[];
  wires: string[];
  at: { x: number; y: number } | null;
  /** A warning that still has to be fixed before this drawing can be simulated by itself. */
  stopsSimulation?: boolean;
  /** A change the app can make for the user. */
  autofix?: { label: string; place: Pick<Part, "kind" | "x" | "y" | "supply"> };
}

const PIN_WORD: Record<string, string> = { d: "drain", g: "gate", s: "source", b: "bulk", p: "plus", n: "minus" };

function pinWord(part: Part, pin: string, dev?: PdkDevice): string {
  if (dev) return dev.pins.find((p) => p.name === pin)?.role ?? pin;
  if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") return pin === "p" ? "top end" : "bottom end";
  if (part.kind === "device" || isSource(part.kind)) return PIN_WORD[pin] ?? pin;
  return `"${pin}"`;
}

/** The highest level a source reaches, in its own unit. */
function wavePeak(w: Wave, resolve: (v: number | { supply: string }) => number): number {
  switch (w.type) {
    case "dc":
      return resolve(w.v);
    case "pulse":
      return Math.max(resolve(w.v1), resolve(w.v2));
    case "sine":
      return resolve(w.offset) + Math.abs(w.amplitude);
    case "pwl":
      return Math.max(0, ...w.points.map((p) => p[1]));
  }
}

const what = (dev: PdkDevice) => (isMos(dev) || dev.kind === "npn" || dev.kind === "pnp" ? "transistor" : dev.kind);

/** The part kinds the flat layout generator draws or treats as laid out elsewhere (blocks). */
const instanceOf = (p: Part): Instance => {
  const base = { id: p.name, conn: {} };
  if (p.kind === "device" || p.kind === "block" || p.kind === "extsubckt") return { ...base, device: p.device ?? p.kind } as Instance;
  if (p.kind === "vsource" || p.kind === "isource") return { ...base, source: p.kind === "vsource" ? "voltage" : "current" } as Instance;
  if (p.kind === "port") return { ...base, port: 1, z0: 50 } as Instance;
  if (p.kind === "iprobe") return { ...base, probe: true } as Instance;
  if (isPassive(p.kind)) return { ...base, passive: p.kind === "res" ? "r" : p.kind === "cap" ? "c" : "l", value: 0 } as Instance;
  if (p.kind === "opamp") return { ...base, opamp: true, gain: 1, gbw: 1 } as Instance;
  return { ...base, behavioral: "voltage", expr: "0" } as Instance;
};

/**
 * Parts with no PDK device that sit inside the cell, among its transistors (core/chip-parts.ts
 * decides: sources, probes, loads on pins and parts marked off chip are the testbench).
 */
function idealChipParts(cell: Cell, conn: Connectivity): Part[] {
  const electrical = cell.parts.filter((p) => isElectrical(p.kind));
  if (!electrical.some((p) => p.kind === "device") || !electrical.some((p) => p.kind !== "device" && p.kind !== "block" && p.kind !== "extsubckt")) return [];
  const netName = (n: Net) => (n.isGround ? "0" : n.name);
  const nets = [...new Set(conn.byPin.values())];
  const instances = electrical.map((p) => instanceOf(p) as Instance & { conn: Record<string, string> });
  const byId = new Map(electrical.map((p, i) => [p.id, instances[i]]));
  for (const net of nets)
    for (const x of net.pins) {
      const inst = byId.get(x.part.id);
      if (inst) inst.conn[x.pin] = netName(net);
    }
  const scope = chipScope({
    format: "latchworks.circuit/0",
    name: cell.name,
    ground: "0",
    globals: nets.filter((n) => n.supply !== null).map(netName),
    ports: nets.filter((n) => n.pins.some((x) => x.part.kind === "pin")).map(netName),
    offChip: electrical.filter((p) => p.offChip).map((p) => p.name),
    instances,
    analyses: [],
  });
  const ids = new Set(scope.chip.map((c) => c.id));
  return electrical.filter((p) => ids.has(p.name));
}

/**
 * A width past the device's widest instance, as copies in parallel of the same total width: the way
 * to more width a package with a multiplier offers.
 */
function widerInParallel(dev: PdkDevice, w: number, m: number): string {
  const def = dev.params.w, mDef = dev.params.m;
  if (!def?.max || def.choices?.length || !mDef || !(w > def.max)) return "";
  const copies = Math.ceil(w / def.max - 1e-9);
  const step = def.step && def.step > 0 ? def.step : 0.01;
  const each = Math.floor(w / copies / step + 1e-9) * step;
  const total = copies * (Number.isFinite(m) && m > 0 ? m : 1);
  if (mDef.max !== undefined && total > mDef.max) return "";
  return ` For that width, put copies in parallel: w = ${Number(each.toPrecision(6))} ${def.unit} with m = ${total}.`;
}

export function runChecks(drawn: Cell, env: Env, conn: Connectivity = connectivity(drawn, env)): Issue[] {
  // Checks read the numbers stored beside expressions (a DC level, a size): bring them up to date
  // first, so a draft edited by variables is checked at the values it simulates with.
  const cell = cellWithEvaluatedLiterals(drawn, env.project.params);
  const { pdk } = env;
  const issues: Issue[] = [];
  const push = (i: Omit<Issue, "wires" | "at"> & Partial<Pick<Issue, "wires" | "at">>) => {
    const first = cell.parts.find((p) => p.id === i.parts[0]);
    issues.push({ wires: [], at: first ? { x: first.x, y: first.y } : null, ...i });
  };
  const electrical = cell.parts.filter((p) => isElectrical(p.kind));
  const deviceOf = (part: Part) => (part.kind === "device" ? pdk.devices.find((d) => d.id === part.device) : undefined);
  const roleOf = (part: Part, pin: string) => deviceOf(part)?.pins.find((x) => x.name === pin)?.role;
  if (cell.parts.length === 0) return issues;

  // Missing ground (unless the cell declares an explicit ground pin as a subcircuit port).
  const hasGroundPin = cell.parts.some((p) => p.kind === "pin" && p.dir === "ground");
  // A block with pins and nothing that drives it (an inductor or a filter between two pins) takes
  // its reference from the cell that places it.
  const passiveBlock = cell.parts.some((p) => p.kind === "pin") && !cell.parts.some((p) => p.kind === "vsource" || p.kind === "isource" || p.kind === "port" || p.kind === "vdd");
  if (electrical.length > 0 && !conn.nets.some((n) => n.isGround) && !hasGroundPin && !passiveBlock) {
    push({
      id: "no-ground",
      severity: "error",
      title: "There is no ground",
      fix: "Add a ground symbol (press G) or an explicit ground pin. The simulator needs a 0 V reference.",
      parts: [],
    });
  }

  // Shorts and naming clashes.
  for (const net of conn.nets) {
    if (net.clashes.length === 0) continue;
    const supplyNames = new Set(Object.keys(pdk.supplies).map((k) => supplyNetName(k, pdk)));
    const all = [net.name, ...net.clashes];
    const short = all.filter((n) => n === "0" || supplyNames.has(n)).length > 1;
    const show = (n: string) => (n === "0" ? "ground" : n.toUpperCase());
    push({
      id: `clash-${net.name}`,
      severity: short ? "error" : "warning",
      title: short ? `${all.map(show).join(" and ")} are shorted together` : `One net has several names: ${all.map(show).join(", ")}`,
      fix: short ? "Remove the wire that connects them, or delete one of the symbols." : "Rename the pins or labels so the net has one name.",
      parts: net.pins.filter((p) => ["gnd", "vdd", "pin", "label"].includes(p.part.kind)).map((p) => p.part.id),
      wires: net.wires,
    });
  }

  // What can set the voltage of a net.
  const drives = (net: Net) =>
    net.isGround ||
    net.supply !== null ||
    net.pins.some((p) => {
      if (
        isSource(p.part.kind) ||
        isControlled(p.part.kind) ||
        p.part.kind === "res" ||
        p.part.kind === "ind" ||
        p.part.kind === "bsource" ||
        p.part.kind === "vswitch" ||
        p.part.kind === "iprobe" ||
        p.part.kind === "port" ||
        p.part.kind === "opamp" ||
        p.part.kind === "tline" ||
        p.part.kind === "balun" ||
        p.part.kind === "sparam" ||
        p.part.kind === "verilog" ||
        p.part.kind === "extsubckt" ||
        p.part.kind === "block" ||
        (p.part.kind === "pin" && (p.part.dir === "power" || p.part.dir === "ground" || p.part.dir === "inout"))
      ) return true;
      if (p.part.kind !== "device") return false;
      // Gates, bulks and capacitor plates pass no steady current, so they cannot hold a net at a voltage.
      const role = roleOf(p.part, p.pin);
      return role !== undefined && role !== "gate" && role !== "bulk" && role !== "substrate" && deviceOf(p.part)?.kind !== "capacitor";
    });

  // Floating pins, and bulks on the wrong net.
  // What the bulk check asks of a rail, once per net: every bulk on a sheet sits on one of a few
  // rails, so scanning the rail's pins for each bulk would grow with the square of the sheet.
  const railFacts = new Map<Net, { powerPin: boolean; groundPin: boolean; pinned: boolean; drivenRail: boolean }>();
  const railOf = (net: Net) => {
    let f = railFacts.get(net);
    if (!f) {
      f = {
        powerPin: net.pins.some((p) => p.part.kind === "pin" && p.part.dir === "power"),
        groundPin: net.pins.some((p) => p.part.kind === "pin" && p.part.dir === "ground"),
        pinned: net.pins.some((p) => p.part.kind === "pin"),
        // A rail a DC voltage source drives against ground (a testbench's own supply) is a supply too.
        drivenRail: net.pins.some((p) => p.part.kind === "vsource" && (p.part.wave?.type ?? "dc") === "dc" && partPins(p.part, env).some((q) => q.name !== p.pin && conn.byPin.get(`${p.part.id}.${q.name}`)?.isGround)),
      };
      railFacts.set(net, f);
    }
    return f;
  };
  for (const part of electrical) {
    const dev = part.kind === "device" ? pdk.devices.find((d) => d.id === part.device) : undefined;
    if (part.kind === "device" && !dev) {
      push({
        id: `nodev-${part.id}`,
        severity: "error",
        title: `${part.name} is a device that ${pdk.manifest.name} does not have`,
        fix: "Delete it and place one from the parts list.",
        parts: [part.id],
      });
      continue;
    }
    for (const pin of partPins(part, env)) {
      const net = conn.byPin.get(`${part.id}.${pin.name}`)!;
      if (net.noConnect) continue;
      const alone = net.pins.length === 1 && net.wires.length === 0;
      const role = dev?.pins.find((p) => p.name === pin.name)?.role;
      const rule = role === "bulk" && dev && isMos(dev) ? pdk.rules.bulk[dev.kind] : undefined;
      const wantGround = rule?.mustConnectTo === "ground";
      if (alone || (net.pins.length === 1 && net.wires.length > 0)) {
        push({
          id: `float-${part.id}-${pin.name}`,
          severity: "error",
          title: alone ? `The ${pinWord(part, pin.name, dev)} of ${part.name} is not connected` : `The ${pinWord(part, pin.name, dev)} of ${part.name} is wired to nothing else`,
          fix: rule ? rule.fix : alone ? "Draw a wire from this pin (press W), place a no-connect marker, or delete the part." : "Extend its wire to another pin, or name the wire with a label (press L) to probe it.",
          parts: [part.id],
          at: { x: pin.x, y: pin.y },
          autofix: rule && alone
            ? { label: wantGround ? "Connect to ground" : "Connect to VDD", place: { kind: wantGround ? "gnd" : "vdd", x: pin.x, y: pin.y, supply: wantGround ? undefined : dev!.supply } }
            : undefined,
        });
        continue;
      }
      if (rule) {
        const rail = railOf(net);
        const hasPowerPin = wantGround ? rail.groundPin : rail.powerPin;
        const drivenRail = rail.drivenRail;
        const ok = wantGround ? net.isGround || hasPowerPin : net.supply !== null || hasPowerPin || drivenRail;
        const onOwn = (role: string) => {
          const name = dev?.pins.find((p) => p.role === role)?.name;
          return !!name && conn.byPin.get(`${part.id}.${name}`) === net;
        };
        const pinned = rail.pinned;
        // A well on an inner node that is the device's own source or drain follows that node on
        // purpose (a bootstrapped switch's boosted plate, a level shifter): the block owns it, and
        // the lint's junction rules watch it forward-biasing at the operating point and in a transient.
        // A well on ground is never that, whatever else is on ground.
        const ownWell = !wantGround && !net.isGround && !pinned && (onOwn("source") || onOwn("drain"));
        if (!ok && !ownWell) {
          // A bulk on its own source is a well on a rail of the block's own (a reference or a
          // second supply): a power pin on that net says so, and the check then accepts it.
          const onSource = !wantGround && !net.isGround && onOwn("source");
          push({
            id: `bulk-${part.id}`,
            severity: "warning",
            title: `The bulk of ${part.name} is on ${net.isGround ? "ground" : net.name.toUpperCase()}, not on ${wantGround ? "ground" : "the supply"}`,
            fix: onSource && pinned
              ? `If ${net.name.toUpperCase()} is a supply rail of this block, make its pin a power pin (dir "power"). Otherwise: ${rule.fix}`
              : rule.fix,
            parts: [part.id],
            at: { x: pin.x, y: pin.y },
          });
        }
      }
    }
  }

  // Nets that only reach gates: nothing sets their voltage.
  for (const net of conn.nets) {
    if (drives(net)) continue;
    const gates = net.pins.filter((p) => p.part.kind === "device" && roleOf(p.part, p.pin) === "gate");
    if (gates.length === 0 || (net.pins.length === 1 && net.wires.length === 0)) continue;
    if (net.pins.length === 1) continue; // already reported as not connected
    const input = net.pins.find((p) => p.part.kind === "pin");
    // A power pin gets its own message below (the pins loop), with a supply's fix.
    if (input && (input.part as { dir?: string }).dir === "power") continue;
    push({
      id: `undriven-${net.name}`,
      // An input pin without a source is normal for a drawing that is only used as a block.
      severity: input ? "warning" : "error",
      stopsSimulation: true,
      title: input ? `Input ${input.part.name.toUpperCase()} has no source yet` : `Net ${net.name.toUpperCase()} only connects to gates`,
      fix: input
        ? "To simulate this drawing by itself, connect a pulse source to it (press U). If you only use it as a block inside another drawing, you can leave it."
        : "Connect a voltage source to it (press V), so the simulator knows its voltage.",
      parts: gates.map((p) => p.part.id),
      wires: net.wires,
      at: input ? { x: input.x, y: input.y } : { x: gates[0].x, y: gates[0].y },
    });
  }

  // DC islands: nets joined only through resistors, inductors, switches and probes, with no DC path
  // to ground, a supply, a source, a port, a cell pin or a transistor's channel. The simulator
  // cannot find their voltage (a singular matrix at the operating point).
  for (const island of dcIslands(cell, conn, env)) {
    const names = island.nets.map((n) => n.name.toUpperCase());
    const shown = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
    const first = island.parts[0];
    push({
      id: `dc-island-${island.nets[0].name}`,
      severity: "error",
      stopsSimulation: true,
      title: `${names.length === 1 ? `Net ${shown}` : `Nets ${shown}`} ${names.length === 1 ? "has" : "have"} no DC path to ground or a source`,
      fix: "Connect the group to a source, a supply or ground through a resistor (or tie it to a cell pin), so the simulator can find its DC voltage. A capacitor alone does not set a DC voltage.",
      parts: island.parts.map((p) => p.id),
      wires: island.nets.flatMap((n) => n.wires),
      ...(first ? { at: { x: first.x, y: first.y } } : {}),
    });
  }

  // A rail a source of this cell holds, or its automatic supply when no power pin of this cell
  // takes the supply's name (a power pin named as the supply makes the rail the cell's port).
  const sourcedRail = (net: Net, pinName: string) =>
    net.pins.some((p) => isSource(p.part.kind) || isControlled(p.part.kind) || ["bsource", "block", "extsubckt", "verilog", "opamp", "port", "sparam"].includes(p.part.kind)) ||
    (net.supply !== null && supplyNetName(net.supply, pdk).toLowerCase() !== pinName.toLowerCase());

  // Pins: duplicates, unconnected, outputs nobody drives.
  const pins = cell.parts.filter((p) => p.kind === "pin");
  const seen = new Map<string, Part>();
  for (const pin of pins) {
    if (!pin.name) {
      push({ id: `unnamed-${pin.id}`, severity: "warning", title: "A pin has no name", fix: "Give it a name in its properties.", parts: [pin.id] });
      continue;
    }
    const other = seen.get(pin.name);
    if (other) {
      push({
        id: `dup-${pin.id}`,
        severity: "warning",
        title: `Two pins are named ${pin.name.toUpperCase()}`,
        fix: "Rename one of them. To connect two places without a wire, use a net label instead.",
        parts: [pin.id, other.id],
      });
    } else seen.set(pin.name, pin);
    const net = conn.byPin.get(`${pin.id}.p`)!;
    if (net.pins.every((p) => p.part.kind === "pin" || p.part.kind === "label") && net.wires.length === 0) {
      push({ id: `pin-open-${pin.id}`, severity: "warning", title: `Pin ${pin.name.toUpperCase()} is not connected to anything`, fix: "Draw a wire from it, or delete it.", parts: [pin.id] });
    } else if (pin.dir === "out" && !drives(net)) {
      push({ id: `out-undriven-${pin.id}`, severity: "warning", title: `Nothing drives output ${pin.name.toUpperCase()}`, fix: "Connect it to a transistor drain or source.", parts: [pin.id] });
    } else if (pin.dir === "power" && !net.isGround && !sourcedRail(net, pin.name)) {
      // A power pin named as a supply makes the rail this cell's own port, so the netlist leaves
      // out the automatic supply (core/model/circuit.ts): simulated by itself, nothing drives it.
      push({
        id: `undriven-${net.name}`,
        severity: "warning",
        title: `Power pin ${pin.name.toUpperCase()} has no source yet`,
        fix: `To simulate this drawing by itself, connect a voltage source from ${pin.name.toUpperCase()} to ground${net.supply !== null ? ", or delete the power pin so the supply symbols drive it" : ""}. If you only use it as a block inside another drawing, its parent's supply drives it and you can leave it.`,
        parts: [pin.id],
      });
    }
  }

  // Wire ends that touch nothing.
  for (const d of conn.dangling) {
    push({ id: `dangle-${d.wire}-${d.x}-${d.y}`, severity: "warning", title: "A wire ends in mid-air", fix: "Extend it to a pin or another wire, or delete it.", parts: [], wires: [d.wire], at: { x: d.x, y: d.y } });
  }

  // Voltage sources: shorted, or above what a transistor on that net can take.
  const netVolts = new Map<Net, number>();
  for (const net of conn.nets) if (net.supply) netVolts.set(net, pdk.supplies[net.supply]?.nominal ?? 0);
  for (const part of cell.parts.filter((p) => p.kind === "vsource")) {
    const p = conn.byPin.get(`${part.id}.p`)!;
    const n = conn.byPin.get(`${part.id}.n`)!;
    if (p === n) {
      push({ id: `vshort-${part.id}`, severity: "error", title: `Both ends of ${part.name} are on the same net`, fix: "Connect its minus end to ground and its plus end to the net you want to drive.", parts: [part.id] });
      continue;
    }
    // A source of the cell's own on a supply net: the netlister then leaves out its automatic
    // source for that supply (two would be a loop of voltage sources the simulator cannot solve).
    const sup = p.supply && n.isGround ? p : n.supply && p.isGround ? n : null;
    if (sup?.supply) {
      const net = supplyNetName(sup.supply, pdk);
      push({
        id: `vsupply-${part.id}`,
        severity: "warning",
        title: `${part.name} drives the ${net} supply net itself`,
        fix: `The netlist uses ${part.name} for ${net} instead of the automatic ${pdk.supplies[sup.supply]?.nominal ?? ""} V supply, so supply sweeps and corners do not step it. Delete ${part.name} to let the supply symbols drive ${net}, or keep it to set ${net} by hand.`,
        parts: [part.id],
      });
    }
    const w = part.wave;
    if (!w || !n.isGround) continue;
    const vmax = wavePeak(w, (v) => resolveValue(v, pdk));
    netVolts.set(p, Math.max(netVolts.get(p) ?? 0, vmax));
  }

  // Sources and ideal parts: values the simulator cannot use.
  for (const part of cell.parts) {
    if (isSource(part.kind) && part.wave) {
      const w = part.wave;
      if (w.type === "sine" && !(w.freq > 0)) {
        push({ id: `wave-${part.id}`, severity: "error", title: `The frequency of ${part.name} is ${w.freq} Hz`, fix: "Give the sine source a frequency above zero.", parts: [part.id] });
      }
      if (w.type === "pwl" && (w.points.length === 0 || w.points.some((pt, i) => i > 0 && !(pt[0] > w.points[i - 1][0])))) {
        push({
          id: `wave-${part.id}`,
          severity: "error",
          title: w.points.length === 0 ? `${part.name} has no points` : `The points of ${part.name} are not in time order`,
          fix: "List the points of a piecewise-linear source as time and value pairs, each later than the one before.",
          parts: [part.id],
        });
      }
    }
    if (isPassive(part.kind) && part.value !== undefined && !(part.value > 0)) {
      push({ id: `value-${part.id}`, severity: "error", title: `The value of ${part.name} is ${part.value}`, fix: "Give it a value above zero.", parts: [part.id] });
    }
    if (part.kind === "bsource" && !(part.expr ?? "").trim()) {
      push({ id: `bexpr-${part.id}`, severity: "error", title: `${part.name} has no expression`, fix: "Enter a behavioral expression such as V(in)*2 in the properties panel.", parts: [part.id] });
    }
    if (part.kind === "vswitch" && ((part.ron !== undefined && !(part.ron > 0)) || (part.roff !== undefined && !(part.roff > 0)))) {
      push({ id: `sw-${part.id}`, severity: "error", title: `${part.name} has a non-positive resistance`, fix: "On and off resistances must be above zero.", parts: [part.id] });
    }
    if (part.kind === "opamp" && ((part.gain !== undefined && !(part.gain > 0)) || (part.gbw !== undefined && !(part.gbw > 0)))) {
      push({ id: `oa-${part.id}`, severity: "error", title: `${part.name} gain and bandwidth must be above zero`, fix: "Set positive DC gain and gain-bandwidth product.", parts: [part.id] });
    }
    if (part.kind === "tline" && ((part.z0 !== undefined && !(part.z0 > 0)) || (part.td !== undefined && !(part.td > 0)))) {
      push({ id: `tl-${part.id}`, severity: "error", title: `${part.name} needs positive impedance and delay`, fix: "Set Z0 and delay above zero.", parts: [part.id] });
    }
    if (part.kind === "verilog") {
      try {
        parseVerilog(part.verilog ?? DEFAULT_VERILOG);
      } catch (e) {
        push({ id: `vlog-${part.id}`, severity: "error", title: `${part.name}: ${(e as Error).message}`, fix: "Fix the Verilog code in the properties panel.", parts: [part.id] });
      }
    }
  }
  // Touchstone S-parameter blocks: the file must read, match the symbol's ports and be passive.
  for (const part of cell.parts.filter((p) => p.kind === "sparam")) {
    const m = sparamModel(part);
    if (m.error) {
      const mismatch = m.data && m.data.ports !== m.ports;
      push({
        id: `sparam-${part.id}`,
        severity: "error",
        title: `${part.name}: ${m.error}`,
        fix: mismatch
          ? `Set the block to ${m.data!.ports} ports in the properties panel, or load a .s${m.ports}p file.`
          : "Load a Touchstone file (.s1p, .s2p, … .sNp) onto the block in the properties panel.",
        parts: [part.id],
      });
      continue;
    }
    if (m.passivity && !m.passivity.passive) {
      push({
        id: `sparam-passive-${part.id}`,
        severity: "warning",
        title: `${part.name}: the S-parameters are not passive (largest singular value ${m.passivity.maxSigma.toFixed(4)} at ${eng(m.passivity.worstFreq, "Hz")})`,
        fix: "Keep 'Enforce passivity' on so the model cannot create energy, or re-measure / re-extract the data; a non-passive model can make a transient run grow without bound.",
        parts: [part.id],
      });
    }
    if (part.sparamFitOrder !== undefined && !(part.sparamFitOrder >= 1 && part.sparamFitOrder <= 12)) {
      push({ id: `sparam-fit-${part.id}`, severity: "error", title: `${part.name}: fit order ${part.sparamFitOrder} is out of range`, fix: "Use 1 to 12 poles per decade (3 suits most data).", parts: [part.id] });
    }
  }

  // The AC input gets a unit stimulus only when it carries no AC value of its own; other drawn
  // sources that carry one stay on, so the response is the sum of both (a common-mode source
  // chosen as input under a differential pair of AC sources).
  if (cell.sim?.ac?.on && cell.sim.ac.input) {
    const input = cell.sim.ac.input.toLowerCase();
    const src = cell.parts.find((q) => (q.kind === "vsource" || q.kind === "isource" || q.kind === "port") && q.name.toLowerCase() === input);
    const others = cell.parts.filter((q) => (q.kind === "vsource" || q.kind === "isource" || q.kind === "port") && q.ac && q.ac.mag !== 0 && q.name.toLowerCase() !== input);
    // An input no longer drawn is a missing-input problem of its own, not a sum (a supply is drawn by the netlister).
    const drawn = !!src || input.startsWith("supply_");
    if (drawn && others.length && !(src?.ac && src.ac.mag !== 0)) {
      const names = others.map((q) => q.name);
      push({
        id: "ac-input-mixed",
        severity: "warning",
        title: `The AC analysis drives ${cell.sim.ac.input} with ${src?.kind === "isource" ? "1 A" : "1 V"} while ${names.join(", ")} ${names.length === 1 ? "carries its" : "carry their"} own AC: the response is their sum`,
        fix: `Choose ${names[0]} as the AC input, or clear the AC value of ${names.join(" and ")}.`,
        parts: others.map((q) => q.id),
      });
    }
  }

  // An S-parameter block is a fit of its data with no noise of its own: a noise analysis
  // through it leaves out its loss (a lossy coil's thermal noise in an LNA's NF).
  const noiseOn = !!cell.sim?.noise?.on || !!(cell.sim?.sp?.on && cell.sim.sp.doNoise !== false) || !!cell.specs?.measurements.some((m) => /nf|noise/i.test(m.kind));
  if (noiseOn) {
    const seen = new Set<string>();
    const blocks: string[] = [];
    const walk = (c: Cell, path: string) => {
      if (seen.has(c.id)) return;
      seen.add(c.id);
      for (const q of c.parts) {
        if (q.kind === "sparam" && !q.offChip) blocks.push(path + q.name);
        else if (q.kind === "block") {
          const child = env.project.cells.find((x) => x.id === q.cell);
          if (child) walk(child, `${path}${q.name}/`);
        }
      }
    };
    walk(cell, "");
    if (blocks.length) {
      const own = cell.parts.filter((q) => q.kind === "sparam").map((q) => q.id);
      push({
        id: "sparam-noiseless",
        severity: "warning",
        title: `${blocks.join(", ")} ${blocks.length === 1 ? "is an S-parameter block" : "are S-parameter blocks"}: noiseless, so the noise result leaves out ${blocks.length === 1 ? "its" : "their"} loss`,
        fix: "For an extracted coil or line, insert the physical model instead (MCP em_extract model=physical, or the CLI em --insert): its resistors make the thermal noise. Otherwise read the noise figure as a lower bound.",
        parts: own,
      });
    }
  }

  // Mutual inductances: two distinct inductors of this cell, |k| <= 1.
  const inductors = new Map<string, Part>();
  for (const p of cell.parts) {
    if (p.kind !== "ind") continue;
    inductors.set(p.name.toLowerCase(), p);
    const iter = parseIteratedName(p.name);
    if (iter.count > 1) {
      for (const idx of iter.indices) inductors.set(`${iter.base}_${idx}`.toLowerCase(), p);
    }
  }
  for (const part of cell.parts.filter((p) => p.kind === "mutual")) {
    const k = part.k ?? 0.7;
    const refs = [part.l1, part.l2].map((r) => (r ?? "").trim());
    const missing = refs.filter((r) => !r || !inductors.has(r.toLowerCase()));
    if (missing.length) {
      push({
        id: `mutual-ref-${part.id}`,
        severity: "error",
        title: refs.some((r) => !r) ? `${part.name} does not name both coupled inductors` : `${part.name} couples ${missing.join(" and ")}, which ${missing.length > 1 ? "are not inductors" : "is not an inductor"} in this cell`,
        fix: inductors.size >= 2 ? `Choose two of this cell's inductors (${[...inductors.values()].map((p) => p.name).join(", ")}) in the properties panel.` : "Place two inductors in this cell, then name them in the coupling's properties.",
        parts: [part.id],
      });
    } else if (refs[0].toLowerCase() === refs[1].toLowerCase()) {
      push({ id: `mutual-self-${part.id}`, severity: "error", title: `${part.name} couples ${refs[0]} to itself`, fix: "Choose two different inductors.", parts: [part.id] });
    }
    if (!Number.isFinite(k) || Math.abs(k) > 1) {
      push({ id: `mutual-k-${part.id}`, severity: "error", title: `${part.name}: coupling coefficient k = ${k} is outside −1 … 1`, fix: "Set k between −1 and 1 (0.7 is a typical on-chip transformer; the sign sets the dot convention).", parts: [part.id] });
    }
  }

  // RF ports driven by power: a frequency for each tone, and the second tone only beside the first.
  for (const part of cell.parts.filter((p) => p.kind === "port")) {
    if (part.powerDbm !== undefined && (!Number.isFinite(part.powerDbm) || !(part.freq !== undefined && part.freq > 0))) {
      push({ id: `port-power-${part.id}`, severity: "error", title: `${part.name} has RF power but no frequency`, fix: "Enter the tone frequency (Hz) next to the power in dBm, or clear the power.", parts: [part.id] });
    }
    if (part.power2Dbm !== undefined) {
      if (part.powerDbm === undefined) push({ id: `port-tone2-${part.id}`, severity: "error", title: `${part.name} has a second tone but no first`, fix: "Set the first tone's power and frequency, or clear the second tone.", parts: [part.id] });
      else if (!Number.isFinite(part.power2Dbm) || !(part.freq2 !== undefined && part.freq2 > 0)) push({ id: `port-tone2f-${part.id}`, severity: "error", title: `${part.name}: the second tone has no frequency`, fix: "Enter the second tone's frequency (Hz), e.g. 1 MHz above the first for an IP3 test.", parts: [part.id] });
      else if (part.freq !== undefined && part.freq2 === part.freq) push({ id: `port-tone2same-${part.id}`, severity: "error", title: `${part.name}: both tones are at ${eng(part.freq, "Hz")}`, fix: "Space the two tones apart (Δf small against the bandwidth, e.g. 1 MHz).", parts: [part.id] });
    }
  }

  // RF ports: port numbers must be positive integers and unique.
  const portNums = new Map<number, Part>();
  for (const part of cell.parts.filter((p) => p.kind === "port")) {
    const num = part.portNum ?? 1;
    if (!Number.isInteger(num) || num < 1) {
      push({ id: `portnum-${part.id}`, severity: "error", title: `${part.name} has invalid port number ${num}`, fix: "Use a positive integer (1, 2, ...).", parts: [part.id] });
    } else if (portNums.has(num)) {
      const other = portNums.get(num)!;
      push({ id: `dupport-${part.id}`, severity: "error", title: `Two RF ports use port number ${num} (${other.name} and ${part.name})`, fix: "Give each RF port its own port number (1, 2, ...).", parts: [part.id, other.id] });
    } else {
      portNums.set(num, part);
    }
  }
  for (const [net, volts] of netVolts) {
    for (const pin of net.pins) {
      const dev = pin.part.kind === "device" ? pdk.devices.find((d) => d.id === pin.part.device) : undefined;
      if (!dev) continue;
      const limit = ratedVoltage(dev);
      if (!(limit > 0)) continue;
      if (volts > limit * 1.0001) {
        push({
          id: `overv-${pin.part.id}-${net.name}`,
          severity: "warning",
          title: `${pin.part.name} is rated for ${limit} V but ${net.name.toUpperCase()} reaches ${Number(volts.toPrecision(4))} V`,
          fix: `Lower the voltage to ${pdk.supplies[dev.supply]?.nominal ?? limit} V, or use a higher-voltage ${what(dev)}.`,
          parts: [pin.part.id],
          at: { x: pin.x, y: pin.y },
        });
      }
    }
  }

  // Design variables & parameter expressions.
  const { values: designVars, errors: varErrors } = cellDesignVars(cell, env);
  for (const [k, msg] of Object.entries(varErrors)) {
    push({ id: `var-${k}`, severity: "error", title: `Design variable ${msg}`, fix: "Fix the expression in Simulation settings → Variables.", parts: [] });
  }

  // Parameters outside the PDK's limits (evaluating paramExprs when set).
  for (const part of cell.parts.filter((p) => p.kind === "device")) {
    const dev = pdk.devices.find((d) => d.id === part.device);
    if (dev?.simNote) push({ id: `nosim-${part.id}`, severity: "warning", title: `${part.name}: the installed ${pdk.manifest.name} models cannot simulate ${dev.label} yet`, fix: dev.simNote, parts: [part.id], stopsSimulation: true });
    const vals: Record<string, number> = {};
    let offList = false;
    for (const [name, def] of Object.entries(dev?.params ?? {})) {
      let v = part.params?.[name] ?? def.default;
      const expr = part.paramExprs?.[name]?.trim();
      if (expr) {
        try {
          v = evalParamExpr(expr, designVars, evalExpr);
        } catch (e) {
          push({ id: `paramexpr-${part.id}-${name}`, severity: "error", title: `${part.name}.${name} expression "${expr}": ${(e as Error).message}`, fix: "Fix the expression or define the missing variable.", parts: [part.id] });
          offList = true;
          continue;
        }
      }
      vals[name] = v;
      if (def.choices && !def.choices.includes(v)) offList = true;
      const snapped = offParamStep(def, v);
      if (snapped !== null)
        push({
          id: `step-${part.id}-${name}`,
          severity: "warning",
          title: `${def.label} of ${part.name} is ${v} ${def.unit}, off the ${def.step} ${def.unit} step`,
          fix: `The netlist and the layout use ${snapped} ${def.unit}. Set ${part.name}.${name}${expr ? ` (or the variables in "${expr}")` : ""} to ${snapped} so the schematic says what is drawn.`,
          parts: [part.id],
        });
      const withheld = withheldValueWarning(pdk, dev!.id, name, v);
      if (withheld) {
        // A value the package withholds: the models have it, so it simulates; the layout cannot draw it, and the check says why.
        push({ id: `param-${part.id}-${name}`, severity: "warning", title: `${def.label} of ${part.name} is ${v} ${def.unit}: it simulates, but cannot be laid out as drawn`, fix: withheld, parts: [part.id] });
      } else if ((def.min !== undefined && v < def.min) || (def.max !== undefined && v > def.max)) {
        push({
          id: `param-${part.id}-${name}`,
          severity: "error",
          title: `${def.label} of ${part.name} is ${v} ${def.unit}`,
          fix: `It must be between ${def.min} and ${def.max} ${def.unit} for ${dev!.label}.${name === "w" ? widerInParallel(dev!, v, Number(part.params?.m ?? 1)) : ""}`,
          parts: [part.id],
        });
      } else if (def.choices && !def.choices.includes(v)) {
        push({
          id: `param-${part.id}-${name}`,
          severity: "error",
          title: `${def.label} of ${part.name} is ${v} ${def.unit}`,
          fix: `${dev!.label} is only modelled at ${def.choices.join(", ")} ${def.unit}.`,
          parts: [part.id],
        });
      } else {
        // A fixed foundry cell has one size: the models take this one, but the layout draws a placeholder.
        const off = paramValueProblem(pdk, dev!.id, name, v);
        if (off)
          push({
            id: `param-${part.id}-${name}`,
            severity: "warning",
            title: `${def.label} of ${part.name} is ${v} ${def.unit}: the layout can only draw a placeholder`,
            fix: off,
            parts: [part.id],
          });
      }
    }
    // Each value is offered, but the models exist only at some combinations of them.
    const pairOff = dev && !offList ? sizePairProblem(pdk, dev.id, vals) : null;
    if (pairOff && dev?.sizePairs) {
      const [a, b] = dev.sizePairs.params;
      push({
        id: `sizepair-${part.id}`,
        severity: "error",
        stopsSimulation: true,
        title: `${part.name}: ${dev.label} has no model at ${a.toUpperCase()} ${vals[a]} with ${b.toUpperCase()} ${vals[b]} ${dev.params[a]?.unit === "um" ? "µm" : dev.params[a]?.unit ?? ""}`.trim(),
        fix: pairOff,
        parts: [part.id],
      });
    }
  }
  for (const part of cell.parts.filter((p) => isPassive(p.kind) && p.valueExpr?.trim())) {
    try {
      const v = evalParamExpr(part.valueExpr!, designVars, evalExpr);
      if (!(v > 0)) push({ id: `valexpr-${part.id}`, severity: "error", title: `${part.name} expression "${part.valueExpr}" evaluates to ${v}`, fix: "Passive values must be above zero.", parts: [part.id] });
    } catch (e) {
      push({ id: `valexpr-${part.id}`, severity: "error", title: `${part.name} expression "${part.valueExpr}": ${(e as Error).message}`, fix: "Fix the expression or define the variable.", parts: [part.id] });
    }
  }
  for (const part of cell.parts.filter((p) => isSource(p.kind) && p.dcExpr?.trim() && p.wave?.type === "dc")) {
    try {
      const v = evalParamExpr(part.dcExpr!, designVars, evalExpr);
      if (!Number.isFinite(v)) throw new Error("the result is not a finite number");
    } catch (e) {
      push({ id: `dcexpr-${part.id}`, severity: "error", title: `${part.name} DC expression "${part.dcExpr}": ${(e as Error).message}`, fix: "Fix the expression, or define the variable it uses (Simulate → Variables; set_vars for an agent).", parts: [part.id] });
    }
  }

  // External subcircuit references & iterated instance bus width checks.
  for (const part of electrical) {
    if (part.kind === "extsubckt" && !env.project.libraries?.some((l) => l.id === part.subcktId)) {
      push({ id: `extsub-${part.id}`, severity: "error", title: `${part.name} refers to a missing external subcircuit`, fix: "Re-import the SPICE library or delete this part.", parts: [part.id] });
    }
    try {
      const iter = parseIteratedName(part.name);
      if (iter.count > 1 || part.kind === "block") {
        const child = part.kind === "block" ? env.project.cells.find((c) => c.id === part.cell) : undefined;
        const portWidths = new Map<string, number>();
        if (child) for (const cp of cellPorts(child)) portWidths.set(cp.name, Math.max(1, expandBusExpr(cp.name).length));
        for (const pin of partPins(part, env)) {
          const net = conn.byPin.get(`${part.id}.${pin.name}`);
          if (!net || net.noConnect) continue;
          const pw = portWidths.get(pin.name) ?? 1;
          if (iter.count > 1 || pw > 1 || net.width > 1) {
            sliceBusForInstance(net.name, iter.count, pw, `${part.name}.${pin.name}`);
          }
        }
      }
    } catch (e) {
      push({ id: `bus-${part.id}`, severity: "error", title: (e as Error).message, fix: "Match the bus width (e.g. DATA[3:0]) with the instance array size (e.g. X1<3:0>).", parts: [part.id] });
    }
  }

  // A block on an extracted view of a layout that has changed since simulates the old layout: the
  // view the run uses (the part's own, or the view configuration's), at any depth.
  {
    const run = configuredForRun(cell, env);
    const byId = new Map(run.env.project.cells.map((c) => [c.id, c]));
    const runParts = new Map(run.cell.parts.map((p) => [p.id, p]));
    const walk = (c: Cell, path: string[], top: Part, trail: string[]) => {
      for (const p of c.parts) {
        if (p.kind !== "block" || !p.cell) continue;
        const child = byId.get(p.cell);
        if (!child || trail.includes(child.id)) continue;
        const view = resolveBlockView(child, p.view);
        if (!view) walk(child, [...path, p.name], top, [...trail, child.id]);
        else if (extractedViewStale(child, view)) {
          const who = [...path, p.name].join("/");
          push({ id: `stale-view-${[top.id, ...path.slice(1), ...(path.length ? [p.name] : [])].join("/")}`, severity: "warning", title: `${who} simulates an extraction of an older ${child.name} layout`, fix: `Extract ${child.name}'s layout again (Extract PEX), or set ${who} to its schematic view.`, parts: [top.id] });
        }
      }
    };
    for (const part of electrical) {
      if (part.kind !== "block") continue;
      const p = runParts.get(part.id) ?? part;
      walk({ ...cell, parts: [p] } as Cell, [], part, [cell.id]);
    }
  }

  // Blocks: missing, looping, or with errors inside.
  try {
    usedCells(cell, env);
  } catch (e) {
    push({ id: "blocks", severity: "error", title: (e as Error).message, fix: "Delete the block and place it again.", parts: cell.parts.filter((p) => p.kind === "block").map((p) => p.id) });
  }

  // Options of one process step that the KLayout LVS deck compares one per run (one package's poly
  // resistors, its MIM capacitors), anywhere in the cell or the blocks it places.
  try {
    const devicesOf = (c: Cell, prefix: string) => c.parts.flatMap((p) => (p.kind === "device" && p.device ? [{ name: `${prefix}${p.name}`, device: p.device, id: p.id }] : []));
    const all = [...devicesOf(cell, ""), ...usedCells(cell, env).flatMap((c) => devicesOf(c, `${c.name}/`))];
    const clash = lvsOptionClash(pdk, all);
    if (clash)
      push({
        id: "lvs-option",
        severity: "warning",
        title: `${clash.a.name} (${clash.a.device}) and ${clash.b.name} (${clash.b.device}) cannot be checked in one LVS run`,
        fix: `Use one ${clash.option} option throughout, for example ${clash.a.device}.`,
        parts: all.filter((d) => (d.name === clash.a.name || d.name === clash.b.name) && cell.parts.some((p) => p.id === d.id)).map((d) => d.id),
      });
  } catch {
    // A missing or looping block is reported above.
  }

  // Ideal parts inside a cell that also has PDK devices: the layout will not hold them.
  const noLayout = idealChipParts(cell, conn);
  if (noLayout.length) {
    const n = noLayout.length;
    push({
      id: "no-layout",
      severity: "warning",
      title: `${n} ideal part${n > 1 ? "s" : ""} inside the cell will have no layout: ${noLayout.map((p) => p.name).slice(0, 5).join(", ")}${n > 5 ? ` and ${n - 5} more` : ""}`,
      fix: "Before layout, replace them with PDK devices (resistor, capacitor) or with a circuit of transistors. If one is part of the testbench (a load, an external part), mark it off-chip (Off chip in its properties; patch_schematic set_params {offChip: true} for an agent).",
      parts: noLayout.map((p) => p.id),
    });
  }

  // Duplicate reference names would collide in the netlist.
  const names = new Map<string, Part>();
  for (const part of electrical) {
    const other = names.get(part.name.toLowerCase());
    if (other) push({ id: `dupname-${part.id}`, severity: "error", title: `Two parts are named ${part.name}`, fix: "Rename one of them in its properties.", parts: [part.id, other.id] });
    else names.set(part.name.toLowerCase(), part);
  }

  return issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
}

/**
 * Groups of nets that carry DC current only among themselves: a search from every net something
 * sets (ground, a supply, a source, a controlled source, a port, a cell pin, a block, a
 * transistor's drain, source, collector, emitter or a diode) through the elements that conduct at
 * DC (resistors, inductors, switches, current probes, a package's resistors). A group is returned
 * when it holds at least one such element; nets that only reach gates are reported on their own.
 */
export function dcIslands(cell: Cell, conn: Connectivity, env: Env): { nets: Net[]; parts: Part[] }[] {
  const { pdk } = env;
  const deviceOf = (part: Part) => (part.kind === "device" ? pdk.devices.find((d) => d.id === part.device) : undefined);
  const anchored = new Set<Net>();
  const edges = new Map<Net, { to: Net; part: Part }[]>();
  const link = (a: Net | undefined, b: Net | undefined, part: Part) => {
    if (!a || !b) return;
    edges.set(a, [...(edges.get(a) ?? []), { to: b, part }]);
    edges.set(b, [...(edges.get(b) ?? []), { to: a, part }]);
  };
  const netOf = (part: Part, pin: string) => conn.byPin.get(`${part.id}.${pin}`);
  const conductors: Part[] = [];
  for (const net of conn.nets) {
    if (net.isGround || net.supply !== null) anchored.add(net);
    for (const p of net.pins) {
      const k = p.part.kind;
      if (
        isSource(k) ||
        isControlled(k) ||
        k === "bsource" ||
        k === "port" ||
        k === "opamp" ||
        k === "tline" ||
        k === "balun" ||
        k === "sparam" ||
        k === "verilog" ||
        k === "extsubckt" ||
        k === "block" ||
        k === "pin"
      ) {
        anchored.add(net);
        continue;
      }
      if (k !== "device") continue;
      const dev = deviceOf(p.part);
      if (!dev || dev.kind === "capacitor" || dev.kind === "resistor" || dev.kind === "inductor") continue;
      const role = dev.pins.find((x) => x.name === p.pin)?.role;
      if (role !== undefined && role !== "gate" && role !== "bulk" && role !== "substrate") anchored.add(net);
    }
  }
  for (const part of cell.parts) {
    if (part.kind === "res" || part.kind === "ind" || part.kind === "vswitch" || part.kind === "iprobe") {
      link(netOf(part, "p"), netOf(part, "n"), part);
      conductors.push(part);
    } else if (part.kind === "device") {
      const dev = deviceOf(part);
      if (dev?.kind !== "resistor") continue;
      const ends = dev.pins.filter((x) => x.role === "plus" || x.role === "minus").map((x) => netOf(part, x.name));
      if (ends.length === 2) {
        link(ends[0], ends[1], part);
        conductors.push(part);
      }
    }
  }
  // Everything reachable from a net that something sets is fine.
  const reached = new Set<Net>(anchored);
  const queue = [...anchored];
  while (queue.length) {
    const n = queue.pop()!;
    for (const e of edges.get(n) ?? []) if (!reached.has(e.to)) (reached.add(e.to), queue.push(e.to));
  }
  const islands: { nets: Net[]; parts: Part[] }[] = [];
  const openWires = new Set(conn.dangling.map((d) => d.wire));
  const done = new Set<Net>();
  for (const start of conn.nets) {
    if (reached.has(start) || done.has(start) || !edges.has(start)) continue;
    const nets: Net[] = [];
    const parts = new Set<Part>();
    const stack = [start];
    done.add(start);
    while (stack.length) {
      const n = stack.pop()!;
      nets.push(n);
      for (const e of edges.get(n) ?? []) {
        parts.add(e.part);
        if (!done.has(e.to)) (done.add(e.to), stack.push(e.to));
      }
    }
    // A group with an end left open (a lone pin, a wire ending in mid-air) is still being drawn
    // and is reported as such; a no-connect group is on purpose.
    if (nets.some((n) => n.pins.length <= 1 || n.noConnect || n.wires.some((w) => openWires.has(w)))) continue;
    islands.push({ nets, parts: conductors.filter((c) => parts.has(c)) });
  }
  return islands;
}

/**
 * A cell simulated with input pins nothing drives (a block whose sources are in its testbench):
 * its measurements say nothing about it. The note names the inputs and the cells that place it,
 * for the run's warnings (the app refuses such a run; the CLI and MCP run it and say so).
 */
export function undrivenInputsNote(cell: Cell, env: Env): string | null {
  const ins = runChecks(cell, env).filter((i) => i.id.startsWith("undriven-") && i.severity === "warning").map((i) => i.id.slice("undriven-".length).toUpperCase());
  if (!ins.length) return null;
  // The testbenches above it: the cells that place it, or a cell placing it, and have no pins of their own.
  const benches: string[] = [];
  const seen = new Set([cell.id]);
  for (let up = [cell.id]; up.length; ) {
    const parents = env.project.cells.filter((c) => !seen.has(c.id) && c.parts.some((p) => p.kind === "block" && up.includes(p.cell ?? "")));
    for (const c of parents) seen.add(c.id);
    benches.push(...parents.filter((c) => !c.parts.some((p) => p.kind === "pin")).map((c) => c.name));
    up = parents.filter((c) => c.parts.some((p) => p.kind === "pin")).map((c) => c.id);
  }
  const list = ins.length > 1 ? `${ins.slice(0, -1).join(", ")} and ${ins[ins.length - 1]} have` : `${ins[0]} has`;
  return `${list} no source, so ${cell.name} runs with ${ins.length > 1 ? "them" : "it"} undriven and its measurements say nothing about it. ${benches.length ? `Simulate the testbench that drives it (${benches.join(", ")})` : "Connect sources to its inputs, or simulate a testbench that places it"}.`;
}
