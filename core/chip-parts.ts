// Which schematic parts belong on the chip and which are the testbench around it. A layout
// holds only PDK devices; every other part (an ideal resistor, capacitor or inductor, an ideal
// op-amp, a source) has no physical counterpart. That is fine for the testbench (stimulus,
// supplies, probes, loads on the cell's ports) but not for a part inside the cell: a
// compensation capacitor or a feedback divider drawn ideal is simply missing from the chip.
// LVS, the tapeout precheck and the design checks all use this one classification.

import type { Circuit, Instance, ProbeInstance } from "./netlist.ts";

export interface UnlaidPart {
  id: string;
  /** "ideal resistor", "voltage source", "ideal op-amp", ... */
  what: string;
  nets: string[];
  /** "testbench": off the chip, needs no layout; "chip": inside the cell, so the chip needs a real device for it. */
  role: "testbench" | "chip";
  /** Why it was put on that side, for a person. */
  why: string;
  /** What to do about it (for chip parts: how to get it onto the chip). */
  fix: string;
}

export interface ChipScope {
  /** Parts inside the cell that the layout has nothing for. */
  chip: UnlaidPart[];
  /** Parts that stay off the chip. */
  testbench: UnlaidPart[];
}

export interface ChipScopeOptions {
  /** PDK device ids that can stand in for an ideal part, by kind, to name in the fix. */
  replacements?: { resistor?: string[]; capacitor?: string[]; inductor?: string[] };
}

const nameOf = (inst: Instance): string => {
  if ("passive" in inst) return { r: "ideal resistor", c: "ideal capacitor", l: "ideal inductor" }[inst.passive];
  if ("source" in inst) return inst.source === "voltage" ? "voltage source" : "current source";
  if ("probe" in inst) return "loop probe";
  if ("port" in inst) return "RF port";
  if ("opamp" in inst) return "ideal op-amp";
  if ("controlled" in inst) return "controlled source";
  if ("behavioral" in inst) return "behavioural source";
  if ("switch" in inst) return "ideal switch";
  if ("tline" in inst) return "transmission line";
  if ("balun" in inst) return "ideal balun";
  if ("verilog" in inst) return "Verilog block";
  if ("block" in inst && inst.touchstone !== undefined) return "S-parameter block";
  if ("block" in inst) return "subcircuit block";
  return "part";
};

const netsOf = (inst: Instance): string[] => [...new Set("block" in inst ? inst.nets : Object.values((inst as { conn: Record<string, string> }).conn))];

/** A part the layout generator draws (a PDK device). */
export const isLaidOut = (inst: Instance): boolean => "device" in inst;
const isPdkDevice = isLaidOut;

/**
 * Sorts every part the layout has no shape for into testbench and chip. Testbench: sources,
 * RF ports and loop probes (stimulus and measurement); parts marked off-chip
 * (`circuit.offChip`); parts whose every net is the ground, a supply or a port of the cell
 * (`circuit.ports`: a load on a port); and parts that touch only other testbench parts (the
 * series resistance of an off-chip capacitor). Everything else reaches a net of the chip's own
 * devices and is a chip part.
 */
