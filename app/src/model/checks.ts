// Live design checks. Rules and limits come from the PDK package; every issue says how to fix it.

import { resolveValue } from "../../../core/netlist.ts";
import { isMos, ratedVoltage, type PdkDevice } from "../../../core/pdk.ts";
import { connectivity, type Connectivity, type Net } from "./connectivity.ts";
import { usedCells } from "./circuit.ts";
import { partPins, supplyNetName, type Env } from "./symbols.ts";
import { isElectrical, isPassive, isSource, type Cell, type Part, type Wave } from "./types.ts";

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

export function runChecks(cell: Cell, env: Env, conn: Connectivity = connectivity(cell, env)): Issue[] {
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

  // Missing ground.
  if (electrical.length > 0 && !conn.nets.some((n) => n.isGround)) {
    push({
      id: "no-ground",
      severity: "error",
      title: "There is no ground",
      fix: "Add a ground symbol (press G). The simulator needs a 0 V reference.",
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
      if (isSource(p.part.kind) || p.part.kind === "res" || p.part.kind === "ind" || p.part.kind === "block") return true;
      if (p.part.kind !== "device") return false;
      // Gates, bulks and capacitor plates pass no steady current, so they cannot hold a net at a voltage.
      const role = roleOf(p.part, p.pin);
      return role !== undefined && role !== "gate" && role !== "bulk" && role !== "substrate" && deviceOf(p.part)?.kind !== "capacitor";
    });

  // Floating pins, and bulks on the wrong net.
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
      const alone = net.pins.length === 1 && net.wires.length === 0;
      const role = dev?.pins.find((p) => p.name === pin.name)?.role;
      const rule = role === "bulk" && dev && isMos(dev) ? pdk.rules.bulk[dev.kind] : undefined;
      const wantGround = rule?.mustConnectTo === "ground";
      if (alone || (net.pins.length === 1 && net.wires.length > 0)) {
        push({
          id: `float-${part.id}-${pin.name}`,
          severity: "error",
          title: `The ${pinWord(part, pin.name, dev)} of ${part.name} is not connected`,
          fix: rule ? rule.fix : "Draw a wire from this pin (press W), or delete the part.",
          parts: [part.id],
          at: { x: pin.x, y: pin.y },
          autofix: rule && alone
            ? { label: wantGround ? "Connect to ground" : "Connect to VDD", place: { kind: wantGround ? "gnd" : "vdd", x: pin.x, y: pin.y, supply: wantGround ? undefined : dev!.supply } }
            : undefined,
        });
        continue;
      }
      if (rule) {
        const ok = wantGround ? net.isGround : net.supply !== null;
        if (!ok) {
          push({
            id: `bulk-${part.id}`,
            severity: "warning",
            title: `The bulk of ${part.name} is on ${net.isGround ? "ground" : net.name.toUpperCase()}, not on ${wantGround ? "ground" : "the supply"}`,
            fix: rule.fix,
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

  // Pins: duplicates, unconnected, outputs nobody drives.
  const pins = cell.parts.filter((p) => p.kind === "pin");
  const seen = new Map<string, Part>();
  for (const pin of pins) {
    if (!pin.name) {
      push({ id: `unnamed-${pin.id}`, severity: "warning", title: "A pin has no name", fix: "Select it and type a name in the panel on the right.", parts: [pin.id] });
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

  // Parameters outside the PDK's limits.
  for (const part of cell.parts.filter((p) => p.kind === "device")) {
    const dev = pdk.devices.find((d) => d.id === part.device);
    for (const [name, def] of Object.entries(dev?.params ?? {})) {
      const v = part.params?.[name] ?? def.default;
      if ((def.min !== undefined && v < def.min) || (def.max !== undefined && v > def.max)) {
        push({
          id: `param-${part.id}-${name}`,
          severity: "error",
          title: `${def.label} of ${part.name} is ${v} ${def.unit}`,
          fix: `It must be between ${def.min} and ${def.max} ${def.unit} for ${dev!.label}.`,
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
      }
    }
  }

  // Blocks: missing, looping, or with errors inside.
  try {
    usedCells(cell, env);
  } catch (e) {
    push({ id: "blocks", severity: "error", title: (e as Error).message, fix: "Delete the block and place it again.", parts: cell.parts.filter((p) => p.kind === "block").map((p) => p.id) });
  }

  // Duplicate reference names would collide in the netlist.
  const names = new Map<string, Part>();
  for (const part of electrical) {
    const other = names.get(part.name.toLowerCase());
    if (other) push({ id: `dupname-${part.id}`, severity: "error", title: `Two parts are named ${part.name}`, fix: "Rename one of them in the panel on the right.", parts: [part.id, other.id] });
    else names.set(part.name.toLowerCase(), part);
  }

  return issues.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
}