export function chipScope(circuit: Circuit, opts: ChipScopeOptions = {}, depth = 0): ChipScope {
  const boundary = new Set([circuit.ground, "0", ...(circuit.globals ?? []), ...(circuit.ports ?? [])]);
  const offChip = new Set(circuit.offChip ?? []);
  // A block of a subcircuit the circuit defines is laid out as a sub-cell; its own parts are sorted below.
  const subs = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  // A block of a raw subcircuit (an extracted view, a foundry pad cell's netlist) is laid out as that cell.
  const raw = new Set((circuit.rawSubckts ?? []).flatMap((t) => [...t.matchAll(/^\.subckt\s+(\S+)/gim)].map((m) => m[1])));
  // A Touchstone block's raw subcircuit is a behavioural model, never a layout.
  const isLaidOut = (i: Instance) => isPdkDevice(i) || ("block" in i && i.touchstone === undefined && (subs.has(i.block) || raw.has(i.block)) && depth < 32);
  const unlaid = circuit.instances.filter((i) => !isLaidOut(i));
  const fixed = new Map<string, { role: "testbench"; why: string }>();
  for (const inst of unlaid) {
    const nets = netsOf(inst);
    if ("source" in inst || "port" in inst) fixed.set(inst.id, { role: "testbench", why: "a stimulus or supply from outside the chip" });
    else if ("probe" in inst) fixed.set(inst.id, { role: "testbench", why: "a measurement probe; on the chip it is a plain wire" });
    else if (offChip.has(inst.id)) fixed.set(inst.id, { role: "testbench", why: "marked off-chip" });
    else if (nets.every((n) => boundary.has(n))) fixed.set(inst.id, { role: "testbench", why: "a load on the cell's ports" });
  }
  // Nets of the chip: those of laid-out devices, then of every part that reaches one of them.
  const chipNets = new Set<string>();
  for (const inst of circuit.instances) if (isLaidOut(inst)) for (const n of netsOf(inst)) if (!boundary.has(n)) chipNets.add(n);
  const chip = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const inst of unlaid) {
      if (fixed.has(inst.id) || chip.has(inst.id)) continue;
      const nets = netsOf(inst);
      if (!nets.some((n) => chipNets.has(n))) continue;
      chip.add(inst.id);
      for (const n of nets) if (!boundary.has(n)) chipNets.add(n);
      grew = true;
    }
  }
  const r = opts.replacements ?? {};
  const fixFor = (inst: Instance): string => {
    const offer = (kind: "resistor" | "capacitor" | "inductor", list?: string[]) =>
      list?.length
        ? `Replace ${inst.id} with a PDK ${kind} (${list.slice(0, 3).join(", ")}) so it is laid out, or mark it off-chip if it is part of the testbench.`
        : `This PDK has no ${kind} device: make ${inst.id} from other devices, or mark it off-chip if it stays outside the chip (a bond wire or an external part).`;
    if ("passive" in inst) return inst.passive === "r" ? offer("resistor", r.resistor) : inst.passive === "c" ? offer("capacitor", r.capacitor) : offer("inductor", r.inductor);
    if ("source" in inst) return `Replace ${inst.id} with a bias circuit made of PDK devices, or mark it off-chip if it comes in through a pin.`;
    if ("block" in inst && inst.touchstone !== undefined) return `${inst.id} is a measured or EM-extracted S-parameter model: draw the structure it stands for in the layout, or mark it off-chip if it is a package, board or bond-wire model.`;
    return `Design ${inst.id} with PDK devices (or place a cell that does), or mark it off-chip if it stands for something outside the chip.`;
  };
  const out: ChipScope = { chip: [], testbench: [] };
  for (const inst of unlaid) {
    const base = { id: inst.id, what: nameOf(inst), nets: netsOf(inst) };
    const f = fixed.get(inst.id);
    if (f) out.testbench.push({ ...base, role: "testbench", why: f.why, fix: "Nothing: it stays off the chip." });
    else if (chip.has(inst.id)) out.chip.push({ ...base, role: "chip", why: "it is inside the cell, on a net of the chip's own devices", fix: fixFor(inst) });
    else out.testbench.push({ ...base, role: "testbench", why: "it only connects to other testbench parts", fix: "Nothing: it stays off the chip." });
  }
  // Inside each block: a part there with no layout is missing from the chip as well.
  for (const inst of circuit.instances) {
    if (!("block" in inst) || !isLaidOut(inst) || !subs.has(inst.block)) continue;
    const sub = subs.get(inst.block)!;
    const inner = chipScope({ ...circuit, instances: sub.instances, ports: sub.ports, offChip: sub.offChip ?? [] }, opts, depth + 1);
    const pre = (p: UnlaidPart): UnlaidPart => ({ ...p, id: `${inst.id}/${p.id}`, fix: p.fix.replaceAll(p.id, `${inst.id}/${p.id}`) });
    out.chip.push(...inner.chip.map(pre));
  }
  return out;
}

/** "R1, R2 and U1" */
export const listIds = (parts: { id: string }[], max = 6): string => {
  const ids = parts.map((p) => p.id);
  if (ids.length > max) return `${ids.slice(0, max).join(", ")} and ${ids.length - max} more`;
  return ids.length > 1 ? `${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}` : (ids[0] ?? "");
};

/** One line for a person: which chip parts have no layout and what to do. Empty when there are none. */
export function chipPartsNote(scope: ChipScope): string {
  const n = scope.chip.length;
  if (!n) return "";
  return `${n} schematic part${n > 1 ? "s" : ""} inside the cell ${n > 1 ? "have" : "has"} no layout: ${scope.chip.map((p) => `${p.id} (${p.what})`).slice(0, 6).join(", ")}${n > 6 ? ` and ${n - 6} more` : ""}. Replace ${n > 1 ? "them" : "it"} with PDK devices, or mark ${n > 1 ? "them" : "it"} off-chip if ${n > 1 ? "they are" : "it is"} part of the testbench.`;
}

/**
 * The circuit the chip is: the testbench parts left out, and each loop probe (a short on
 * the chip) replaced by joining its two nets, in the cell and inside every block it uses
 * (a block's own loads, sources and probes are its testbench too). What LVS compares a layout with.
 */
export function chipCircuit(circuit: Circuit, scope: ChipScope = chipScope(circuit)): Circuit {
  const instances = chipInstances(circuit, scope);
  if (!circuit.subcircuits?.length) return { ...circuit, instances };
  // Every block (the list holds nested ones too), as `chipScope` sorts its parts: its ports
  // bound it, and its own cell's off-chip parts are off the chip.
  const subcircuits = circuit.subcircuits.map((s) => {
    const inner: Circuit = { ...circuit, instances: s.instances, ports: s.ports, offChip: s.offChip ?? [] };
    return { ...s, instances: chipInstances(inner, chipScope(inner)) as typeof s.instances };
  });
  return { ...circuit, instances, subcircuits };
}

function chipInstances(circuit: Circuit, scope: ChipScope): Instance[] {
  const drop = new Set(scope.testbench.map((p) => p.id));
  return probesJoined(circuit, circuit.instances).filter((i) => !drop.has(i.id));
}

/**
 * The circuit with each loop probe's two nets joined into one (on the chip a probe is a plain
 * wire), in the cell and inside every block, keeping the name the outside sees. The probes stay
 * (on one net); nothing else changes. What the layout generator draws, and LVS compares with.
 */
export function joinProbeNets(circuit: Circuit, opts: { keep?: ReadonlySet<string> } = {}): Circuit {
  const has = (list: readonly Instance[]) => list.some((i) => "probe" in i);
  if (!has(circuit.instances) && !(circuit.subcircuits ?? []).some((s) => has(s.instances))) return circuit;
  return {
    ...circuit,
    // `keep`: probes of the cell itself left on their two nets (a post-layout loop-gain run breaks the loop there).
    instances: probesJoined(circuit, circuit.instances, opts.keep),
    ...(circuit.subcircuits ? { subcircuits: circuit.subcircuits.map((s) => ({ ...s, instances: probesJoined({ ...circuit, ports: s.ports }, s.instances) as typeof s.instances })) } : {}),
  };
}

/** The net each net becomes once the probes of `list` (all but `keep`) are wires, and whether any joined. */
function probeUnion(circuit: Pick<Circuit, "ground" | "globals" | "ports">, list: readonly Instance[], keep?: ReadonlySet<string>): { find: (n: string) => string; joined: boolean } {
  const join = new Map<string, string>();
  const find = (n: string): string => (join.has(n) ? find(join.get(n)!) : n);
  // A probe's two nets become one, keeping the name the outside sees: ground, else a port or global.
  const outside = new Set([circuit.ground, "0", ...(circuit.globals ?? []), ...(circuit.ports ?? [])]);
  for (const inst of list) if ("probe" in inst && !keep?.has(inst.id)) {
    const a = find(inst.conn.p), b = find(inst.conn.n);
    if (a === b) continue;
    const keepB = b === circuit.ground || (outside.has(b) && a !== circuit.ground && !outside.has(a));
    join.set(keepB ? a : b, keepB ? b : a);
  }
  return { find, joined: join.size > 0 };
}

/**
 * The cell's pins a loop probe leaves without a pin of their own (on the chip a probe is a wire, so
 * its two nets are one, under the name `joinProbeNets` keeps): each with the net it became and the
 * probes that join its net.
 */
export function pinsJoinedByProbes(circuit: Circuit, pins: readonly string[] = circuit.ports ?? []): { pin: string; into: string; probes: string[] }[] {
  const { find, joined } = probeUnion(circuit, circuit.instances);
  if (!joined) return [];
  const probes = circuit.instances.filter((i): i is ProbeInstance => "probe" in i);
  return [...new Set(pins)].flatMap((pin) => {
    const into = find(pin);
    if (into === pin) return [];
    return [{ pin, into, probes: probes.filter((i) => find(i.conn.p) === into).map((i) => i.id) }];
  });
}

/**
 * The cell's nets a loop probe joins (on the chip a probe is a wire): each net the layout keeps,
 * with the nets merged into it and the probes that join them. Top level only.
 */
export function probeJoinedNets(circuit: Circuit): Map<string, { nets: string[]; probes: string[] }> {
  const { find, joined } = probeUnion(circuit, circuit.instances);
  const out = new Map<string, { nets: string[]; probes: string[] }>();
  if (!joined) return out;
  for (const i of circuit.instances) {
    if (!("probe" in i) || i.conn.p === i.conn.n) continue;
    const into = find(i.conn.p);
    const e = out.get(into) ?? { nets: [], probes: [] };
    for (const n of [i.conn.p, i.conn.n]) if (n !== into && !e.nets.includes(n)) e.nets.push(n);
    e.probes.push(i.id);
    if (e.nets.length) out.set(into, e);
  }
  return out;
}

function probesJoined(circuit: Circuit, list: readonly Instance[], keep?: ReadonlySet<string>): Instance[] {
  const { find, joined } = probeUnion(circuit, list, keep);
  if (!joined) return [...list];
  const map = (n: string) => find(n);
  return list.map((i) => ("block" in i ? { ...i, nets: i.nets.map(map) } : { ...i, conn: Object.fromEntries(Object.entries((i as { conn: Record<string, string> }).conn).map(([k, v]) => [k, map(v)])) })) as Instance[];
}
