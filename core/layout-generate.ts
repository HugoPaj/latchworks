// Generate-from-source: every PDK device of a circuit as a PCell (layout-mos.ts,
// layout-passives.ts, layout-foundry-place.ts) or a modgen of matched devices (layout-modgen.ts),
// each block of a subcircuit as a placed sub-cell, placed by a floorplan (one row; PMOS over NMOS
// rows with the channel between; or symmetric about an axis), joined by a channel router, with
// pins and labels. Pure; nothing here names a specific PDK.

import { chipScope, joinProbeNets, pinsJoinedByProbes } from "./chip-parts.ts";
import type { Circuit, DeviceInstance } from "./netlist.ts";
import { findDevice, type PdkDevice } from "./pdk.ts";
import { foundryCellMismatch } from "./foundry-cells.ts";
import { paramValueProblem, signoffExceptionAt } from "./device-offer.ts";
import {
  CUT_LINKS,
  METAL_STACK,
  clearanceOf,
  cutBox,
  deriveRules,
  spacingBetween,
  wideWireThreshold,
  newShapeId,
  paramsOf,
  fingerKey,
  MAX_DIE_UM,
  pinOfRole,
  type Box,
  type DeviceConstraint,
  isOpaqueShape,
  type DrcRules,
  type LayerName,
  type LayoutCell,
  type LayoutConstraint,
  type LayoutDevice,
  type LayoutEnv,
  type LayoutLabel,
  type LayoutPin,
  type LayoutRect,
  type LayoutRef,
  type LayoutTerminal,
  type MatchedGroupConstraint,
  type ModgenPattern,
  type SymmetryConstraint,
} from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, flattenLayout, grow, refBoxOf, snap, snapGrid, withMappedPoints } from "./layout-spatial.ts";
import { type Column, type Unit } from "./layout-pcell.ts";
import { findPairs, mosSpec, mosStrip, pairOrder, type DiffusionSplit, type MosSpec } from "./layout-mos.ts";
import { modgenOrder, mosFolded, mosModgen } from "./layout-modgen.ts";
import { capArrayOrder, capArrayProblem, capArrayShape, mimArrayUnits } from "./layout-cap-array.ts";
import { bipolarUnit, capacitorUnit, diffResistorUnit, diodeUnit, wellResistorUnit, junctionDiodeUnit, mimUnit, mosVaractorUnit, pairVaractorUnit, resistorUnit, schottkyUnit, serpentineResistorUnit, slotResistorUnit } from "./layout-passives.ts";

import { foundryUnit } from "./layout-foundry-place.ts";
import { pcellFallbackNote, pcellLayoutCell, resolvePcell } from "./pcell.ts";
import { inductorUnit } from "./layout-inductor.ts";
import { addSupplyPins, devicesNets, supplyNets } from "./layout-supply-pins.ts";
import { runAntennaCheck, runDrc, type DrcViolation } from "./layout-drc.ts";
import { composeBlockRows } from "./layout-compose.ts";
import { macroBlockNets, rawSubcktPorts } from "./layout-macro.ts";
import { optimizePlacement } from "./layout-place.ts";
import { cutsAcross } from "./layout-via-stack.ts";
import { narrowWires, netWidthRules, oneUnitFix } from "./layout-constraints.ts";

/** A slot-contact resistor at least this long (nm) is drawn upright (body along y). */
const SLOT_UPRIGHT_NM = 20000;

export type Floorplan = "row" | "2d-rows" | "symmetric";
export type Wiring = "full" | "no-channel" | "devices-only";

/** The wiring `opts` asks for (`route: false` is "no-channel"). */
export function wiringOf(opts: Pick<GenerateOptions, "route" | "wiring">): Wiring {
  return opts.wiring ?? (opts.route === false ? "no-channel" : "full");
}
export type PinEdge = "N" | "S" | "E" | "W";

export interface GenerateOptions {
  /**
   * Draw the devices the package names a foundry PCell for with that PCell (core/pcell.ts), where
   * it can be drawn here (a Python with KLayout's module, or the cell already handed over); else
   * ours, with a note saying why. Off by default: Latchworks' own generator draws every device, so
   * a layout does not depend on what is installed on the computer that generates it.
   */
  pcells?: boolean;
  /**
   * Dummy fingers at both ends of every MOS strip: real transistor fingers with gate, source,
   * drain and bulk on the bulk net (LVS compares them as dummies).
   */
  addDummies?: boolean;
  /** Lay matched pairs (shared source, same size) out together: true = common-centroid. */
  matchPairs?: boolean | "common-centroid" | "interdigitated";
  /**
   * A guard ring (substrate / well tie) around every MOS device or pair. "double": a second ring
   * of the other type around it (an N-well ring on the supply around an NMOS, a substrate ring on
   * ground outside a PMOS's well), to collect minority carriers.
   */
  guardRings?: boolean | "double";
  /**
   * The substrate or N-well tie each MOS strip draws beside itself for its bulk (default true).
   * false: transistors are drawn bare, for full-custom placement with ties and tap rows drawn by
   * hand (guard rings, when asked, are still drawn and bias the body). Dummy islands keep theirs.
   */
  bodyTies?: boolean;
  /** Route every net in a metal-3 channel above the devices (default true). `wiring` says more; false is `wiring: "no-channel"`. */
  route?: boolean;
  /**
   * How much the generator wires (default "full", or "no-channel" when `route` is false):
   * - "full": every net routed in the metal-3 channel, pins on it.
   * - "no-channel": each device's metal-2 risers up to the access edge, nets left on the ratsnest.
   * - "devices-only": the devices placed and nothing between them: no channel and no risers. Each
   *   device keeps what makes it one device (its fingers' gate bar, source rail and drain bus;
   *   the shared rail of a matched pair or modgen) and each terminal ends on a contacted metal-1
   *   pad with a via-1 and metal-2 landing, which carries its terminal, label and pin. Blocks are
   *   placed as sub-cells generated "no-channel".
   */
  wiring?: Wiring;
  /**
   * Diffusion sharing between MOS fingers (default "shared": a device's fingers share their
   * source and drain regions, a matched pair its common source). "per-device": no transistor
   * shares an island with another (a pair or modgen is drawn with a break between devices).
   * "per-finger": every finger on its own fully contacted island. Islands sit at the diffusion
   * spacing; the strip's metal still joins each device's regions.
   */
  diffusion?: "shared" | "per-device" | "per-finger";
  /**
   * Nets that become pins; every device net when left out. The supply and ground nets the
   * devices use (`supplyNets`) always become pins too, so a placed cell, LEF and the pad ring
   * can reach them.
   */
  ports?: string[];
  name?: string;
  /**
   * Bring every pin up to the top edge of the cell (above its routing channel), so a parent can
   * reach it from its own channel: how blocks are generated when they are placed as sub-cells.
   */
  portsOnTop?: boolean;
  /**
   * "row" (default): every device in one row under the routing channel. "2d-rows": PMOS in a
   * row above the channel (facing down), NMOS and the rest below it, neighbouring wells merged.
   * "symmetric": the `symmetry` constraint's pairs mirrored about its axis, in two rows mirrored
   * about one axis (PMOS over the channel) when the cell has PMOS and other devices, else in one;
   * a matched group that is a pair of the symmetry is split into halves either side of the axis
   * (`splitModgen`). Left out: symmetric when the cell has a vertical symmetry constraint, else "row".
   */
  floorplan?: Floorplan;
  /**
   * "optimized" (default): the devices are ordered and mirrored to keep the routing channel low
   * and its wires short (`core/layout-place.ts`). "schematic": in the schematic's order, PMOS first.
   */
  placement?: "optimized" | "schematic";
  /** The cell edge a pin goes on: E and W run the net's track out to that side, N its column up past the channel. */
  pinEdges?: Record<string, PinEdge>;
  /** Matched groups (modgens), symmetry and per-device overrides (`core/layout-constraints.ts`). */
  layoutConstraints?: LayoutConstraint[];
  /** RF: gate contacts at both ends of every single MOS strip's fingers (a device override can set it per transistor). */
  doubleGateContact?: boolean;
  /**
   * A cell made only of blocks: wrap them into rows no wider than this (nm), top row first,
   * every connection routed with the assisted router and each port on a pin at the N or S edge
   * (`core/layout-compose.ts`). Without it (and `blockRows`) the blocks stand in one row.
   */
  maxWidth?: number;
  /** A cell made only of blocks: its rows by instance name, top row first (`maxWidth` is then not needed). */
  blockRows?: string[][];
  /** Space between the blocks and the rows of `maxWidth` / `blockRows` (nm; default 6 µm). */
  blockGap?: number;
  /** A block's layout to place instead of generating one, by subcircuit (the cell's saved layout). */
  blockLayouts?: Record<string, LayoutCell>;
}

/**
 * Lays out every PDK device of a circuit (core `Circuit`, as produced from a schematic)
 * as parameterised cells, ties them together in a routing channel and labels every net. Ideal
 * sources and behavioural parts have no layout and are listed in `notes`.
 */
/** The most fingers or copies one device is drawn as (an LDO's pass device of a few thousand fingers fits). */
export const MAX_DRAWN_COPIES = 20_000;

/**
 * Why a device cannot be drawn: more fingers or copies than MAX_DRAWN_COPIES, or a width or length past
 * any die (a value a schematic kept with allowErrors, or an imported file), with what to do; null when it can.
 */
export function drawnSizeProblem(id: string, dev: PdkDevice, p: Record<string, number>): string | null {
  const fk = fingerKey(dev);
  const m = dev.params.m ? Math.max(1, Math.round(p.m ?? 1)) : 1;
  // A varactor pair's comb is drawn finger by finger too (nx).
  const combs = dev.params.nx ? Math.max(1, Math.round(p.nx ?? 1)) : 1;
  const copies = m * (fk ? Math.max(1, Math.round(p[fk] ?? 1)) : 1) * combs;
  if (!(copies <= MAX_DRAWN_COPIES)) return `${id} would be drawn as ${Number.isFinite(copies) ? copies.toLocaleString("en-US") : "endless"} fingers or copies (at most ${MAX_DRAWN_COPIES.toLocaleString("en-US")}): use wider fingers or fewer copies in parallel.`;
  for (const k of ["w", "l"]) {
    const v = p[k];
    if (v !== undefined && !(Math.abs(v) <= MAX_DIE_UM)) return `${id}'s ${k} is ${v} µm, past any die (at most ${MAX_DIE_UM} µm): give a size the chip can hold.`;
  }
  return null;
}

export function generateLayoutFromCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions = {}): LayoutCell {
  // A loop probe is a plain wire on the chip: its two nets are drawn as one.
  const cell = generateCell(joinProbeNets(circuit), env, opts, []);
  // A probe that joins one of the cell's pins to another net leaves it without a pin: say which, and why.
  const notes = pinsJoinedByProbes(circuit, [...(circuit.ports ?? []), ...(opts.ports ?? [])]).map(
    (j) => `${j.probes.join(", ")} joins ${j.pin} to ${j.into}: a loop probe is a wire on the chip, so ${j.pin} has no pin of its own (${j.into}'s pin carries it). To keep ${j.pin} as a pin, put the probe in a test bench that places this cell.`,
  );
  if (!notes.length) return cell;
  return { ...cell, notes: [...(cell.notes ?? []), ...notes] };
}

/**
 * A layout with pins below its top edge (a saved layout with pins on its W or E edge, or one
 * generated on its own, whose pins stand under its routing channel): the channel router reaches
 * pins only from above, and its channel would run over the layout's own metal.
 */
export function pinsOffTop(layout: LayoutCell): boolean {
  if (!layout.pins.length) return false;
  const top = Math.max(...layout.pins.map((q) => q.y2));
  if (layout.pins.some((q) => q.y2 !== top)) return true;
  const metalTop = Math.max(...flattenLayout(layout).shapes.filter((s) => s.layer !== "BOUNDARY" && !isOpaqueShape(s)).map((s) => s.y2));
  return metalTop > top;
}

/**
 * A cell that places a hardened macro, or a given layout with pins off its top edge
 * (`blockLayouts`, which only the composer routes to), and has devices of its own: the devices
 * moved into a block `<cell>_devices` (its ports the nets they share with the rest of the cell and
 * the cell's own ports), whose layout is generated here with the cell's options and constraints and
 * handed over in `blockLayouts`. Null when the cell has no such block or no devices of its own.
 */
function devicesBesideMacros(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions, trail: string[]): { circuit: Circuit; opts: GenerateOptions; note: string; id: string; inner: string[] } | null {
  const offChip = new Set(circuit.offChip ?? []);
  const subs = new Set((circuit.subcircuits ?? []).map((sc) => sc.name));
  const isMacro = (i: Circuit["instances"][number]) => {
    if (!("block" in i) || offChip.has(i.id)) return false;
    const given = opts.blockLayouts?.[i.block];
    return !!given && ((!subs.has(i.block) && !!given.foundry?.macro) || (subs.has(i.block) && !given.foundry && pinsOffTop(given)));
  };
  const asides = circuit.instances.filter(isMacro);
  if (!asides.length) return null;
  const devices = circuit.instances.filter((i) => "device" in i && !offChip.has(i.id));
  if (!devices.length) return null;
  const rest = circuit.instances.filter((i) => !devices.includes(i));
  const inside = devicesNets(circuit, devices);
  const outside = new Set<string>([...devicesNetsAll(rest), ...(circuit.ports ?? [])]);
  const globals = new Set([...(circuit.globals ?? []), "0", circuit.ground]);
  const ports = [...inside].filter((n) => outside.has(n) && !globals.has(n)).sort();
  let name = `${circuit.name}_devices`;
  while (subs.has(name) || opts.blockLayouts?.[name]) name += "_";
  const taken = new Set(circuit.instances.map((i) => i.id.toLowerCase()));
  let id = "XDEV";
  for (let k = 1; taken.has(id.toLowerCase()); k++) id = `XDEV${k}`;
  const sub = { name, ports, instances: devices as NonNullable<Circuit["subcircuits"]>[number]["instances"] };
  const inst = { id, block: name, nets: ports };
  const nets = blockNets(circuit, sub, inst);
  const subCircuit: Circuit = { ...circuit, name, instances: devices, ports, offChip: [], analyses: [] };
  const child = generateCell(subCircuit, env, { ...opts, name, ports: Object.keys(nets), portsOnTop: true, pinEdges: undefined, maxWidth: undefined, blockRows: undefined }, [...trail, circuit.name]);
  return {
    circuit: { ...circuit, instances: [...rest, inst], subcircuits: [...(circuit.subcircuits ?? []), sub] },
    opts: { ...opts, blockLayouts: { ...opts.blockLayouts, [name]: child } },
    id,
    // The nets only these devices use: the cell's own nets, not the block's private ones.
    inner: [...inside].filter((n) => !(n in nets)).sort(),
    note: `${devices.map((d) => d.id).join(", ")}: laid out as the block ${id} (${name}) beside ${asides.every((i) => !subs.has((i as { block: string }).block)) ? `the hardened macro${asides.length > 1 ? "s" : ""}` : `${asides.map((i) => i.id).join(", ")} (a layout with pins off its top edge, which only blocks are routed to)`}, so the cell is made of blocks; LVS compares them as the cell's own devices.`,
  };
}

/** The nets any instance connects to (devices' terminals, blocks' and other parts' nets). */
function devicesNetsAll(instances: Circuit["instances"]): string[] {
  return instances.flatMap((i) => ("conn" in i && i.conn ? Object.values(i.conn as Record<string, string>) : "nets" in i && Array.isArray(i.nets) ? (i.nets as string[]) : []));
}

/** The nets a block's sub-cell brings out: its ports, then the ground and global nets it uses. */
export function blockNets(circuit: Circuit, sub: NonNullable<Circuit["subcircuits"]>[number], inst: { nets: string[] }): Record<string, string> {
  const nets: Record<string, string> = {};
  sub.ports.forEach((p, k) => (nets[p] = inst.nets[k] ?? circuit.ground));
  const globals = new Set(circuit.globals ?? []);
  // The supplies the block's devices use, also inside its own blocks.
  for (const n of devicesNets(circuit, sub.instances, [sub.name])) {
    if (n in nets) continue;
    if (n === "0" || n === circuit.ground) nets[n] = circuit.ground;
    else if (globals.has(n)) nets[n] = n;
  }
  return nets;
}

/**
 * A block's nets also under the spelling its given layout's pins use: net names are case-blind,
 * as in SPICE and the foundry decks, so a layout read from a GDS with a pin VDD is the
 * schematic's vdd, not a net of its own.
 */
export function caseBlindNets(nets: Record<string, string>, ports: string[]): Record<string, string> {
  const lower = new Map(Object.keys(nets).map((k) => [k.toLowerCase(), k]));
  let out = nets;
  for (const p of ports) {
    const k = p in nets ? undefined : lower.get(p.toLowerCase());
    if (k !== undefined) out = { ...out, [p]: nets[k] };
  }
  return out;
}

/** A unit's shapes, columns and devices mirrored left to right about x = 0 (orientation MY). */
export function mirrorUnitX(u: Unit): Unit {
  const m = <T extends Box>(b: T): T => ({ ...b, x1: -b.x2, x2: -b.x1 });
  return {
    ...u,
    // A 45° shape (an inductor's coil) keeps its outline.
    shapes: u.shapes.map((s) => withMappedPoints(s, m(s), (x, y) => ({ x: -x, y }))),
    columns: u.columns.map((c) => ({ ...c, x1: -c.x2, x2: -c.x1 })),
    devices: u.devices.map((d) => ({ ...d, bbox: m(d.bbox), orientation: "MY" as const })),
  };
}

const deviceConstraintsOf = (cs: LayoutConstraint[] | undefined) => new Map((cs ?? []).filter((c): c is DeviceConstraint => c.kind === "device").map((c) => [c.device, c]));

export interface BuiltUnits {
  units: Unit[];
  notes: string[];
  library: Record<string, LayoutCell>;
  withheld: Set<string>;
}

/**
 * The PCells of a circuit's devices and blocks, unplaced: modgens for its matched groups, then
 * matched pairs, then each remaining device (with its per-device overrides), then the blocks.
 * `only` keeps the devices and blocks of those instance ids (the ECO's regenerate).
 */
export function buildUnits(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions, trail: string[] = [], only?: Set<string>): BuiltUnits {
  const pdk = env.pdk;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  const notes: string[] = [];
  const mos: MosSpec[] = [];
  const others: { inst: DeviceInstance; dev: PdkDevice }[] = [];
  const scope = chipScope(circuit);
  if (!only) {
    for (const p of scope.chip) notes.push(`${p.id}: no physical layout (${p.what} inside the cell; the chip needs a real one)`);
    for (const p of scope.testbench) notes.push(`${p.id}: no physical layout (${p.what}, testbench)`);
  }
  // A value the package withholds (the models have it, its layout breaks a foundry rule) is drawn, but as a placeholder, and said so.
  const withheld = new Set<string>();
  for (const inst of circuit.instances) {
    if (!("device" in inst) || (only && !only.has(inst.id))) continue;
    const dev = findDevice(pdk, inst.device);
    const tooLarge = drawnSizeProblem(inst.id, dev, paramsOf(dev, inst));
    if (tooLarge) throw new Error(tooLarge);
    for (const [k, def] of Object.entries(dev.params)) {
      const v = inst.params?.[k] ?? def.default;
      if (!def.withheld?.values.includes(v)) continue;
      withheld.add(inst.id);
      notes.push(`${inst.id}: ${paramValueProblem(pdk, dev.id, k, v, { fixedCell: false })} This one is drawn as a placeholder, not for tapeout.`);
    }
    if (dev.kind === "nmos" || dev.kind === "pmos") {
      const spec = mosSpec(pdk, inst, dev, rules, circuit.ground);
      if (spec.bulkDefaulted) notes.push(`${inst.id}: its bulk pin is not connected, so its ${spec.kind === "pmos" ? `N-well is tied to its source (${spec.b || "no net"})` : `body is the substrate (${spec.b})`}. Connect the bulk in the schematic; LVS compares the bulk the schematic gives.`);
      mos.push(spec);
    }
    else others.push({ inst, dev });
  }

  const constraints = opts.layoutConstraints ?? [];
  const devC = deviceConstraintsOf(constraints);
  const groups = constraints.filter((c): c is MatchedGroupConstraint => c.kind === "matched-group");
  const units: Unit[] = [];
  const used = new Set<string>();
  const oriented = (u: Unit, ids: string[]) => {
    const o = ids.map((id) => devC.get(id)?.orientation).find((x) => x && x !== "R0");
    if (!o) return u;
    if (o === "MY") return mirrorUnitX(u);
    notes.push(`${ids.join(", ")}: orientation ${o} is not drawn by the generator (every terminal must face the routing channel); it is drawn R0. Turn or mirror it after generating, then route it from the ratsnest.`);
    return u;
  };

  const split = splitOf(opts);
  // A matched pair that the symmetric floorplan also mirrors is split about its axis.
  const sym = !only && floorplanOf(opts) === "symmetric" ? verticalSymmetry(constraints) : undefined;
  const symPairs = new Set((sym?.pairs ?? []).flatMap(([a, b]) => (a === b ? [] : [`${a}|${b}`, `${b}|${a}`])));
  // Matched groups of transistors: one modgen each.
  for (const grp of groups) {
    const members = grp.devices.map((id) => mos.find((s) => s.id === id));
    if (!members.some(Boolean)) continue;
    if (members.some((m) => !m)) {
      if (!only) notes.push(`${grp.id}: ${grp.devices.filter((_, i) => !members[i]).join(", ")} ${grp.devices.length - members.filter(Boolean).length > 1 ? "are" : "is"} not a transistor of this cell; a MOS modgen holds transistors only. Edit the group.`);
      continue;
    }
    const split = members.find((m) => pdk.layout?.devices?.[m!.device]?.splitFingers);
    if (split) {
      if (!only) notes.push(`${grp.id}: ${split!.id} is drawn one finger per strip (no poly may join two of its gates), so it cannot share a modgen; its group is drawn one device at a time. Match it by hand, or use another transistor.`);
      continue;
    }
    if (members.length < 2 || members.some((m) => used.has(m!.id))) {
      notes.push(`${grp.id}: a matched group needs two or more devices, each in one group only. Edit the group.`);
      continue;
    }
    try {
      const specs = members as MosSpec[];
      const wMin = findDevice(pdk, specs[0].device).params.w?.min;
      const mg = { dummies: grp.dummies ?? !!opts.addDummies, guard: grp.guardRing ?? !!opts.guardRings, tie: opts.bodyTies !== false, ...(split ? { split } : {}), group: grp.id, minFingerW: wMin ? Math.round(wMin * 1000) : undefined };
      let unsplit: string | undefined;
      if (specs.length === 2 && symPairs.has(`${specs[0].id}|${specs[1].id}`)) {
        const halves = splitModgen(rules, specs, grp.pattern, mg);
        if (halves.units) {
          units.push(...halves.units);
          for (const s of specs) used.add(s.id);
          continue;
        }
        unsplit = halves.why;
      }
      units.push(oriented(mosModgen(rules, specs, grp.pattern, mg), grp.devices));
      for (const s of specs) used.add(s.id);
      if (unsplit) notes.push(`${grp.id}: ${unsplit} It is drawn whole, centred on the axis only when it is the one self-symmetric unit.`);
    } catch (e) {
      notes.push(`${grp.id}: ${(e as Error).message} Its devices are drawn one by one.`);
    }
  }

  // The second ring of a double guard ring: on the supply around an NMOS, on ground around a PMOS.
  const supply = supplyNets(circuit).find((n) => n !== circuit.ground && n !== "0");
  const outerRing = (kind: "nmos" | "pmos", ids: string[]) => {
    if (opts.guardRings !== "double") return undefined;
    const net = kind === "nmos" ? supply : circuit.ground;
    if (!net) {
      notes.push(`${ids.join(", ")}: a double guard ring needs a supply net for its N-well ring, and the circuit has none; one ring is drawn. Add a global supply net (vdd) or use single rings.`);
      return undefined;
    }
    return { net };
  };
  const tie = opts.bodyTies !== false;
  const style = opts.matchPairs === "interdigitated" ? "interdigitated" : "common-centroid";
  if (opts.matchPairs) {
    for (const [a, b] of findPairs(mos.filter((s) => !used.has(s.id) && !devC.has(s.id) && !pdk.layout?.devices?.[s.device]?.splitFingers))) {
      units.push(mosStrip(rules, [a, b], pairOrder(a.nf, style), { dummies: !!opts.addDummies, guard: !!opts.guardRings, tie, outerRing: outerRing(a.kind, [a.id, b.id]), ...(split ? { split } : {}) }));
      used.add(a.id);
      used.add(b.id);
    }
  }
  const rest = mos.filter((s) => !used.has(s.id)).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "pmos" ? -1 : 1));
  for (const sp of rest) {
    const dc = devC.get(sp.id);
    // A device whose marker keeps other diffusion away (a native transistor) gets its tie as a ring that far out.
    const ringClear = rules.deviceRingClear?.[sp.device];
    const guard = (dc?.guardRing ?? !!opts.guardRings) || (!!ringClear && tie);
    const o = { dummies: dc?.dummies ?? !!opts.addDummies, guard, tie, doubleGate: dc?.doubleGateContact ?? !!opts.doubleGateContact, outerRing: guard ? outerRing(sp.kind, [sp.id]) : undefined, ...(ringClear ? { ringClear } : {}), ...(split ? { split } : {}) };
    if (o.dummies && o.doubleGate) {
      notes.push(`${sp.id}: dummies are not drawn with gate contacts at both ends (both gate bars run past the strip's ends, where a dummy's gate contact goes). Clear one of the two for this device.`);
      o.dummies = false;
    }
    // A transistor no poly may join two gates of (`splitFingers`): one strip per finger and copy.
    if (sp.nf > 1 && pdk.layout?.devices?.[sp.device]?.splitFingers) {
      if (dc?.folds && dc.folds > 1) notes.push(`${sp.id}: drawn one finger per strip, so its folds are not used.`);
      for (let k = 0; k < sp.nf; k++) units.push(oriented(mosStrip(rules, [{ ...sp, nf: 1 }], [0], { ...o, dummies: false }), [sp.id]));
      continue;
    }
    let u: Unit | null = null;
    if (dc?.folds && dc.folds > 1) {
      try {
        u = mosFolded(rules, sp, dc.folds, o);
      } catch (e) {
        notes.push(`${sp.id}: ${(e as Error).message} It is drawn in one row.`);
      }
    }
    u ??= mosStrip(rules, [sp], Array(sp.nf).fill(0), o);
    if (dc?.isolatedWell && sp.kind === "nmos") notes.push(`${sp.id}: an isolated well for an NMOS needs a deep N-well (or N-buried layer) around a P-well of its own. Latchworks has no deep N-well layer yet, so it neither draws nor extracts one, and this NMOS is laid out on the common substrate. Clear "isolated well" on ${sp.id}, or isolate it by hand in the foundry's own editor and check it with the foundry decks.`);
    units.push(oriented(u, [sp.id]));
  }
  if (!tie && !only) {
    const bare = mos.filter((s) => !(devC.get(s.id)?.guardRing ?? groups.find((g) => g.devices.includes(s.id))?.guardRing ?? !!opts.guardRings)).map((s) => s.id);
    if (bare.length) notes.push(`Body ties are off: ${bare.join(", ")} ${bare.length > 1 ? "are" : "is"} drawn without a substrate or N-well tap. Draw the taps (or turn on guard rings) before sign-off; until then DRC flags the tap distance and LVS each bulk left open.`);
  }

  // Passives, bipolars and foundry cells: one unit per multiplier copy.
  const passive = new Map<string, Unit[]>();
  for (const { inst, dev } of others) {
    const p = paramsOf(dev, inst);
    const nets = Object.fromEntries(dev.pins.map((pin) => [pin.name, inst.conn[pin.name] ?? (pin.role === "substrate" ? circuit.ground : "")]));
    // A device without a multiplier (a package inductor) is one copy whatever m an instance carries, as it simulates.
    const m = dev.params.m ? Math.max(1, Math.round(p.m ?? 1)) : 1;
    const wNm = Math.max(snap((p.w ?? 1) * 1000), 2 * lam), lNm = Math.max(snap((p.l ?? 1) * 1000), 2 * lam);
    let cellId = pdk.layout?.devices?.[dev.id]?.cell;
    // A foundry cell has one size: another size is drawn as a placeholder, and said so.
    const off = cellId ? foundryCellMismatch(pdk, cellId, p) : [];
    if (cellId && off.length) {
      notes.push(`${inst.id}: ${off.join(", ")}: the foundry ships ${dev.label ?? dev.id} as a fixed cell of that size only, so this one is a placeholder. Set ${off.length > 1 ? "those parameters" : "that parameter"} to the cell's value (use the multiplier for more), or replace it with the foundry's own cell before tapeout.`);
      cellId = undefined;
    }
    const dc = devC.get(inst.id);
    let legs = dev.kind === "resistor" && dc?.folds && dc.folds > 1 ? Math.round(dc.folds) : 0;
    const slot = pdk.layout?.devices?.[dev.id]?.contactSlot;
    const diffBody = pdk.layout?.devices?.[dev.id]?.diffusionBody;
    if (legs && (slot || diffBody)) {
      notes.push(`${inst.id}: ${dev.label ?? dev.id} is drawn straight: ${slot ? "its heads hold the foundry's slot contacts" : "its body is diffusion"}, and the generator folds poly bodies only. Clear its folds, or split it into segments in series (realize with sizing.maxL), which stand side by side.`);
      legs = 0;
    }
    if (legs && lNm / legs <= wNm) {
      notes.push(`${inst.id}: ${legs} legs of ${(lNm / legs / 1000).toFixed(3)} µm would be shorter than the body is wide; it is drawn straight. Use fewer legs.`);
      legs = 0;
    }
    // The foundry's own PCell, when the package names one and it can be drawn here; else ours, and said why.
    let pcellChild: LayoutCell | null = null;
    const pc = !cellId && opts.pcells === true ? resolvePcell(pdk, dev.id, p) : null;
    if (pc && "record" in pc) {
      try {
        pcellChild = pcellLayoutCell(pdk, dev, pc.record, p);
      } catch (e) {
        notes.push(pcellFallbackNote(inst.id, dev, pdk, { note: (e as Error).message }));
      }
    } else if (pc) notes.push(pcellFallbackNote(inst.id, dev, pdk, pc));
    const list: Unit[] = [];
    for (let k = 0; k < m; k++) {
      const unitId = inst.id;
      const devLayout = pdk.layout?.devices?.[dev.id];
      if (cellId || pcellChild) list.push(foundryUnit(pdk, rules, k ? `${inst.id}_${k + 1}` : inst.id, inst.id, dev, nets, pcellChild ?? cellId!, m));
      else if (dev.kind === "resistor" && diffBody?.layer === "NWELL") list.push(wellResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, diffBody, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor" && diffBody) list.push(diffResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, diffBody, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      // A long one stands upright, so a resistor split into segments in series packs side by side.
      else if (dev.kind === "resistor" && slot) list.push(slotResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, slot, devLayout?.tieGap ?? 0, lNm >= SLOT_UPRIGHT_NM));
      else if (dev.kind === "resistor" && legs) list.push(serpentineResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, legs, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor") list.push(resistorUnit(rules, unitId, dev, nets, wNm, lNm, p, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      else if (dev.kind === "capacitor") {
        const rec = devLayout?.mim;
        const vrec = devLayout?.mosVaractor, prec = devLayout?.varactorPair;
        list.push(rec ? mimUnit(rules, unitId, dev, nets, wNm, lNm, p, rec) : vrec ? mosVaractorUnit(rules, unitId, dev, nets, wNm, lNm, p, vrec) : prec ? pairVaractorUnit(rules, unitId, dev, nets, wNm, lNm, p, prec) : capacitorUnit(rules, unitId, dev, nets, wNm, lNm, p));
      } else if (dev.kind === "inductor") {
        const rec = devLayout?.spiral;
        if (!rec) {
          if (!k) notes.push(`${inst.id}: the ${pdk.manifest?.name ?? pdk.id} package does not say how to draw ${dev.label ?? dev.id} (layout.devices.${dev.id}.spiral), so it has no layout. Add it to the package, or lay the coil out by hand (Layout → RF → RF Device).`);
          continue;
        }
        try {
          list.push(inductorUnit(pdk, rules, unitId, dev, nets, p, rec));
        } catch (e) {
          if (!k) notes.push(`${inst.id}: ${(e as Error).message}`);
        }
      } else if (dev.kind === "diode") {
        const rec = devLayout?.junction, sch = devLayout?.schottky;
        list.push(sch ? schottkyUnit(rules, unitId, dev, nets, wNm, lNm, p, sch, circuit.ground) : rec ? junctionDiodeUnit(rules, unitId, dev, nets, wNm, lNm, p, rec, devLayout?.tieGap ?? 0) : diodeUnit(rules, unitId, dev, nets, wNm, lNm, p));
      } else list.push(bipolarUnit(rules, unitId, dev, nets, p));
    }
    if (off.length) for (const u of list) for (const d of u.devices) d.placeholder = true;
    // A value the package signs the device off without (`signoffExcept`): drawn as the foundry does, but unproven, and said so.
    const except = !off.length && !cellId ? signoffExceptionAt(pdk, dev.id, p) : null;
    if (except) {
      notes.push(`${inst.id}: not proven at this size. ${except} Use another size before tapeout, or check this one with the foundry's decks and accept what they report.`);
      for (const u of list) for (const d of u.devices) d.placeholder = true;
    }
    passive.set(inst.id, list.map((u) => (dc?.orientation === "MY" ? mirrorUnitX(u) : u)));
  }
  // Matched groups of passives: their unit cells in a common-centroid or interdigitated order.
  for (const grp of groups) {
    if (!grp.devices.some((id) => passive.has(id))) continue;
    if (!grp.devices.every((id) => passive.has(id)) || grp.devices.length < 2) {
      if (!only) notes.push(`${grp.id}: a matched group of passives needs two or more resistors or capacitors of this cell, and nothing else. Edit the group.`);
      continue;
    }
    const lists = grp.devices.map((id) => passive.get(id)!);
    const kinds = new Set(lists.map((l) => l[0].devices[0]?.kind));
    if (kinds.size > 1) {
      notes.push(`${grp.id}: resistors and capacitors cannot be matched together. Split the group.`);
      continue;
    }
    // MIM capacitors alike: a 2D array, its columns side by side (layout-cap-array.ts).
    if (grp.pattern === "common-centroid-2d") {
      const devs = lists.map((l) => l[0].devices[0]);
      const pdev = pdk.devices.find((d) => d.id === devs[0].device);
      const rec = pdk.layout?.devices?.[devs[0].device]?.mim;
      const kind = devs[0].kind;
      const why = kind !== "capacitor"
        ? `a 2D common-centroid array is drawn for MOS transistors (a modgen) and MIM capacitors only, not for ${kind === "npn" || kind === "pnp" ? "bipolar transistors (foundry cells)" : `${kind}s`}`
        : pdev ? capArrayProblem(devs, !!rec, pinOfRole(pdev, "plus") ?? "plus") : "the device is not in the package";
      if (!why && pdev && rec) {
        const counts = lists.map((l) => l.length);
        const shape = capArrayShape(counts.reduce((a, b) => a + b, 0));
        const grid = capArrayOrder(counts, shape.rows, shape.cols);
        const members = grp.devices.map((id, i) => ({ id, nets: devs[i].nets, m: devs[i].m, units: counts[i] }));
        const cols = mimArrayUnits(rules, pdev, rec, devs[0].w * 1000, devs[0].l * 1000, members, grid, grp.id);
        if (grp.dummies) notes.push(`${grp.id}: a capacitor array is drawn without dummy units; ring it with dummies by hand if the foundry asks for them.`);
        if (grp.guardRing) notes.push(`${grp.id}: a guard ring is drawn around transistors only; tie the passives' substrate with taps.`);
        notes.push(`${grp.id}: ${grp.devices.join(", ")} in a ${grid.rows} × ${grid.cols} common-centroid array of ${counts.reduce((a, b) => a + b, 0)} units.`);
        passive.set(grp.devices[0], cols);
        for (const id of grp.devices.slice(1)) passive.set(id, []);
        continue;
      }
      notes.push(`${grp.id}: ${why}; it is matched in one row (1D common centroid) instead.${kind === "npn" || kind === "pnp" ? " For the 3 × 3 array of a bandgap, move the units into place after generating and route them from the ratsnest." : ""}`);
    }
    if (grp.pattern === "interdigitated" && lists.every((l) => l.length < 2)) notes.push(`${grp.id}: ${oneUnitFix([...kinds][0])} Its devices are drawn one by one.`);
    const order = modgenOrder(lists.map((l) => l.length), grp.pattern === "interdigitated" ? "interdigitated" : "common-centroid", false);
    const next = lists.map(() => 0);
    const seq = order.map((i) => lists[i][next[i]++]);
    for (const u of seq) for (const d of u.devices) d.modgen = grp.id;
    const dummy = (grp.dummies ?? false) && [...kinds][0] === "resistor";
    if (grp.dummies && !dummy) notes.push(`${grp.id}: dummies are drawn for resistors only.`);
    if (grp.guardRing) notes.push(`${grp.id}: a guard ring is drawn around transistors only; tie the passives' substrate with taps.`);
    const out = dummy ? [dummyResistor(rules, seq[0]), ...seq, dummyResistor(rules, seq[seq.length - 1])] : seq;
    passive.set(grp.devices[0], out);
    for (const id of grp.devices.slice(1)) passive.set(id, []);
  }
  for (const list of passive.values()) units.push(...list);

  // Blocks of subcircuits this circuit defines: each is generated once as a sub-cell with its
  // pins on top, and placed like a device, its pins standing in for risers.
  const library: Record<string, LayoutCell> = {};
  const bySub = new Map<string, LayoutCell>();
  const subs = new Map((circuit.subcircuits ?? []).map((sc) => [sc.name, sc]));
  for (const inst of circuit.instances) {
    if (!("block" in inst) || (only && !only.has(inst.id))) continue;
    const sub = subs.get(inst.block);
    if (!sub) {
      // A hardened macro given as the block's layout (`blockLayouts`, its placement abstract from
      // core/layout-macro.ts) is placed as it is, its pins joined to the nets of the block's ports.
      const macro = opts.blockLayouts?.[inst.block];
      if (macro?.foundry?.macro && !(circuit.offChip ?? []).includes(inst.id)) {
        const ports = rawSubcktPorts(circuit.rawSubckts ?? [], inst.block);
        const m = macroBlockNets(macro, ports ?? [], inst.nets);
        if (!ports) notes.push(`${inst.id}: no .subckt ${inst.block} among the cell's SPICE views, so its pins cannot be matched to the schematic's nets. Give the block the macro's model view (cli view --macro, MCP patch_schematic set_view with macro).`);
        else if (m.missing.length) notes.push(`${inst.id}: the macro ${macro.name} has no pin for port${m.missing.length > 1 ? "s" : ""} ${m.missing.join(", ")} of ${inst.block}, so ${m.missing.length > 1 ? "they stay" : "it stays"} open. Harden the macro again from the RTL the block's view was made from.`);
        library[macro.name] = macro;
        units.push(blockUnit(macro, inst.id, m.nets));
        continue;
      }
      // A block netlisted from a SPICE view (a hardened macro's model, an extracted view) has no
      // schematic to generate from: it is left out, and LVS reports it (`unplacedRawBlocks`).
      if (!only && inst.touchstone === undefined && !(circuit.offChip ?? []).includes(inst.id)) notes.push(`${inst.id}: ${inst.block} is netlisted from a SPICE view, so there is nothing to generate it from; it is left out of this layout. Place its layout (a hardened macro's GDS, the cell's saved layout) by hand, or mark ${inst.id} off-chip.`);
      continue;
    }
    if (trail.includes(sub.name) || trail.length > 16) throw new Error(`Block ${inst.id} (${sub.name}) contains itself. Remove that block from its own schematic.`);
    const nets = blockNets(circuit, sub, inst);
    let child = bySub.get(sub.name) ?? opts.blockLayouts?.[sub.name];
    if (child) {
      bySub.set(sub.name, child);
      library[child.name] = child;
    } else {
      const subCircuit: Circuit = { ...circuit, name: sub.name, instances: sub.instances, ports: sub.ports, offChip: [], analyses: [] };
      child = generateCell(subCircuit, env, { ...opts, ...(wiringOf(opts) === "devices-only" ? { wiring: "no-channel" as const } : {}), name: sub.name, ports: Object.keys(nets), portsOnTop: true, floorplan: "row", pinEdges: undefined, layoutConstraints: undefined, maxWidth: undefined, blockRows: undefined }, [...trail, circuit.name]);
      library[sub.name] = child;
      bySub.set(sub.name, child);
    }
    units.push(blockUnit(child, inst.id, caseBlindNets(nets, child.ports)));
  }
  if (wiringOf(opts) === "devices-only") return { units: units.map((u) => (u.ref && !u.library ? u : bareUnit(u, lam))), notes, library, withheld };
  return { units, notes, library, withheld };
}

const splitOf = (opts: GenerateOptions): DiffusionSplit | undefined => (opts.diffusion === "per-finger" ? "fingers" : opts.diffusion === "per-device" ? "devices" : undefined);

/**
 * A unit without its risers (devices-only wiring): each column is reached on the metal-2 pad at
 * its foot (`Column.at`). Where the riser joined two of the unit's own pads on its way up (a tie
 * row to its end tie, a lower modgen row's hop), the riser stays between them; a column with no
 * pad keeps a stub of riser.
 */
export function bareUnit(u: Unit, lam: number): Unit {
  const riser = (s: LayoutRect) => s.layer === "MET2" && s.role === "riser" && s.y2 === u.yMax;
  const shapes = u.shapes.filter((s) => !riser(s));
  const columns = u.columns.map((c) => {
    const inCol = (s: LayoutRect) => s.x1 < c.x2 && s.x2 > c.x1 && s.y2 > c.y1 && s.y1 < u.yMax && (s.net === undefined || s.net === c.net);
    const pads = shapes.filter((s) => s.layer === "MET2" && inCol(s));
    const cuts = shapes.filter((s) => s.layer === "VIA2" && inCol(s));
    const foot = pads.reduce<LayoutRect | undefined>((m, s) => (!m || s.y1 < m.y1 ? s : m), undefined);
    const hi = Math.max(...pads.map((s) => s.y2), ...cuts.map((s) => s.y2 + lam));
    // The pad must hold the column's pin (its width, 4 lambda high) and reach whatever the riser joined.
    const lo = foot ? Math.max(foot.y1, c.y1) : c.y1;
    if (!foot || hi > foot.y2 || foot.x1 > c.x1 || foot.x2 < c.x2 || foot.y2 - lo < 4 * lam) {
      shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: c.y1, x2: c.x2, y2: Math.min(u.yMax, Math.max(foot ? hi : 0, c.y1 + 4 * lam)), net: c.net, role: "strap" });
      return { ...c, at: snap(c.y1 + 2 * lam) };
    }
    return { ...c, at: snap(lo + 2 * lam) };
  });
  const top = bboxOf(shapes).y2;
  return { ...u, shapes, columns, devices: u.devices.map((d) => ({ ...d, bbox: { ...d.bbox, y2: Math.min(d.bbox.y2, top) } })) };
}

/**
 * A placed sub-cell as a unit: the child's flattened shapes (for spacing), its pins as risers. A
 * pin of the child's layout that the block does not bring out (a saved layout's pin on a net its
 * own test bench probed) stays the instance's own net (`X1/n1`): left unnamed, it would take
 * whatever name the parent's geometry gives it.
 */
export function blockUnit(child: LayoutCell, id: string, given: Record<string, string>): Unit {
  // A macro's pins are hooked up from `nets` (`hookUpMacro`), so its unused ones get no entry.
  const own = child.foundry?.macro ? [] : child.ports.filter((p) => !(p in given));
  const nets = { ...Object.fromEntries(own.map((p) => [p, `${id}/${p}`])), ...given };
  const ref: LayoutRef = { id, cell: child.name, x: 0, y: 0, rot: 0, nets };
  const flat = flattenLayout({ ...child });
  const top = Math.max(...child.pins.map((p) => p.y2), 0);
  return {
    shapes: flat.shapes.filter((x) => x.layer !== "BOUNDARY"),
    columns: child.pins.map((p) => ({ net: nets[p.net] ?? p.net, pins: [], x1: p.x1, x2: p.x2, y1: p.y1 })),
    devices: flat.devices,
    yMax: top,
    ref,
  };
}

/**
 * A dummy beside a matched resistor array: the resistor unit's own poly (heads, body and bends)
 * at the same place in the same footprint, so the array's outer units see the same neighbours at
 * the same pitch as the inner ones. It has no contacts, no resistor marker and no net (floating
 * poly), so it is no device for LVS.
 */
export function dummyResistor(rules: DrcRules, like: Unit): Unit {
  const shapes: LayoutRect[] = like.shapes
    .filter((s) => s.layer === "POLY")
    .map((s) => ({ id: newShapeId(), layer: "POLY", x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, role: "dummy" }));
  if (!shapes.length) {
    const lam = rules.lambda;
    shapes.push({ id: newShapeId(), layer: "POLY", x1: 0, y1: -6 * lam, x2: 4 * lam, y2: -4 * lam, role: "dummy" });
  }
  return { shapes, columns: [], devices: [], yMax: like.yMax, extent: bboxOf(like.shapes) };
}

/** A column as placed: where its riser meets the channel (`ay`), and whether it hangs down from a row above. */
export interface PlacedColumn extends Column {
  ay: number;
  down?: boolean;
}

export interface Placement {
  shapes: LayoutRect[];
  columns: PlacedColumn[];
  devices: LayoutDevice[];
  refs: LayoutRef[];
  library: Record<string, LayoutCell>;
}

/**
 * The gap two neighbouring units need: the well spacing when both have a well, and past a marker
 * layer the exporter draws around one unit's devices but not the other's (a thick-oxide or native
 * marker), its grow plus its spacing, so the neighbour stays outside it. 0 when neither applies.
 */
export function wellGapBetween(rules: DrcRules, a: Unit, b: Unit | undefined, mergedWell = false): number {
  if (!b) return 0;
  // Wells the row joins into one (`mergedWell`) need no gap between them; their markers and metal still do.
  const wells = !mergedWell && a.shapes.some((s) => s.layer === "NWELL") && b.shapes.some((s) => s.layer === "NWELL");
  const wellGap = wells ? Math.max(rules.minSpacing.NWELL ?? 0, ...[...a.devices, ...b.devices].map((d) => rules.deviceWellSpacing?.[d.device] ?? 0)) : 0;
  // A marker with a `clear` stays inside the device's own guard ring, which the unit holds.
  const markers = (u: Unit) => u.devices.flatMap((d) => (rules.deviceMarkers?.[d.device] ?? []).filter((m) => !m.inside));
  const ma = markers(a), mb = markers(b);
  const has = (ms: typeof ma, layer: string) => ms.some((m) => m.layer === layer);
  // A marker both units draw joins across the gap; one only one draws must end before the other.
  const markerGap = Math.max(0, ...[...ma.filter((m) => !has(mb, m.layer)), ...mb.filter((m) => !has(ma, m.layer))].map((m) => m.grow + m.spacing));
  return Math.max(wellGap, markerGap, edgeGapBetween(rules, a, b));
}

/**
 * The gap the layers drawn at two neighbouring units' facing edges need: each layer's spacing (or
 * notch, on one net) less how far each shape stands in from its unit's edge. Top metals space wider
 * than the row's 10 lambda (IHP's TopMetal1: 1.64 µm, two MIM capacitors' plate landings).
 */
function edgeGapBetween(rules: DrcRules, a: Unit, b: Unit): number {
  const ba = a.extent ?? bboxOf(a.shapes), bb = b.extent ?? bboxOf(b.shapes);
  const reach = Math.max(0, ...Object.values(rules.minSpacing).map((v) => v ?? 0), ...(rules.wideSpacing ?? []).map((r) => r.value));
  if (!reach) return 0;
  // Rows put every unit's yMax on one line.
  // Wells are the well gap's (none where the row joins them); keep-outs and fill are not drawn metal.
  const near = (u: Unit, x: (r: LayoutRect) => boolean) => u.shapes.filter((r) => r.role !== "keepout" && r.role !== "fill" && r.role !== "well" && r.layer !== "NWELL" && rules.minSpacing[r.layer] && x(r));
  const right = near(a, (r) => r.x2 > ba.x2 - reach), left = near(b, (r) => r.x1 < bb.x1 + reach);
  let need = 0;
  for (const r of right) {
    const ry1 = r.y1 - a.yMax, ry2 = r.y2 - a.yMax;
    for (const l of left) {
      if (l.layer !== r.layer) continue;
      const sp = spacingBetween(rules, r.layer, r, l);
      if (Math.min(ry2, l.y2 - b.yMax) - Math.max(ry1, l.y1 - b.yMax) <= -sp) continue;
      need = Math.max(need, sp - (ba.x2 - r.x2) - (l.x1 - bb.x1));
    }
  }
  return need;
}

/** Puts a unit's shapes, columns, devices and placement into `out`, moved by (dx, dy) and, for a row above the channel, mirrored top to bottom. */
export function putUnit(out: Placement, u: Unit, dx: number, dy: number, flipY = false) {
  const fy = (y: number) => (flipY ? -y : y);
  const mv = (b: Box): Box => ({ x1: b.x1 + dx, x2: b.x2 + dx, y1: Math.min(fy(b.y1), fy(b.y2)) + dy, y2: Math.max(fy(b.y1), fy(b.y2)) + dy });
  for (const c of u.columns) out.columns.push({ ...c, x1: c.x1 + dx, x2: c.x2 + dx, y1: fy(c.y1) + dy, ay: fy(u.yMax) + dy, ...(c.at !== undefined ? { at: fy(c.at) + dy } : {}), ...(flipY ? { down: true } : {}) });
  if (u.ref) out.refs.push({ ...u.ref, x: dx, y: dy });
  if (u.library) out.library[u.library.name] = u.library;
  if (!u.ref || u.library) for (const s of u.shapes) if (s.role !== "keepout") out.shapes.push(withMappedPoints(s, mv(s), (x, y) => ({ x: x + dx, y: fy(y) + dy })));
  for (const d of u.ref && !u.library ? [] : u.devices) {
    const existing = out.devices.find((e) => e.id === d.id);
    if (existing) {
      existing.bbox = bboxOf([existing.bbox, mv(d.bbox)]);
      continue;
    }
    out.devices.push({ ...d, bbox: mv(d.bbox) });
  }
}

/** The floorplan a generation uses: the one asked for, else symmetric when the cell has a vertical symmetry constraint, else one row. */
export function floorplanOf(opts: Pick<GenerateOptions, "floorplan" | "layoutConstraints">): Floorplan {
  return opts.floorplan ?? (verticalSymmetry(opts.layoutConstraints ?? []) ? "symmetric" : "row");
}

/** The first vertical symmetry constraint: the one the symmetric floorplan mirrors about. */
function verticalSymmetry(constraints: readonly { kind: string }[]): SymmetryConstraint | undefined {
  return constraints.find((c): c is SymmetryConstraint => c.kind === "symmetry" && (c as SymmetryConstraint).axis === "vertical");
}

/**
 * A matched pair of the symmetric floorplan's symmetry split into two modgens of half the fingers
 * each, placed either side of the axis: the right one is the left one mirrored with the devices
 * swapped (ABBA | BAAB), so the pair's nets mirror and, with a common-centroid pattern, each
 * device's centroid is on the axis (a comparator's input pair, latch and loads stacked about one
 * axis instead of side by side). Each device's finger count is doubled (each finger half as wide)
 * until it splits evenly and each half draws in the pattern.
 */
export function splitModgen(rules: DrcRules, specs: MosSpec[], pattern: ModgenPattern, opts: Parameters<typeof mosModgen>[3]): { units?: Unit[]; why?: string } {
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const minW = Math.max(rules.minWidth.DIFF ?? 3 * rules.lambda, opts.minFingerW ?? 0);
  // Widths per finger in a whole ratio are drawn as fingers of the narrowest, as mosModgen does.
  const wMin = Math.min(...specs.map((s) => s.wf));
  let eff = specs.every((s) => s.wf % wMin === 0) ? specs.map((s) => (s.wf === wMin ? s : { ...s, nf: s.nf * (s.wf / wMin), wf: wMin })) : specs;
  if (eff.some((s) => s.nf % 2)) {
    if (!eff.every((s) => s.wf % (2 * grid) === 0 && s.wf / 2 >= minW)) return { why: `to split it about the symmetry's axis each device needs an even finger count (nf × m), and its fingers are too narrow to halve. Give ${specs.map((s) => s.id).join(" and ")} an even nf, or wider fingers.` };
    eff = eff.map((s) => ({ ...s, nf: s.nf * 2, wf: s.wf / 2 }));
  }
  const half = (s: MosSpec): MosSpec => ({ ...s, nf: s.nf / 2, wUm: s.wUm / 2 });
  // A half the pattern cannot draw (a 2D common centroid needs an even count in each half) is
  // tried again with every finger halved, while the fingers stay drawable.
  for (let tries = 0; ; tries++) {
    try {
      const left = mosModgen(rules, eff.map(half), pattern, opts);
      const right = mosModgen(rules, [...eff].reverse().map(half), pattern, opts);
      // Each half's records stand for the whole device (one record per id once placed), with the
      // fingers both halves draw (a half may draw more, narrower, than it was given).
      const drawn = (id: string) => [left, right].reduce((n, u) => n + (u.devices.find((d) => d.id === id)?.fingers ?? 0), 0);
      for (const u of [left, right]) {
        u.devices = u.devices.map((d) => {
          const s = specs.find((x) => x.id === d.id)!;
          return { ...d, w: s.wUm * s.m, fingers: drawn(d.id), split: true };
        });
      }
      left.half = { group: opts.group ?? specs.map((s) => s.id).join("|"), side: "left" };
      right.half = { group: left.half.group, side: "right" };
      return { units: [left, right] };
    } catch (e) {
      if (tries < 2 && eff.every((s) => s.wf % (2 * grid) === 0 && s.wf / 2 >= minW)) {
        eff = eff.map((s) => ({ ...s, nf: s.nf * 2, wf: s.wf / 2 }));
        continue;
      }
      // Each half draws half the fingers in the pattern, so a count that suits the whole modgen
      // may not suit a half (a 2D common centroid needs an even count in each half).
      return { why: `each half of a split about the symmetry's axis takes half of each device's fingers, and ${pattern} cannot draw that half (${(e as Error).message.replace(/\.$/, "")}). Give ${specs.map((s) => s.id).join(" and ")} a finger count (nf × m) that is a multiple of 4, or wider fingers.` };
    }
  }
}

/** The order and gaps of a symmetric row: the symmetry pairs mirrored about the middle of their section. */
function symmetricRow(rules: DrcRules, units: Unit[], sym: SymmetryConstraint | undefined, notes: string[], all: Unit[] = units): { units: Unit[]; gaps: number[]; s0: number } {
  const lam = rules.lambda;
  const unitOf = (id: string) => units.findIndex((u) => u.devices.some((d) => d.id === id) || u.ref?.id === id);
  // A device in the other row of a two-row floorplan is not missing.
  const elsewhere = (id: string) => all.some((u) => !units.includes(u) && (u.devices.some((d) => d.id === id) || u.ref?.id === id));
  const taken = new Set<number>();
  const pairs: [number, number][] = [];
  const self: number[] = [];
  for (const [a, b] of sym?.pairs ?? []) {
    // A modgen split about the axis: its halves are the pair.
    const halves = units.flatMap((u, i) => (u.half && u.devices.some((d) => d.id === a) ? [i] : []));
    if (halves.length === 2) {
      const [l, r] = units[halves[0]].half!.side === "left" ? halves : [halves[1], halves[0]];
      if (!taken.has(l) && !taken.has(r)) pairs.push([l, r]);
      taken.add(l);
      taken.add(r);
      continue;
    }
    const ia = unitOf(a), ib = unitOf(b);
    if (ia < 0 || ib < 0) {
      if (elsewhere(ia < 0 ? a : b)) continue;
      notes.push(`${sym!.id}: ${ia < 0 ? a : b} is not a device or block of this cell. Edit the symmetry pairs.`);
      continue;
    }
    if (ia === ib) {
      if (!taken.has(ia)) self.push(ia);
      taken.add(ia);
      continue;
    }
    if (taken.has(ia) || taken.has(ib)) continue;
    pairs.push([ia, ib]);
    taken.add(ia);
    taken.add(ib);
  }
  for (const id of sym?.selfSymmetric ?? []) {
    const i = unitOf(id);
    if (i >= 0 && !taken.has(i)) {
      self.push(i);
      taken.add(i);
    }
  }
  if (self.length > 1) notes.push(`${sym!.id}: ${self.length} self-symmetric units sit side by side about the axis; only a single one is centred on it.`);
  const restUnits = units.filter((_, i) => !taken.has(i));
  const left = [...pairs].reverse().map(([a]) => units[a]);
  const right = pairs.map(([, b]) => (units[b].devices.some((d) => d.orientation === "MY") ? units[b] : mirrorUnitX(units[b])));
  const section = [...left, ...self.map((i) => units[i]), ...right];
  const order = [...restUnits, ...section];
  const gaps = order.map((u, i) => Math.max(10 * lam, ceil5(wellGapBetween(rules, u, order[i + 1]))));
  // Within the section the gap after position j equals the gap before its mirror position.
  const s0 = restUnits.length, n = section.length;
  for (let j = 0; j + 1 < n; j++) {
    const k = n - 2 - j;
    const g = Math.max(gaps[s0 + j], gaps[s0 + k]);
    gaps[s0 + j] = g;
    gaps[s0 + k] = g;
  }
  return { units: order, gaps, s0 };
}

/** Where `placeRow` puts each unit of a row (from x = 0): its left and right edges. */
function rowSpans(rules: DrcRules, units: Unit[], gaps?: number[]): { x1: number; x2: number }[] {
  let cursor = 0;
  return units.map((u, i) => {
    const bb = u.extent ?? bboxOf(u.shapes);
    const span = { x1: cursor, x2: cursor + bb.x2 - bb.x1 };
    cursor = span.x2 + (gaps?.[i] ?? Math.max(10 * rules.lambda, ceil5(wellGapBetween(rules, u, units[i + 1]))));
    return span;
  });
}

/**
 * A net's metal-3 track in the channel: `rows` track rows when it is wider than one, `below` above
 * the lowest so the track under it keeps `space`, the spacing it needs (a wide wire's, when it is
 * one). A twisted net's span is one of its two halves (`cols`: the columns it takes, by their middle).
 */
interface TrackSpan { net: string; x1: number; x2: number; track: number; w: number; rows: number; below: number; space: number; edge?: PinEdge; cols?: [number, number] }

/**
 * How many track rows apart a crossing pair's two tracks are: one row between them, so the pair
 * (a latch's outputs, which swing apart, their coupling counted twice) is not side by side over
 * the channel's whole width. A net in that row stands as near one net of the pair as the other on
 * each side of the axis, so other nets use it everywhere but at the crossover.
 */
const TWIST_STEP = 2;

/**
 * A mirrored pair crossing over at the axis on tracks `track` and `track + TWIST_STEP`: `p` runs left on
 * the lower and right on the upper, joined by a metal-4 jumper between via 3s at `cx1` and `cx2`
 * (along the upper track, or with `low` along the lower, so two twists stacked one over the other
 * keep their jumpers apart); `q` runs left on the upper and right on the lower, joined by a
 * metal-3 jog from `xa` to `xb`.
 */
interface Twist { p: string; q: string; xa: number; xb: number; cx1: number; cx2: number; track: number; low?: boolean }

/**
 * The symmetric floorplan's nets that mirror each other about its axis: each net whose every
 * column's pins belong to devices of the symmetry constraint (`pairs`, `selfSymmetric`) whose
 * partners' same pins are all on one net, with that net's columns at the mirrored places. A net
 * that is its own mirror (a tail's, a supply) maps to itself. Undefined when no pair is found.
 */
function mirrorNets(columns: PlacedColumn[], sym: SymmetryConstraint, rules: DrcRules): { axis: number; partner: Map<string, string> } | undefined {
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const partnerDev = new Map<string, string>();
  for (const [a, b] of sym.pairs) {
    partnerDev.set(a, b);
    partnerDev.set(b, a);
  }
  for (const d of sym.selfSymmetric ?? []) if (!partnerDev.has(d)) partnerDev.set(d, d);
  const mid = (c: { x1: number; x2: number }) => (c.x1 + c.x2) / 2;
  const mean = (cs: PlacedColumn[]) => cs.reduce((a, c) => a + mid(c), 0) / cs.length;
  // The axis: halfway between a pair drawn apart (mirror images, so their columns' means are too),
  // else the middle of the symmetry's columns (a pair in one modgen, centred). Any net that does
  // not mirror about it is left out below.
  const own = columns.filter((c) => c.pins.some((p) => partnerDev.has(p.device)));
  if (!own.length) return undefined;
  let axis = mean(own);
  for (const [a, b] of sym.pairs) {
    const ca = columns.filter((c) => c.pins.some((p) => p.device === a)), cb = columns.filter((c) => c.pins.some((p) => p.device === b));
    if (a !== b && ca.length && ca.length === cb.length && !ca.some((c) => cb.includes(c))) {
      axis = (mean(ca) + mean(cb)) / 2;
      break;
    }
  }
  const netOfPin = new Map<string, string>();
  const byNet = new Map<string, PlacedColumn[]>();
  for (const c of columns) {
    for (const p of c.pins) netOfPin.set(`${p.device}|${p.pin}`, c.net);
    const list = byNet.get(c.net);
    if (list) list.push(c);
    else byNet.set(c.net, [c]);
  }
  const mirrorOf = (cs: PlacedColumn[]): string | undefined => {
    let m: string | undefined;
    for (const c of cs) {
      if (!c.pins.length) return undefined;
      for (const p of c.pins) {
        const pd = partnerDev.get(p.device);
        const n = pd === undefined ? undefined : netOfPin.get(`${pd}|${p.pin}`);
        if (n === undefined || (m !== undefined && n !== m)) return undefined;
        m = n;
      }
    }
    return m;
  };
  const partner = new Map<string, string>();
  for (const [net, cs] of byNet) {
    const m = mirrorOf(cs);
    const ms = m === undefined ? undefined : byNet.get(m);
    if (!ms || ms.length !== cs.length) continue;
    if (cs.every((c) => ms.some((o) => !!o.down === !!c.down && Math.abs(mid(o) - (2 * axis - mid(c))) <= 2 * g))) partner.set(net, m!);
  }
  for (const [a, b] of partner) if (partner.get(b) !== a) partner.delete(a);
  return partner.size ? { axis, partner } : undefined;
}

/**
 * The channel's tracks for the symmetric floorplan, as items to pack (each `rows` rows high, over
 * `segs`, its spans' `track` relative to the item's lowest row): a mirrored pair whose spans lie
 * apart shares one track, a pair whose spans overlap crosses over at the axis on two (`twist`,
 * unless `noTwist` holds it, `p|q`, or a column of the pair stands in the crossing), a net that is its own mirror
 * has a track of its own, and every other net is packed as usual. The mirrored items go first,
 * so they take the same tracks on both sides.
 */
function symmetricTracks(
  rules: DrcRules,
  spans: TrackSpan[],
  mirror: { axis: number; partner: Map<string, string> },
  byNet: Map<string, PlacedColumn[]>,
  ch: { trackW: number; trackGap: number },
  noTwist: Set<string>,
  note: (text: string) => void,
): { items: { spans: TrackSpan[]; rows: number; segs: { x1: number; x2: number; space: number }[]; mid?: { x1: number; x2: number; space: number }[]; twist?: Omit<Twist, "track"> }[] } {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const A = mirror.axis;
  const tol = 2 * g;
  const of = new Map(spans.map((sp) => [sp.net, sp]));
  const mirrored: ReturnType<typeof symmetricTracks>["items"] = [];
  const rest: ReturnType<typeof symmetricTracks>["items"] = [];
  const done = new Set<string>();
  const h3 = ceilGrid(Math.max(2 * lam, (rules.cutSize?.VIA3 ?? 2 * lam) / 2 + encOf(rules, "VIA3", "MET3")), g);
  const mid = (c: { x1: number; x2: number }) => (c.x1 + c.x2) / 2;
  for (const sp of spans) sp.track = 0;
  for (const sp of spans) {
    if (done.has(sp.net)) continue;
    done.add(sp.net);
    const m = mirror.partner.get(sp.net);
    const o = m === undefined ? undefined : of.get(m);
    const one = { spans: [sp], rows: 1, segs: [sp] };
    if (o && (sp.edge || o.edge)) note(`Symmetry: ${sp.net === o.net ? sp.net : `${sp.net} and ${o.net}`} ${sp.net === o.net ? "has" : "have"} a pin on an edge, so ${sp.net === o.net ? "its track is" : "their tracks are"} not mirrored. Put mirrored pins on mirrored edges (W and E), or none.`);
    if (!o || sp.edge || o.edge || Math.abs(sp.x1 + o.x2 - 2 * A) > tol || Math.abs(sp.x2 + o.x1 - 2 * A) > tol) {
      rest.push(one);
      continue;
    }
    if (o === sp) {
      mirrored.push(one);
      continue;
    }
    done.add(o.net);
    const [l, r] = sp.x1 <= o.x1 ? [sp, o] : [o, sp];
    if (l.x2 + Math.max(l.space, r.space) <= r.x1) {
      mirrored.push({ spans: [l, r], rows: 1, segs: [l, r] });
      continue;
    }
    const [P, Q] = sp.net < o.net ? [sp, o] : [o, sp];
    const xa = snapGrid(A - ch.trackW / 2, g), xb = xa + ch.trackW;
    const e1 = xa - ch.trackGap, e2 = xb + ch.trackGap;
    const cx1 = e1 - h3, cx2 = e2 + h3;
    const pc = byNet.get(P.net) ?? [], qc = byNet.get(Q.net) ?? [];
    const clear = pc.every((c) => (mid(c) < A ? c.x2 <= cx1 - h3 : c.x1 >= cx2 + h3)) && qc.every((c) => (mid(c) < A ? c.x2 <= xa : c.x1 >= xb));
    if (noTwist.has(`${P.net}|${Q.net}`) || !clear) {
      if (!clear) note(`Symmetry: a column of ${P.net} or ${Q.net} stands where the pair would cross over at the axis, so they run on tracks side by side. Check their parasitics after extraction.`);
      rest.push(one, { spans: [o], rows: 1, segs: [o] });
      continue;
    }
    const half = (net: TrackSpan, x1: number, x2: number, track: number, left: boolean): TrackSpan => ({ ...net, x1, x2, track, cols: left ? [-Infinity, A] : [A, Infinity] });
    const parts = [
      half(P, Math.min(P.x1, cx1 - h3), e1, 0, true),
      half(P, e2, Math.max(P.x2, cx2 + h3), TWIST_STEP, false),
      half(Q, Math.min(Q.x1, xa), xb, TWIST_STEP, true),
      half(Q, xa, Math.max(Q.x2, xb), 0, false),
    ];
    const lo = Math.min(...parts.map((x) => x.x1)), hi = Math.max(...parts.map((x) => x.x2));
    // The rows between the pair's tracks are free to other nets but at the crossover (the jog and the jumper's riser).
    const space = Math.max(P.space, Q.space);
    mirrored.push({ spans: parts, rows: TWIST_STEP + 1, segs: [{ x1: lo, x2: hi, space }], mid: [{ x1: cx1 - h3, x2: cx2 + h3, space }], twist: { p: P.net, q: Q.net, xa, xb, cx1, cx2 } });
  }
  const order = (a: { segs: { x1: number }[] }, b: { segs: { x1: number }[] }) => Math.min(...a.segs.map((x) => x.x1)) - Math.min(...b.segs.map((x) => x.x1));
  return { items: [...mirrored.sort((a, b) => b.rows - a.rows || order(a, b)), ...rest.sort(order)] };
}

/** A twist's crossover (`ty`: a track's bottom): `q`'s metal-3 jog, and `p`'s via 3s and metal-4 jumper. */
function twistShapes(rules: DrcRules, tw: Twist, ty: (track: number) => number, trackW: number): LayoutRect[] {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const lo = snapGrid(ty(tw.track) + trackW / 2, g), hi = snapGrid(ty(tw.track + TWIST_STEP) + trackW / 2, g);
  const a4 = ceilGrid(Math.max(2 * lam, (rules.cutSize?.VIA3 ?? 2 * lam) / 2 + encOf(rules, "VIA3", "MET4"), (rules.minWidth.MET4 ?? 0) / 2), g);
  const cut = (x: number, y: number): LayoutRect => ({ id: newShapeId(), layer: "VIA3", ...cutBox(rules, "VIA3", { x1: x - lam, y1: y - lam, x2: x + lam, y2: y + lam }), net: tw.p, role: "via" });
  // The jumper: up at `cx1` and along the upper track, or (`low`) along the lower track and up at `cx2`.
  const along = tw.low ? lo : hi, upAt = tw.low ? tw.cx2 : tw.cx1;
  return [
    { id: newShapeId(), layer: "MET3", x1: tw.xa, y1: ty(tw.track), x2: tw.xb, y2: ty(tw.track + TWIST_STEP) + trackW, net: tw.q, role: "route" },
    cut(tw.cx1, lo),
    { id: newShapeId(), layer: "MET4", x1: upAt - a4, y1: lo - a4, x2: upAt + a4, y2: hi + a4, net: tw.p, role: "route" },
    { id: newShapeId(), layer: "MET4", x1: tw.cx1 - a4, y1: along - a4, x2: tw.cx2 + a4, y2: along + a4, net: tw.p, role: "route" },
    cut(tw.cx2, hi),
  ];
}

/**
 * A metal-4 hop for `q` to match `p`'s jumper: two via 3s and a short metal 4 across a cut in
 * `q`'s track, on the side `p`'s jumper does not run along and between the crossover and every
 * column of `q` on that side, so every path of either net across the axis passes two via 3s and a
 * twisted pair's resistances match (without it, `p`'s two cuts alone part them by up to 10 %).
 * `track`: `q`'s metal 3 there, which the caller replaces with `pieces`. Undefined when the
 * columns leave no room before them.
 */
function twistHop(rules: DrcRules, tw: Twist, ty: (track: number) => number, trackW: number, track: LayoutRect, cols: { x1: number; x2: number }[]): { pieces: LayoutRect[]; shapes: LayoutRect[] } | undefined {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const h3 = ceilGrid(Math.max(2 * lam, (rules.cutSize?.VIA3 ?? 2 * lam) / 2 + encOf(rules, "VIA3", "MET3")), g);
  const a4 = ceilGrid(Math.max(2 * lam, (rules.cutSize?.VIA3 ?? 2 * lam) / 2 + encOf(rules, "VIA3", "MET4"), (rules.minWidth.MET4 ?? 0) / 2), g);
  const s3 = ceilGrid(Math.max(rules.minSpacing.MET3 ?? 0, rules.minSpacing.VIA3 ?? 0, 2 * lam), g);
  // Just long enough to cut the track: the two cuts are most of a jumper's resistance.
  const len = ceilGrid(2 * h3 + s3, g);
  const yc = snapGrid(ty(tw.low ? tw.track + TWIST_STEP : tw.track) + trackW / 2, g);
  // Right of the crossover on the lower track (`p`'s jumper runs along the upper), else left of it
  // on the upper; each column there must stand clear of the cut and its vias.
  const right = !tw.low;
  const v1 = right ? ceilGrid(tw.xb + s3 + h3, g) : snapGrid(tw.xa - s3 - h3 - len, g);
  const v2 = v1 + len;
  // `q`'s own columns on that side of the crossover (by their middle, so one reaching past its edge
  // counts): the hop must lie between them and the crossover, or a path bypasses it.
  const mid = (tw.xa + tw.xb) / 2;
  const side = cols.filter((c) => (right ? (c.x1 + c.x2) / 2 > mid : (c.x1 + c.x2) / 2 < mid));
  if (!side.length) return undefined;
  if (right ? side.some((c) => c.x1 < v2 + h3 + s3) : side.some((c) => c.x2 > v1 - h3 - s3)) return undefined;
  if (right ? v2 + h3 > track.x2 : v1 - h3 < track.x1) return undefined;
  const cut = (x: number): LayoutRect => ({ id: newShapeId(), layer: "VIA3", ...cutBox(rules, "VIA3", { x1: x - lam, y1: yc - lam, x2: x + lam, y2: yc + lam }), net: tw.q, role: "via" });
  return {
    pieces: [
      { ...track, id: newShapeId(), x2: v1 + h3 },
      { ...track, id: newShapeId(), x1: v2 - h3 },
    ],
    shapes: [cut(v1), { id: newShapeId(), layer: "MET4", x1: v1 - a4, y1: yc - a4, x2: v2 + a4, y2: yc + a4, net: tw.q, role: "route" }, cut(v2)],
  };
}

/**
 * The twists (`p|q`) whose crossover clashes with something: another net's metal 3, metal 4 or
 * via 3 (or a keep-out) within spacing of one of its shapes, which the built-in DRC does not flag
 * when they touch (it takes touching shapes of two nets for one), or a DRC finding on its shapes.
 */
function twistConflicts(rules: DrcRules, cell: LayoutCell, crossings: { key: string; shapes: LayoutRect[]; pieces?: LayoutRect[] }[]): string[] {
  if (!crossings.length) return [];
  const all = cell.refs?.length ? flattenLayout(cell).shapes : cell.shapes;
  const out: string[] = [];
  for (const c of crossings) {
    // A DRC finding on the cut track's ends at a hop (`pieces`) is the crossing's too; the rest of
    // that track is not looked around.
    const own = new Set([...c.shapes, ...(c.pieces ?? [])].map((s) => s.id));
    const box = bboxOf(c.shapes);
    const near = grow(box, 4 * rules.lambda + Math.max(rules.minSpacing.MET3 ?? 0, rules.minSpacing.MET4 ?? 0, rules.minSpacing.VIA3 ?? 0));
    const clash = all.some((o) => {
      if (own.has(o.id) || (o.layer !== "MET3" && o.layer !== "MET4" && o.layer !== "VIA3") || gapOf(o, near) > 0) return false;
      return c.shapes.some((s) => s.layer === o.layer && (o.net !== s.net || o.role === "keepout") && gapOf(s, o) < spacingBetween(rules, s.layer, s, o));
    });
    const region = grow(box, 2 * rules.lambda);
    if (clash || runDrc(cell, rules, { region, skipAntenna: true }).some((v) => v.shapes.some((id) => own.has(id)))) out.push(c.key);
  }
  return out;
}

/** One row: every unit's access edge on y = 0, spaced by 10 lambda (or the well spacing). */
function placeRow(rules: DrcRules, units: Unit[], gaps?: number[], x0 = 0): Placement {
  const lam = rules.lambda;
  const out: Placement = { shapes: [], columns: [], devices: [], refs: [], library: {} };
  let cursor = x0;
  units.forEach((u, i) => {
    const bb = u.extent ?? bboxOf(u.shapes);
    const dx = cursor - bb.x1, dy = -u.yMax;
    putUnit(out, u, dx, dy);
    cursor = bb.x2 + dx + (gaps?.[i] ?? Math.max(10 * lam, ceil5(wellGapBetween(rules, u, units[i + 1]))));
  });
  return out;
}

const onlyPmos = (u: Unit) => !u.ref && u.devices.length > 0 && u.devices.every((d) => d.kind === "pmos");

/** The larger enclosure (its "ends" value when there is one) the rules ask of a cut in a layer. */
function encOf(rules: DrcRules, cut: LayerName, layer: LayerName): number {
  let v = 0;
  for (const r of rules.minEnclosure) if (r.inner === cut && r.outer.includes(layer) && !r.only && (!r.where || r.where === layer)) v = Math.max(v, r.value, r.ends ?? 0);
  return v;
}

/**
 * A column that hangs down from the row above the channel, joined to its track: the riser's
 * metal 2 to a via 2, a metal-3 landing (long enough for the layer's area rule and both cuts'
 * end enclosures), a via 3, and metal 4 down to a via 3 on the track (`ty`: the track's bottom).
 * `landingHeight` is how far the landing reaches below the access edge `ay`.
 */
export function landingHeight(rules: DrcRules): number {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const h = (cut: LayerName, layer: LayerName) => ceilGrid(Math.max(2 * lam, (rules.cutSize?.[cut] ?? 2 * lam) / 2 + encOf(rules, cut, layer)), g);
  return ceilGrid(Math.max(8 * lam, (rules.minArea.MET3 ?? 0) / (4 * lam), 2 * h("VIA2", "MET3") + 2 * h("VIA3", "MET3")), g);
}

/** How far a track must reach past a column hanging down onto it, for its via 3's end enclosure. */
export function trackOverhang(rules: DrcRules): number {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  return ceilGrid(Math.max(0, (rules.cutSize?.VIA3 ?? 2 * lam) / 2 + encOf(rules, "VIA3", "MET3") - 2 * lam), g);
}

/**
 * The metal-3 routing channel's geometry from the rules: a track wide enough for the metal's
 * minimum width and a via 2 or via 3 with its side enclosure across it (at least 4 lambda), the
 * gap between tracks and between two tracks' ends on one line (the metal's spacing, at least
 * 3 lambda), their pitch, and the channel's margin below the first track.
 */
export function channelGeometry(rules: DrcRules): { trackW: number; trackGap: number; endGap: number; pitch: number; base: number } {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const side = (cut: LayerName) => {
    let v = 0;
    for (const r of rules.minEnclosure) if (r.inner === cut && r.outer.includes("MET3") && !r.only && (!r.where || r.where === "MET3")) v = Math.max(v, r.value);
    return (rules.cutSize?.[cut] ?? 2 * lam) + 2 * v;
  };
  // At most the narrowest wide-wire threshold of metals 3 and 4 when the cuts' landings fit in it,
  // so tracks at the minimum spacing need no wide-wire spacing.
  const need = Math.max(rules.minWidth.MET3 ?? 0, side("VIA2"), side("VIA3"));
  const caps = [wideWireThreshold(rules, "MET3"), wideWireThreshold(rules, "MET4")].filter((c): c is number => c !== undefined);
  const cap = caps.length ? Math.min(...caps) : Infinity;
  const trackW = ceilGrid(Math.max(need <= cap ? Math.min(4 * lam, cap) : 4 * lam, need), g);
  const trackGap = ceilGrid(Math.max(3 * lam, rules.minSpacing.MET3 ?? 0), g);
  return { trackW, trackGap, endGap: trackGap, pitch: trackW + trackGap, base: ceilGrid(Math.max(4 * lam, trackW / 2 + (rules.minSpacing.MET3 ?? 0), rules.minSpacing.MET2 ?? 0), g) };
}

export function downColumnShapes(rules: DrcRules, c: { x1: number; x2: number; net: string }, ay: number, ty: number, trackW = channelGeometry(rules).trackW): LayoutRect[] {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const h = (cut: LayerName, layer: LayerName) => ceilGrid(Math.max(2 * lam, (rules.cutSize?.[cut] ?? 2 * lam) / 2 + encOf(rules, cut, layer)), g);
  const mid = snap((c.x1 + c.x2) / 2);
  const y3lo = ay - landingHeight(rules);
  const v2 = ay - h("VIA2", "MET3"), v3 = y3lo + h("VIA3", "MET3"), tc = snapGrid(ty + trackW / 2, g);
  const cut = (layer: LayerName, y: number): LayoutRect => ({ id: newShapeId(), layer, ...cutBox(rules, layer, { x1: mid - lam, y1: y - lam, x2: mid + lam, y2: y + lam }), net: c.net, role: "via" });
  const wire = (layer: LayerName, y1: number, y2: number): LayoutRect => ({ id: newShapeId(), layer, x1: c.x1, y1, x2: c.x2, y2, net: c.net, role: "route" });
  return [
    wire("MET2", v2 - h("VIA2", "MET2"), ay + 2 * lam),
    cut("VIA2", v2),
    wire("MET3", y3lo, ay),
    cut("VIA3", v3),
    wire("MET4", Math.min(ty, tc - h("VIA3", "MET4")), v3 + h("VIA3", "MET4")),
    cut("VIA3", tc),
  ];
}

/**
 * A column going up from the row below to its track, bridged for the process antenna: a short
 * metal-2 riser to a via 2, a metal-3 landing in the band under the channel (from `y3lo`), a
 * via 3, and metal 4 up to a via 3 on the track (`ty`: the track's bottom). The gate's metal 2
 * stays short, and the long run is built after the track has joined the net's diffusion.
 */
export function upColumnShapes(rules: DrcRules, c: { x1: number; x2: number; net: string }, ay: number, y3lo: number, ty: number, trackW = channelGeometry(rules).trackW): LayoutRect[] {
  const lam = rules.lambda;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const h = (cut: LayerName, layer: LayerName) => ceilGrid(Math.max(2 * lam, (rules.cutSize?.[cut] ?? 2 * lam) / 2 + encOf(rules, cut, layer)), g);
  const mid = snap((c.x1 + c.x2) / 2);
  const y3hi = y3lo + landingHeight(rules);
  const v2 = y3lo + h("VIA2", "MET3"), v3 = y3hi - h("VIA3", "MET3"), tc = snapGrid(ty + trackW / 2, g);
  const cut = (layer: LayerName, y: number): LayoutRect => ({ id: newShapeId(), layer, ...cutBox(rules, layer, { x1: mid - lam, y1: y - lam, x2: mid + lam, y2: y + lam }), net: c.net, role: "via" });
  const wire = (layer: LayerName, y1: number, y2: number): LayoutRect => ({ id: newShapeId(), layer, x1: c.x1, y1, x2: c.x2, y2, net: c.net, role: "route" });
  return [
    wire("MET2", ay, v2 + h("VIA2", "MET2")),
    cut("VIA2", v2),
    wire("MET3", y3lo, y3hi),
    cut("VIA3", v3),
    wire("MET4", v3 - h("VIA3", "MET4"), Math.max(ty + trackW, tc + h("VIA3", "MET4"))),
    cut("VIA3", tc),
  ];
}

/** Appends `items` one by one (a spread of a large list overflows the call stack). */
function pushAll<T>(into: T[], items: readonly T[]): void {
  for (const it of items) into.push(it);
}

/**
 * Cuts on `cut` filling `box`, the overlap of the two metals it joins (`lower`, `upper`), each cut
 * kept the larger enclosure of either metal from the box's edges: an N x M array at the cut
 * spacing, centred on the grid (one cut when no more fit).
 */
export function cutArrayIn(rules: DrcRules, cut: LayerName, lower: LayerName, upper: LayerName, box: Box, net: string): LayoutRect[] {
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const cw = rules.cutSize?.[cut] ?? 2 * rules.lambda;
  const enc = ceilGrid(Math.max(encOf(rules, cut, lower), encOf(rules, cut, upper)), g);
  const pitch = cw + ceilGrid(rules.minSpacing[cut] ?? cw, g);
  const along = (lo: number, hi: number): number[] => {
    const n = cutsAcross(hi - lo, cw, pitch, enc);
    const span = (n - 1) * pitch + cw;
    const slack = hi - lo - 2 * enc - span;
    const at = slack >= 0 ? lo + enc + Math.floor(slack / 2 / g) * g : Math.round(((lo + hi) / 2 - cw / 2) / g) * g;
    return Array.from({ length: n }, (_, k) => at + k * pitch);
  };
  const out: LayoutRect[] = [];
  for (const x of along(box.x1, box.x2)) for (const y of along(box.y1, box.y2)) out.push({ id: newShapeId(), layer: cut, x1: x, y1: y, x2: x + cw, y2: y + cw, net, role: "via" });
  return out;
}

/**
 * Where each column of a wide net (`wide`: net to width) runs: as wide as its rule where the
 * neighbours leave room, else as wide as they allow (never narrower than the column). `riser`:
 * from the access edge on. Up columns keep clear of the other nets' up columns (their risers run
 * the whole way up) and of the row's metal near the access edge; a column bridged for the antenna
 * (`bridge`) or hanging down also keeps clear of the columns going the other way, whose metal 4
 * crosses the same channel. `foot`: the unit's own metal-2 riser below the access edge widened
 * the same way, clear of the device's other metal 2 and of the other columns' risers. Keyed by
 * `key`; computed on the trial placement (`trial`), whose columns sit where the cell's do.
 * `rowShapesAbove`: in one row, a unit's metal may stand above the access edge (a block's pins).
 */
function widenColumns(rules: DrcRules, trial: Placement, wide: Map<string, number>, bridge: Set<string>, key: (c: PlacedColumn) => string, rowShapesAbove: boolean): { riser: Map<string, { x1: number; x2: number }>; foot: Map<string, { x1: number; x2: number }> } {
  const riser = new Map<string, { x1: number; x2: number }>();
  const foot = new Map<string, { x1: number; x2: number }>();
  if (!wide.size) return { riser, foot };
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const tall = 1e9;
  const cols = trial.columns.filter((c) => { const W = wide.get(c.net); return W !== undefined && c.x2 - c.x1 < W; });
  // The widest box up to W around the column within (lo, hi), centred where the room allows.
  const fit = (c: PlacedColumn, W: number, lo: number, hi: number): { x1: number; x2: number } | null => {
    const room = Math.floor(hi / g) * g - Math.ceil(lo / g) * g;
    const w = Math.min(W, Number.isFinite(room) ? room : W);
    if (w <= c.x2 - c.x1) return null;
    let x1 = Math.round(((c.x1 + c.x2) / 2 - w / 2) / g) * g;
    x1 = Math.min(x1, c.x1, Math.floor(hi / g) * g - w);
    x1 = Math.max(x1, Math.ceil(lo / g) * g, c.x2 - w);
    return { x1, x2: x1 + w };
  };
  const pass = (which: "riser" | "foot") => {
    for (const c of cols) {
      const W = wide.get(c.net)!;
      const bridged = !c.down && bridge.has(key(c));
      const layers: LayerName[] = which === "riser" && (bridged || c.down) ? ["MET2", "MET3", "MET4"] : ["MET2"];
      // The metal as it will be: W wide and at least as tall, so a wide-wire spacing applies when W is over the threshold.
      const probe = { x1: 0, y1: 0, x2: W, y2: W };
      const reach = (o: Box, only?: LayerName) => Math.max(...(only ? [only] : layers).map((l) => spacingBetween(rules, l, probe, o)));
      let lo = -Infinity, hi = Infinity, stuck = false;
      const block = (o: Box, sp: number) => {
        if (o.x2 + sp <= c.x1) lo = Math.max(lo, o.x2 + sp);
        else if (o.x1 - sp >= c.x2) hi = Math.min(hi, o.x1 - sp);
        else stuck = true;
      };
      // The net's own columns going the same way run over the same span above the access edge:
      // their risers may merge, but must not end up closer than the spacing (a notch).
      const mates: { x1: number; x2: number }[] = [];
      for (const o of trial.columns) {
        if (o === c) continue;
        if (which === "riser" && o.net === c.net && !!o.down === !!c.down) {
          mates.push(riser.get(key(o)) ?? o);
          continue;
        }
        const crosses = !!o.down === !!c.down || (which === "riser" && (c.down ? !o.down && bridge.has(key(o)) : bridged && !!o.down));
        if (!crosses) continue;
        for (const ob of [o, riser.get(key(o)), foot.get(key(o))]) {
          if (!ob) continue;
          const box = { x1: ob.x1, x2: ob.x2, y1: -tall, y2: tall };
          block(box, reach(box));
        }
      }
      const S = Math.max(...layers.map((l) => clearanceOf(rules, l, [probe])));
      // The y span the metal covers: the access edge on (riser), or the column's own riser (foot).
      const yLo = which === "foot" && !c.down ? Math.min(c.y1, c.ay) : c.ay;
      const yHi = which === "foot" && c.down ? Math.max(c.y1, c.ay) : c.ay;
      for (const s of trial.shapes) {
        // The column's own metal (its riser, its pads) is joined to it, not in its way.
        if (!layers.includes(s.layer) || (s.net === c.net && s.x1 < c.x2 && s.x2 > c.x1)) continue;
        const near = c.down ? s.y2 > yLo && s.y1 < yHi + S : s.y2 > yLo - S && (s.y1 < yHi || rowShapesAbove);
        if (near) block(s, reach(s, s.layer));
      }
      if (stuck) continue;
      let b = fit(c, W, lo, hi);
      const sp = rules.minSpacing.MET2 ?? 0;
      for (const m of mates) {
        if (!b) break;
        const gap = Math.max(m.x1 - b.x2, b.x1 - m.x2);
        if (gap <= 0 || gap >= sp) continue;
        // Close the gap when the room allows, else step back to the spacing.
        const joined = m.x2 <= b.x1 ? { x1: m.x2, x2: b.x2 } : { x1: b.x1, x2: m.x1 };
        const apart = m.x2 <= b.x1 ? { x1: Math.max(b.x1, m.x2 + sp), x2: b.x2 } : { x1: b.x1, x2: Math.min(b.x2, m.x1 - sp) };
        b = joined.x1 >= lo && joined.x2 <= hi ? joined : apart.x1 <= c.x1 && apart.x2 >= c.x2 && apart.x2 - apart.x1 > c.x2 - c.x1 ? apart : null;
      }
      if (b) (which === "riser" ? riser : foot).set(key(c), b);
    }
  };
  pass("riser");
  pass("foot");
  return { riser, foot };
}

/** Euclidean gap between two boxes (0 when they touch or overlap). */
const gapOf = (a: Box, b: Box) => Math.hypot(Math.max(0, Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2)), Math.max(0, Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2)));

const CUT_METALS: Partial<Record<LayerName, [LayerName, LayerName]>> = { VIA2: ["MET2", "MET3"], VIA3: ["MET3", "MET4"] };

/**
 * The generator's single cuts on a wide net (`wide`) made into arrays: each cut's metal-2/3 or
 * metal-3/4 overlap (the routed shapes from index `from` on) filled with as many cuts as fit, so a
 * low-resistance net does not go through one cut where its wires meet.
 */
function arrayWideCuts(rules: DrcRules, shapes: LayoutRect[], from: number, wide: Map<string, number>): LayoutRect[] {
  if (!wide.size) return shapes;
  const fresh = shapes.slice(from);
  const drop = new Set<string>();
  const add: LayoutRect[] = [];
  const holds = (layer: LayerName, net: string, v: Box) => fresh.filter((s) => s.layer === layer && s.net === net && s.role === "route" && s.x1 <= v.x1 && s.x2 >= v.x2 && s.y1 <= v.y1 && s.y2 >= v.y2);
  for (const v of fresh) {
    const metals = CUT_METALS[v.layer];
    if (v.role !== "via" || !v.net || !wide.has(v.net) || !metals || drop.has(v.id)) continue;
    let best: Box | null = null, area = 0;
    for (const a of holds(metals[0], v.net, v))
      for (const b of holds(metals[1], v.net, v)) {
        const o = { x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2) };
        const ar = (o.x2 - o.x1) * (o.y2 - o.y1);
        if (ar > area) (best = o), (area = ar);
      }
    if (!best) continue;
    const region = best;
    const arr = cutArrayIn(rules, v.layer, metals[0], metals[1], region, v.net);
    if (arr.length < 2) continue;
    // This net's single cuts in the same overlap go; the array keeps the cut spacing from every
    // cut that stays (another net's, one outside the overlap, an array already placed).
    const space = rules.minSpacing[v.layer] ?? 0;
    const inside = (k: Box) => k.x1 >= region.x1 && k.x2 <= region.x2 && k.y1 >= region.y1 && k.y2 <= region.y2;
    const redundant = fresh.filter((k) => k.layer === v.layer && k.net === v.net && k.role === "via" && !drop.has(k.id) && inside(k));
    const gone = new Set(redundant.map((k) => k.id));
    const reach = grow(bboxOf(arr), space);
    const hit = (k: Box) => k.x1 < reach.x2 && k.x2 > reach.x1 && k.y1 < reach.y2 && k.y2 > reach.y1;
    const stay = [...shapes.filter((k) => k.layer === v.layer && !gone.has(k.id) && !drop.has(k.id) && hit(k)), ...add.filter((k) => k.layer === v.layer && hit(k))];
    const clear = arr.filter((k) => stay.every((o) => gapOf(k, o) >= space));
    if (clear.length < 2) continue;
    for (const k of redundant) drop.add(k.id);
    pushAll(add, clear);
  }
  if (!drop.size) return shapes;
  const out = shapes.filter((s) => !drop.has(s.id));
  pushAll(out, add);
  return out;
}

/** The two metals each via layer joins (lower, upper). */
const VIA_METALS = new Map<LayerName, [LayerName, LayerName]>(
  CUT_LINKS.filter(([c, ls]) => c !== "CONT" && ls.length === 2 && ls.every((l) => METAL_STACK.includes(l))).map(([c, ls]) => [c, [ls[0], ls[1]]]),
);

/**
 * The largest box from `seed` towards `target` (the seed always kept) that keeps every obstacle
 * on `layer` at its spacing (a wide wire's, measured on the box as it stands): each obstacle in
 * the way cuts the box on the side that loses the least. The net's own metal touching the seed is
 * joined to it, not in its way. Null when an obstacle already sits within spacing of the seed.
 */
function growClear(rules: DrcRules, layer: LayerName, seed: Box, target: Box, net: string, obstacles: readonly LayoutRect[]): Box | null {
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  let b: Box = { x1: Math.min(seed.x1, Math.ceil(target.x1 / g) * g), y1: Math.min(seed.y1, Math.ceil(target.y1 / g) * g), x2: Math.max(seed.x2, Math.floor(target.x2 / g) * g), y2: Math.max(seed.y2, Math.floor(target.y2 / g) * g) };
  const joined = (o: Box) => o.x1 <= seed.x2 && o.x2 >= seed.x1 && o.y1 <= seed.y2 && o.y2 >= seed.y1;
  const keeps = (c: Box) => c.x1 <= seed.x1 && c.x2 >= seed.x2 && c.y1 <= seed.y1 && c.y2 >= seed.y2;
  // The obstacles reaching deepest into the box first, so a near one does not cut it on the wrong side.
  const most = Math.max(rules.minSpacing[layer] ?? 0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === layer).map((r) => r.value));
  const depth = (o: Box) => {
    const r = grow(o, most);
    return Math.max(0, Math.min(r.x2, b.x2) - Math.max(r.x1, b.x1)) * Math.max(0, Math.min(r.y2, b.y2) - Math.max(r.y1, b.y1));
  };
  const inWay = obstacles.filter((o) => o.layer === layer && !(o.net === net && o.role !== "keepout" && joined(o)) && depth(o) > 0);
  for (const o of inWay.map((o) => ({ o, d: depth(o) })).sort((p, q) => q.d - p.d).map((x) => x.o)) {
    const sp = spacingBetween(rules, layer, b, o);
    if (gapOf(b, o) >= sp) continue;
    const cuts = [
      { ...b, x2: Math.floor((o.x1 - sp) / g) * g },
      { ...b, x1: Math.ceil((o.x2 + sp) / g) * g },
      { ...b, y2: Math.floor((o.y1 - sp) / g) * g },
      { ...b, y1: Math.ceil((o.y2 + sp) / g) * g },
    ].filter(keeps);
    if (!cuts.length) return null;
    b = cuts.reduce((m, c) => ((c.x2 - c.x1) * (c.y2 - c.y1) > (m.x2 - m.x1) * (m.y2 - m.y1) ? c : m));
  }
  return b;
}

/** An up column drawn as a metal-2 riser (`riser`) with a via 2 (`via`) on its metal-3 track, whose top is `top`. */
interface StraightJoin {
  c: PlacedColumn;
  riser: LayoutRect;
  via: LayoutRect;
  top: number;
}

/**
 * Up columns whose device already rises on the channel's metal (a foundry cell's metal-3 riser
 * above its keep-out, which comes down to metal 2 for the column) joined to their metal-3 track
 * straight: the device's riser runs on up into the track, and the channel's metal-2 riser and
 * its via 2 go, so the net does not drop to metal 2 and climb back through two via junctions.
 * Only for terminals on a diffusion (a bipolar's, a diode's: no antenna to bridge), and only
 * where no other net's metal 3 (another track, a bridged column's landing, a placed cell's) lies
 * within spacing of the run and the built-in DRC around it finds nothing new. The unit's own
 * metal-2 column (the terminal, its label and pin) stays, joined to the riser at its foot.
 * Returns the shapes and the metal-2 risers removed.
 */
function straightRisers(rules: DrcRules, cell: LayoutCell, joins: StraightJoin[]): { shapes: LayoutRect[]; dropped: string[] } {
  let shapes = cell.shapes;
  const dropped: string[] = [];
  const kindOf = new Map(cell.devices.map((d) => [d.id, d.kind]));
  const placed = cell.refs?.length ? flattenLayout({ ...cell, shapes: [] }).shapes.filter((s) => s.layer === "MET3") : [];
  const key = (v: DrcViolation) => `${v.rule}|${v.layer}|${v.bbox.x1},${v.bbox.y1},${v.bbox.x2},${v.bbox.y2}`;
  const findings = (list: LayoutRect[], region: Box) => runDrc({ ...cell, shapes: list }, rules, { region }).map(key);
  const most = Math.max(rules.minSpacing.MET3 ?? 0, ...(rules.wideSpacing ?? []).filter((r) => r.layer === "MET3").map((r) => r.value), 2 * rules.lambda);
  for (const { c, riser, via, top } of joins) {
    if (!c.pins.length || !c.pins.every((p) => { const k = kindOf.get(p.device); return k !== undefined && onDiffusion(k, p.pin); })) continue;
    const owners = new Set(c.pins.map((p) => p.device));
    const dev = shapes.find((s) => s.role === "riser" && s.layer === "MET3" && s.net === c.net && !!s.device && owners.has(s.device) && !s.points && s.x1 < c.x2 && s.x2 > c.x1 && s.y1 < c.y1 && s.y2 >= c.y1);
    if (!dev || dev.y2 >= top) continue;
    const box: Box = { x1: dev.x1, y1: dev.y1, x2: dev.x2, y2: top };
    const run: Box = { x1: box.x1, y1: dev.y2, x2: box.x2, y2: top };
    const blocked = [...shapes, ...placed].some((o) => o.layer === "MET3" && (o.net !== c.net || o.role === "keepout") && gapOf(run, o) < spacingBetween(rules, "MET3", box, o));
    if (blocked) continue;
    const next = shapes.filter((s) => s !== riser && s !== via).map((s) => (s === dev ? { ...s, y2: top } : s));
    const region = grow(bboxOf([box, riser, via]), 2 * most);
    const was = new Set(findings(shapes, region));
    if (findings(next, region).some((k) => !was.has(k))) continue;
    shapes = next;
    dropped.push(riser.id);
  }
  return { shapes, dropped };
}

/**
 * A wide net's (`wide`: net to width) wiring inside its devices' units, below the access edge,
 * made to carry it: a device's riser on a metal other than metal 2 (a foundry cell's, above its
 * keep-out; metal 2's is `widenColumns`' foot) widened towards the rule's width, each via landing
 * of the device (the cut on a foundry pin, the riser-to-riser cut, a resistor head's via 1) grown
 * on both metals towards the other's metal (within the rule's width around the cut), and the
 * overlap filled with a cut array. Everything keeps every other shape, the placed cells' (a
 * foundry cell's pins and keep-out) included, at its spacing; device geometry is never edited.
 */
function widenDeviceWiring(rules: DrcRules, cell: LayoutCell, wide: Map<string, number>): LayoutRect[] {
  const own = cell.shapes;
  const isDev = (s: LayoutRect) => !!s.device && !!s.net && wide.has(s.net);
  if (!own.some((s) => isDev(s) && ((s.role === "via" && VIA_METALS.has(s.layer)) || (s.role === "riser" && s.layer !== "MET2")))) return own;
  const g = rules.grid && rules.grid > 0 ? rules.grid : 5;
  // The placed cells' shapes (a foundry cell's pins and keep-out) stay as they are: obstacles, and a pin a landing's lower metal.
  const placed = flattenLayout({ ...cell, shapes: own }).shapes.slice(own.length);
  let shapes = own.slice();
  const all = () => [...shapes, ...placed];
  const replace = (s: LayoutRect, b: Box) => {
    const next = { ...s, ...b };
    shapes[shapes.indexOf(s)] = next;
    return next;
  };
  // Each edit is kept only when the built-in DRC around it finds nothing it did not find before
  // (a grown pad joined to a rail can make a wide piece whose wider spacing the rail then lacks).
  const key = (v: DrcViolation) => `${v.rule}|${v.layer}|${v.bbox.x1},${v.bbox.y1},${v.bbox.x2},${v.bbox.y2}`;
  const findings = (list: LayoutRect[], region: Box) => runDrc({ ...cell, shapes: list }, rules, { region }).map(key);
  const attempt = (edit: () => Box | null) => {
    const before = shapes.slice();
    const region = edit();
    if (!region) {
      shapes = before;
      return;
    }
    const was = new Set(findings(before, region));
    if (findings(shapes, region).some((k) => !was.has(k))) shapes = before;
  };
  const growable = (s: LayoutRect) => isDev(s) && (s.role === "via" || s.role === "strap" || s.role === "riser") && !s.points;
  // Risers on metal 3 and up: as wide as the rule where the neighbours allow.
  for (const s of own) {
    if (!isDev(s) || s.role !== "riser" || s.layer === "MET2" || s.points) continue;
    const W = wide.get(s.net!)!;
    const upright = s.y2 - s.y1 >= s.x2 - s.x1;
    if ((upright ? s.x2 - s.x1 : s.y2 - s.y1) >= W) continue;
    const mid = snapGrid(upright ? (s.x1 + s.x2) / 2 : (s.y1 + s.y2) / 2, g);
    const target = upright ? { x1: mid - W / 2, x2: mid + W / 2, y1: s.y1, y2: s.y2 } : { x1: s.x1, x2: s.x2, y1: mid - W / 2, y2: mid + W / 2 };
    attempt(() => {
      const b = growClear(rules, s.layer, s, target, s.net!, all());
      return b && replace(s, b);
    });
  }
  // Via landings: both metals grown towards each other, the overlap a cut array.
  const area = (b: Box) => Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const meet = (a: Box, b: Box): Box => ({ x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1), x2: Math.min(a.x2, b.x2), y2: Math.min(a.y2, b.y2) });
  const holds = (layer: LayerName, net: string, v: Box) => all().filter((s) => s.layer === layer && s.net === net && s.role !== "keepout" && !s.points && s.x1 <= v.x1 && s.x2 >= v.x2 && s.y1 <= v.y1 && s.y2 >= v.y2);
  for (const v of own) {
    const metals = VIA_METALS.get(v.layer);
    if (!metals || v.role !== "via" || !isDev(v) || !shapes.includes(v)) continue;
    const net = v.net!;
    const W = wide.get(net)!;
    const cx = snapGrid((v.x1 + v.x2) / 2, g), cy = snapGrid((v.y1 + v.y2) / 2, g);
    const near = { x1: cx - W / 2, y1: cy - W / 2, x2: cx + W / 2, y2: cy + W / 2 };
    attempt(() => {
      const changed: Box[] = [];
      // Twice: each metal grows towards the other's as the other has grown.
      for (const [k, layer] of [...metals.entries(), ...metals.entries()]) {
        const others = holds(metals[1 - k], net, v);
        // The landing pad itself (the smallest of the device's metal there): a riser through it stays as wide as it is.
        const seed = holds(layer, net, v).filter((s) => shapes.includes(s) && growable(s)).reduce<LayoutRect | undefined>((m, s) => (!m || area(s) < area(m) ? s : m), undefined);
        if (!others.length || !seed) continue;
        const target = meet(bboxOf(others), near);
        if (area(target) <= 0) continue;
        const b = growClear(rules, layer, seed, target, net, all());
        if (b && area(b) > area(seed)) changed.push(replace(seed, b));
      }
      let box: Box | null = null;
      for (const a of holds(metals[0], net, v))
        for (const b of holds(metals[1], net, v)) {
          const o = meet(a, b);
          if (!box || area(o) > area(box)) box = o;
        }
      const region = box;
      const arr = region ? cutArrayIn(rules, v.layer, metals[0], metals[1], region, net) : [];
      if (!region || arr.length < 2) return changed.length ? bboxOf(changed) : null;
      // The net's single cuts in the overlap go; the array keeps the cut spacing from every cut that stays.
      const space = rules.minSpacing[v.layer] ?? 0;
      const inside = (k: Box) => k.x1 >= region.x1 && k.x2 <= region.x2 && k.y1 >= region.y1 && k.y2 <= region.y2;
      const gone = new Set(shapes.filter((k) => k.layer === v.layer && k.net === net && k.role === "via" && inside(k)));
      const reach = grow(bboxOf(arr), space);
      const hit = (k: Box) => k.x1 < reach.x2 && k.x2 > reach.x1 && k.y1 < reach.y2 && k.y2 > reach.y1;
      const stay = all().filter((k) => k.layer === v.layer && !gone.has(k) && hit(k));
      // And from every other layer the package keeps the cut apart from (IHP's Via4 from a MIM
      // capacitor's plate, beside which a bottom plate's way down stands).
      const apart = (rules.layerSpacing ?? []).filter((r) => !r.aOn && !r.bType && !r.bOutside && (r.a === v.layer) !== (r.b === v.layer));
      const kept = apart.flatMap((r) => all().filter((o) => o.layer === (r.a === v.layer ? r.b : r.a)).map((o) => ({ o, d: r.value })));
      const clear = arr.filter((k) => stay.every((o) => gapOf(k, o) >= space) && kept.every(({ o, d }) => gapOf(k, o) >= d));
      if (clear.length < 2) return changed.length ? bboxOf(changed) : null;
      // The array's cuts belong to the device, like the cut they replace.
      shapes = shapes.filter((k) => !gone.has(k));
      for (const k of clear) shapes.push({ ...k, device: v.device });
      return bboxOf([...changed, ...clear]);
    });
  }
  return shapes;
}

/**
 * Two rows with the channel between: NMOS (and passives, blocks) below with risers up to
 * y = 0, PMOS above mirrored top to bottom so their risers hang down to y = `top`. Neighbouring
 * PMOS wells on one net are merged (the gap filled with well) where neither needs its own.
 */
function placeTwoRows(rules: DrcRules, units: Unit[], top: number, isolated: Set<string>, rows?: SymmetricRows): Placement {
  const lam = rules.lambda;
  const lower = units.filter((u) => !onlyPmos(u));
  const upper = units.filter(onlyPmos);
  const out = placeRow(rules, lower, rows?.lowerGaps, rows?.lowerDx ?? 0);
  let cursor = rows?.upperDx ?? 0;
  let prevWell: Box | null = null, prevNet: string | undefined, prevOwn = false;
  upper.forEach((u, i) => {
    const bb = u.extent ?? bboxOf(u.shapes);
    const dx = cursor - bb.x1, dy = top + u.yMax;
    const before = out.shapes.length;
    putUnit(out, u, dx, dy, true);
    const wellShapes = out.shapes.slice(before).filter((s) => s.layer === "NWELL");
    const well = wellShapes.length ? bboxOf(wellShapes) : null;
    const net = wellShapes[0]?.net;
    const own = u.devices.some((d) => isolated.has(d.id) || !!rules.deviceWellSpacing?.[d.device]);
    if (prevWell && well && prevNet === net && !own && !prevOwn) {
      const y1 = Math.max(prevWell.y1, well.y1), y2 = Math.min(prevWell.y2, well.y2);
      if (y2 - y1 >= (rules.minWidth.NWELL ?? 0)) out.shapes.push({ id: newShapeId(), layer: "NWELL", x1: prevWell.x2, y1, x2: well.x1, y2, net, role: "well" });
    }
    prevWell = well;
    prevNet = net;
    prevOwn = own;
    const next = upper[i + 1];
    const nextOwn = !!next?.devices.some((d) => isolated.has(d.id) || !!rules.deviceWellSpacing?.[d.device]);
    const merge = !!next && !own && !nextOwn && next.shapes.find((s) => s.layer === "NWELL")?.net === net;
    cursor = bb.x2 + dx + (rows ? rows.upperGaps[i] : Math.max(10 * lam, ceil5(wellGapBetween(rules, u, next, merge))));
  });
  return out;
}

/** The symmetric floorplan in two rows: each row's gaps, and the shift that puts both rows' axes on one line. */
interface SymmetricRows { lowerGaps: number[]; upperGaps: number[]; lowerDx: number; upperDx: number }

/**
 * The order of a row of blocks with the shortest total span of the nets between them (each net from
 * its leftmost to its rightmost block, by the blocks' centres), supplies left out; every order is
 * tried for up to seven blocks, ties kept in the given order.
 */
export function shortestBlockOrder<T extends { id: string; child: LayoutCell; nets: Record<string, string> }>(blocks: T[], skip: Set<string>): T[] {
  if (blocks.length < 3 || blocks.length > 7) return blocks;
  const netsOf = blocks.map((b) => new Set(Object.values(b.nets).filter((n) => !skip.has(n))));
  const cost = (order: number[]) => {
    let x = 0;
    const at: number[] = [];
    for (const i of order) {
      const w = blocks[i].child.bbox.x2 - blocks[i].child.bbox.x1;
      at[i] = x + w / 2;
      x += w;
    }
    const span = new Map<string, [number, number]>();
    order.forEach((i) => {
      for (const n of netsOf[i]) {
        const s = span.get(n);
        span.set(n, s ? [Math.min(s[0], at[i]), Math.max(s[1], at[i])] : [at[i], at[i]]);
      }
    });
    let c = 0;
    for (const [a, b] of span.values()) c += b - a;
    return c;
  };
  let best = blocks.map((_, i) => i);
  let bestCost = cost(best);
  const perm = (rest: number[], done: number[]) => {
    if (!rest.length) {
      const c = cost(done);
      if (c < bestCost - 1e-6) (best = [...done]), (bestCost = c);
      return;
    }
    rest.forEach((i, k) => perm([...rest.slice(0, k), ...rest.slice(k + 1)], [...done, i]));
  };
  perm(best, []);
  return best.map((i) => blocks[i]);
}

function generateCell(circuit0: Circuit, env: LayoutEnv, opts0: GenerateOptions, trail: string[]): LayoutCell {
  const pdk = env.pdk;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  // A hardened macro beside devices of the cell's own: the devices become a block of their own
  // (generated here, with the cell's layout constraints), so the cell is made of blocks only and
  // the composer places and routes it with the macro. LVS flattens the block back into the cell.
  const wrapped = devicesBesideMacros(circuit0, env, opts0, trail);
  const circuit = wrapped?.circuit ?? circuit0;
  const opts = wrapped?.opts ?? opts0;
  const built = buildUnits(circuit, env, opts, trail);
  if (wrapped) {
    built.notes.unshift(wrapped.note);
    // The block holds devices of the cell's own, so a net only they use keeps the cell's name (qb, not
    // XDEV/qb), as the schematic, LVS and the extraction call it.
    for (const u of built.units) if (u.ref?.id === wrapped.id) u.ref = { ...u.ref, nets: { ...Object.fromEntries(wrapped.inner.map((n) => [n, n])), ...u.ref.nets } };
  }
  const { notes, withheld } = built;
  const library: Record<string, LayoutCell> = { ...built.library };
  const constraints = opts.layoutConstraints ?? [];
  const devC = deviceConstraintsOf(constraints);
  const wiring = wiringOf(opts);
  const route = wiring === "full";
  const bare = wiring === "devices-only";

  // A hardened macro has no risers for the channel router: it is placed only in a cell of blocks, by the composer.
  const isMacro = (u: Unit) => !!u.ref && !!library[u.ref.cell]?.foundry?.macro;
  const macros = built.units.filter(isMacro);
  if (macros.length && !built.units.every((u) => u.ref)) {
    const ids = macros.map((u) => u.ref!.id).join(", ");
    notes.push(`${ids}: a hardened macro is placed only in a cell made of blocks, and this cell has devices of its own, so ${ids} ${macros.length > 1 ? "are" : "is"} left out. Put the analog devices in a block of their own, or place the macro by hand (MCP patch_layout place_cell with macro) and route it (route_open).`);
    built.units = built.units.filter((u) => !isMacro(u));
  }
  // A block whose layout has pins off its top edge has no risers for the channel router: only the
  // composer, which routes to any pin, places it (devices of the cell's own are a block beside it).
  const offTop = built.units.filter((u) => {
    const child = u.ref ? library[u.ref.cell] : undefined;
    return !!child && !child.foundry && pinsOffTop(child);
  });
  // A cell of blocks only, in rows: placed, routed and pinned by the composer.
  if ((opts.maxWidth !== undefined || opts.blockRows?.length || macros.length || offTop.length) && built.units.length) {
    if (built.units.every((u) => u.ref)) {
      const supplies = supplyNets(circuit);
      // The cell's own pins (every net the blocks share when it names none), and its supplies.
      // (A net only the cell's own devices beside a macro use is on their block alone: not a pin.)
      const inner = new Set(wrapped?.inner ?? []);
      const own = opts.ports ?? (circuit.ports?.length ? circuit.ports : [...new Set(built.units.flatMap((u) => Object.values(u.ref!.nets ?? {})))].filter((n) => !inner.has(n)));
      const ports = [...new Set([...own, ...supplies])];
      const template: LayoutCell = { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules, notes: [] };
      let blocks = built.units.map((u) => ({ id: u.ref!.id, child: library[u.ref!.cell], nets: u.ref!.nets ?? {} }));
      // With a macro and no rows given, the blocks go in the order that keeps connected ones close
      // (a macro's pins are on its edges, and a long run to them trips the process antenna).
      if (macros.length && !opts.blockRows?.length) blocks = shortestBlockOrder(blocks, new Set(supplies));
      const edges = Object.fromEntries(ports.map((p) => [p, opts.pinEdges?.[p] ?? (supplies.includes(p) ? "N" : "S")])) as Record<string, PinEdge>;
      const r = composeBlockRows(template, blocks, { ...(opts.maxWidth !== undefined ? { maxWidth: opts.maxWidth } : {}), ...(opts.blockRows?.length ? { rows: opts.blockRows } : {}), ...(opts.blockGap !== undefined ? { gap: opts.blockGap } : {}), ports, pinEdges: edges });
      return { ...r.layout, notes: [...notes, ...r.notes], ...(constraints.length ? { layoutConstraints: constraints } : {}) };
    }
    if (opts.maxWidth !== undefined || opts.blockRows?.length) notes.push("Rows: maxWidth and blockRows arrange a cell made only of blocks; this cell has devices of its own, so it is laid out in one row.");
  }

  let floorplan: Floorplan = floorplanOf(opts);
  if (floorplan === "2d-rows" && (opts.portsOnTop || !built.units.some(onlyPmos) || built.units.every(onlyPmos))) {
    if (!opts.portsOnTop) notes.push("Floorplan: two rows need PMOS and other devices; this cell is laid out in one row.");
    floorplan = "row";
  }
  let units = built.units;
  let gaps: number[] | undefined;
  let sym: SymmetryConstraint | undefined;
  let symRows: SymmetricRows | undefined;
  if (floorplan === "symmetric") {
    const syms = constraints.filter((c): c is SymmetryConstraint => c.kind === "symmetry");
    sym = verticalSymmetry(syms);
    if (!sym) notes.push(syms.length ? "Floorplan: the symmetric floorplan mirrors about a vertical axis; this cell's symmetry is horizontal, so it is laid out in one row." : "Floorplan: symmetric, but the cell has no symmetry constraint. Add one (Constraints, Symmetry) and regenerate.");
    if (syms.length > 1) notes.push("Floorplan: only the first vertical symmetry constraint shapes the placement.");
    const upper = units.filter(onlyPmos), lower = units.filter((u) => !onlyPmos(u));
    if (sym && !opts.portsOnTop && upper.length && lower.length) {
      // PMOS over the channel and the rest under it, each row mirrored about one axis (a
      // StrongARM's loads over its latch and input pair), so the cell is not one long row.
      const lo = symmetricRow(rules, lower, sym, notes, units), up = symmetricRow(rules, upper, sym, notes, units);
      const rowOf = (id: string) => (upper.some((u) => u.devices.some((d) => d.id === id)) ? "upper" : lower.some((u) => u.devices.some((d) => d.id === id) || u.ref?.id === id) ? "lower" : undefined);
      const across = sym.pairs.filter(([a, b]) => a !== b && rowOf(a) && rowOf(b) && rowOf(a) !== rowOf(b));
      if (across.length) notes.push(`${sym.id}: ${across.map(([a, b]) => `${a} and ${b}`).join(", ")} stand in different rows (PMOS over the channel, the rest under it), so ${across.length > 1 ? "they are" : "it is"} not mirrored. Pair devices of one kind.`);
      const axisOf = (r: { units: Unit[]; gaps: number[]; s0: number }) => {
        const sp = rowSpans(rules, r.units, r.gaps).slice(r.s0);
        return sp.length ? (sp[0].x1 + sp[sp.length - 1].x2) / 2 : undefined;
      };
      const al = axisOf(lo), au = axisOf(up);
      const shift = al !== undefined && au !== undefined ? snapGrid(al - au, rules.grid && rules.grid > 0 ? rules.grid : 5) : 0;
      symRows = { lowerGaps: lo.gaps, upperGaps: up.gaps, lowerDx: Math.max(0, -shift), upperDx: Math.max(0, shift) };
      units = [...lo.units, ...up.units];
    } else ({ units, gaps } = symmetricRow(rules, units, sym, notes));
  } else {
    const s = constraints.find((c): c is SymmetryConstraint => c.kind === "symmetry" && c.axis === "vertical");
    if (s) notes.push(`${s.id}: this floorplan does not mirror the symmetry's pairs, so their nets' wiring and parasitics differ (a comparator's offset after layout). Choose the symmetric floorplan to mirror them.`);
  }

  const isolated = new Set([...devC.values()].filter((c) => c.isolatedWell).map((c) => c.device));
  if ((opts.placement ?? "optimized") === "optimized" && floorplan !== "symmetric") {
    const ch = channelGeometry(rules);
    const r = optimizePlacement(
      rules,
      units,
      {
        twoRows: floorplan === "2d-rows",
        fixedOrientation: (u) => u.devices.some((d) => !!devC.get(d.id)?.orientation),
        pitch: ch.pitch,
        endGap: ch.endGap,
        edges: opts.portsOnTop || bare ? {} : opts.pinEdges,
        wellGap: (a, b, merged) => wellGapBetween(rules, a, b, merged),
        ownWell: (u) => u.devices.some((d) => isolated.has(d.id) || !!rules.deviceWellSpacing?.[d.device]),
      },
      mirrorUnitX,
    );
    units = r.units;
    if (r.skipped) notes.push("Placement: too many devices to reorder; they are in the schematic's order. Split the cell into blocks for an optimised placement.");
  }

  // Channel tracks: one track per multi-column net (and per net with an E or W pin), left-edge packed.
  const edges = opts.portsOnTop || bare ? {} : { ...(opts.pinEdges ?? {}) };
  if (bare && Object.keys(opts.pinEdges ?? {}).length) notes.push("Pin edges: with devices-only wiring each pin stays on its device's terminal pad. Route the net to the edge by hand, or generate with the channel to place it there.");
  const twoRows = floorplan === "2d-rows" || !!symRows;
  if (twoRows) for (const [net, e] of Object.entries(edges)) if (e === "N") {
    notes.push(`${net}: an N pin is not drawn in two rows (the PMOS row is on top); it stays at its column. Ask for E or W to bring it to the cell's edge.`);
    delete edges[net];
  }
  for (const [net, e] of Object.entries(edges)) if (e === "S") {
    notes.push(`${net}: the devices fill the cell's south side, so its pin stays at its column on the channel's edge. Ask for E or W to bring it to the cell's edge.`);
    delete edges[net];
  }
  // Placement does not depend on the tracks, so a first pass gives the columns' x positions.
  const trial = twoRows ? placeTwoRows(rules, units, 0, isolated, symRows) : placeRow(rules, units, gaps);
  const byNet = new Map<string, PlacedColumn[]>();
  for (const c of trial.columns) {
    const list = byNet.get(c.net);
    if (list) list.push(c);
    else byNet.set(c.net, [c]);
  }
  // The symmetric floorplan's nets in mirror pairs about its axis: their tracks are drawn mirrored too.
  const mirror = route && sym ? mirrorNets(trial.columns, sym, rules) : undefined;
  // Loops, not Math.min(...shapes): spreading every shape overflows the call stack on a large cell.
  let xmin = 0, xmax = 0;
  for (const s of trial.shapes) {
    if (s.x1 < xmin) xmin = s.x1;
    if (s.x2 > xmax) xmax = s.x2;
  }
  for (const r of trial.refs) {
    const b = refBoxOf(r, library[r.cell]?.bbox ?? { x1: 0, y1: 0, x2: 0, y2: 0 });
    if (b.x1 < xmin) xmin = b.x1;
    if (b.x2 > xmax) xmax = b.x2;
  }
  // A column joined to its track: a metal-2 riser, or (`bridge`, for a gate the riser would
  // give an antenna) a short riser, a metal-3 landing under the channel and metal 4 up to the track.
  const colKey = (c: PlacedColumn) => `${c.net}|${c.x1}|${c.down ? "d" : "u"}`;
  // Net rules: a net with a minimum width gets its track, risers and cuts at that width (`wideCols`).
  const wide = route ? netWidthRules(constraints, rules) : new Map<string, number>();
  const ch = channelGeometry(rules);
  const wideCols = (bridge: Set<string>) => widenColumns(rules, trial, wide, bridge, colKey, floorplan === "row");
  const noteOnce = (text: string) => {
    if (!notes.includes(text)) notes.push(text);
  };
  // `shapes`: the crossover and its hop; `hop`: the hop's own; `pieces`: `q`'s track cut for it.
  type Crossing = { key: string; shapes: LayoutRect[]; hop: LayoutRect[]; pieces: LayoutRect[] };
  const draw = (bridge: Set<string>, noTwist: Set<string>, noHop: Set<string>): { cell: LayoutCell; risers: Map<string, { key: string; net: string }>; crossings: Crossing[] } => {
    const risers = new Map<string, { key: string; net: string }>();
    const colBox = wideCols(bridge);
    const bx = (c: PlacedColumn): { x1: number; x2: number } => colBox.riser.get(colKey(c)) ?? c;
    // A track takes `rows` track rows when it is wider than one, `below` above the lowest so the
    // track under it keeps `space`, the spacing it needs (a wide wire's, when it is one).
    type Span = TrackSpan;
    const spans: Span[] = [];
    if (route)
      for (const [net, cs] of byNet) {
        const e = edges[net];
        if (cs.length < 2 && e !== "E" && e !== "W") continue;
        // A via 3 at a track's end needs the track to reach past it by its end enclosure.
        const over = cs.some((c) => c.down || bridge.has(colKey(c))) ? trackOverhang(rules) : 0;
        // An edge pin's track runs to the cell's edge, or past it to a column widened beyond it.
        const lo = cs.reduce((m, c) => Math.min(m, bx(c).x1), Infinity) - over;
        const hi = cs.reduce((m, c) => Math.max(m, bx(c).x2), -Infinity) + over;
        const x1 = e === "W" ? Math.min(xmin, lo) : lo;
        const x2 = e === "E" ? Math.max(xmax, hi) : hi;
        const w = Math.max(ch.trackW, wide.get(net) ?? 0);
        if (w === ch.trackW) {
          spans.push({ net, x1, x2, track: -1, w, rows: 1, below: 0, space: ch.endGap, ...(e ? { edge: e } : {}) });
          continue;
        }
        const space = Math.max(ch.endGap, clearanceOf(rules, "MET3", [{ x1, y1: 0, x2, y2: w }]));
        const below = Math.max(0, space - ch.trackGap);
        spans.push({ net, x1, x2, track: -1, w, rows: Math.ceil((below + w + space) / ch.pitch), below, space, ...(e ? { edge: e } : {}) });
      }
    const rowsUsed: { x1: number; x2: number; space: number }[][] = [];
    const free = (t: number, sp: { x1: number; x2: number; space: number }) => (rowsUsed[t] ?? []).every((o) => o.x2 + Math.max(o.space, sp.space) <= sp.x1 || sp.x2 + Math.max(o.space, sp.space) <= o.x1);
    // The symmetric floorplan's mirrored nets (`mirror`) on mirrored tracks: a pair apart shares one
    // track, a pair across the axis twists there over two (each net half on each), and a net that is
    // its own mirror has a track of its own; so each net of a pair sees the same wiring around it.
    const crossings: Twist[] = [];
    const symmetric = !!mirror && spans.every((sp) => sp.rows === 1);
    if (mirror && !symmetric) noteOnce("Symmetry: a net width rule takes several track rows, so the channel's tracks are packed as in a row, not mirrored. Check the mirrored nets' parasitics after extraction.");
    if (symmetric) {
      const plan = symmetricTracks(rules, spans, mirror!, byNet, ch, noTwist, noteOnce);
      spans.length = 0;
      // Twists (packed first, all across the axis, so one over the other) keep their metal-4
      // jumpers apart: one right over a twist whose jumper runs along its lower track runs along
      // its upper track (their risers at either end), and none goes right over one along its upper
      // track (the two jumpers would be on neighbouring tracks): it moves up one, over a track left to other nets.
      const under = (t: number) => crossings.find((c) => c.track + TWIST_STEP === t - 1);
      // A twist's rows between its two tracks hold only its crossover (`mid`).
      const segsAt = (it: (typeof plan.items)[number], k: number) => (it.mid && k > 0 && k < it.rows - 1 ? it.mid : it.segs);
      for (const it of plan.items) {
        let t = 0;
        while (!Array.from({ length: it.rows }, (_, k) => segsAt(it, k).every((sg) => free(t + k, sg))).every(Boolean) || (it.twist && under(t)?.low === false)) t++;
        for (let k = 0; k < it.rows; k++) for (const sg of segsAt(it, k)) (rowsUsed[t + k] ??= []).push(sg);
        for (const sp of it.spans) {
          sp.track += t;
          spans.push(sp);
        }
        if (it.twist) {
          crossings.push({ ...it.twist, track: t, low: !under(t) });
          // The track left free under it keeps clear of the crossing: a net there would rise
          // through it (a column hanging down from the row above, on metal 4) beside the jumper.
          if (t > 0 && !crossings.some((c) => c.track <= t - 1 && t - 1 <= c.track + TWIST_STEP)) (rowsUsed[t - 1] ??= []).push({ x1: it.twist.cx1 - 2 * ch.pitch, x2: it.twist.cx2 + 2 * ch.pitch, space: ch.trackGap });
        }
      }
    } else {
      // Left-edge packing, the wide tracks first (lowest: their risers are the shortest).
      const order = [...spans].sort((a, b) => b.rows - a.rows || a.x1 - b.x1);
      for (const sp of order) {
        let t = 0;
        while (!Array.from({ length: sp.rows }, (_, k) => free(t + k, sp)).every(Boolean)) t++;
        for (let k = 0; k < sp.rows; k++) (rowsUsed[t + k] ??= []).push({ x1: sp.x1, x2: sp.x2, space: sp.space });
        sp.track = t;
      }
    }
    const trackEnd = rowsUsed;
    // Any order of whole tracks is as valid as the packing's: the tracks whose nets have the most
    // columns rising from below go lowest (shortest risers), the ones fed from the row above highest.
    // (Not with a track over several rows: those stay lowest, as packed; nor with mirrored tracks,
    // whose twists need their two tracks where they were packed.)
    if (!symmetric && trackEnd.length > 1 && spans.every((sp) => sp.rows === 1)) {
      const pull = trackEnd.map(() => 0);
      for (const sp of spans) for (const c of byNet.get(sp.net) ?? []) pull[sp.track] += c.down ? -1 : 1;
      const rank = pull.map((p, t) => ({ p, t })).sort((a, b) => b.p - a.p || a.t - b.t);
      const to = new Map(rank.map((r, k) => [r.t, k]));
      for (const sp of spans) sp.track = to.get(sp.track)!;
    }
    const { pitch, base, trackW } = ch;
    // Bridged columns land on metal 3 in a band under the first track.
    const band = bridge.size ? landingHeight(rules) + base : 0;
    const tracksTop = band + (trackEnd.length ? base + (trackEnd.length - 1) * pitch + trackW : base);
    const y3lo = tracksTop + ceil5(Math.max(3 * lam, rules.minSpacing.MET3 ?? 0, rules.minSpacing.MET2 ?? 0));
    const channelTop = y3lo + landingHeight(rules);
    const placed = twoRows ? placeTwoRows(rules, units, channelTop, isolated, symRows) : trial;
    for (const [k, v] of Object.entries(placed.library)) library[k] = v;
    let shapes = [...placed.shapes];
    const columns = placed.columns;
    const devices = placed.devices;
    const refs = placed.refs;
    // In one row the channel sits above everything the units drew (a block's pins may stand above y = 0).
    const lift = twoRows ? 0 : Math.max(0, bboxOf(shapes.length ? shapes : [{ x1: 0, y1: 0, x2: 0, y2: 0 }]).y2);

    const terminals: LayoutTerminal[] = [];
    for (const c of columns) for (const p of c.pins) terminals.push({ device: p.device, pin: p.pin, net: c.net, x: (c.x1 + c.x2) / 2, y: c.at ?? c.ay, layer: "MET2" });

    const nets = new Map<string, PlacedColumn[]>();
    for (const c of columns) {
      const list = nets.get(c.net);
      if (list) list.push(c);
      else nets.set(c.net, [c]);
    }
    const pins: LayoutPin[] = [];
    // A wide net's column widened down its unit's own riser too, where the device's metal 2 leaves room.
    for (const c of columns) {
      const f = colBox.foot.get(colKey(c));
      if (!f || c.at !== undefined) continue;
      const owners = [...new Set(c.pins.map((p) => p.device))];
      shapes.push({ id: newShapeId(), layer: "MET2", x1: f.x1, y1: Math.min(c.y1, c.ay), x2: f.x2, y2: Math.max(c.y1, c.ay), net: c.net, role: "strap", ...(owners.length === 1 ? { device: owners[0] } : {}) });
    }
    const routedFrom = shapes.length;
    // Up columns whose device rises on the track's metal (a foundry cell's riser above its keep-out):
    // tried straight into the track once every track is drawn (`straightRisers`).
    const straight: StraightJoin[] = [];
    for (const sp of spans) {
      const ty = lift + band + base + sp.track * pitch + sp.below;
      const tw = sp.w;
      shapes.push({ id: newShapeId(), layer: "MET3", x1: sp.x1, y1: ty, x2: sp.x2, y2: ty + tw, net: sp.net, role: "route" });
      const tc = snap(ty + tw / 2);
      for (const c of nets.get(sp.net) ?? []) {
        if (sp.cols && ((c.x1 + c.x2) / 2 < sp.cols[0] || (c.x1 + c.x2) / 2 > sp.cols[1])) continue;
        const b = { ...bx(c), net: c.net };
        const mid = (b.x1 + b.x2) / 2;
        if (!c.down && bridge.has(colKey(c))) {
          pushAll(shapes, upColumnShapes(rules, b, c.ay, lift + base, ty, tw));
          continue;
        }
        if (!c.down) {
          const riser: LayoutRect = { id: newShapeId(), layer: "MET2", x1: b.x1, y1: c.ay, x2: b.x2, y2: ty + tw, net: sp.net, role: "route" };
          risers.set(riser.id, { key: colKey(c), net: c.net });
          shapes.push(riser);
          const via: LayoutRect = { id: newShapeId(), layer: "VIA2", ...cutBox(rules, "VIA2", { x1: mid - lam, y1: tc - lam, x2: mid + lam, y2: tc + lam }), net: sp.net, role: "via" };
          shapes.push(via);
          straight.push({ c, riser, via, top: ty + tw });
          continue;
        }
        // Hanging down from the row above: metal 2, via 2, a metal-3 landing, via 3, metal 4 down to the track.
        pushAll(shapes, downColumnShapes(rules, b, c.ay, ty, tw));
      }
      if (sp.edge === "E" || sp.edge === "W") {
        const x1 = sp.edge === "W" ? sp.x1 : sp.x2 - tw;
        pins.push({ name: sp.net, net: sp.net, layer: "MET3", x1, y1: ty, x2: x1 + tw, y2: ty + tw });
      }
    }

    const crossed: Crossing[] = [];
    for (const tw of crossings) {
      const tyOf = (t: number) => lift + band + base + t * pitch;
      const key = `${tw.p}|${tw.q}`;
      const made = twistShapes(rules, tw, tyOf, trackW);
      // `q`'s track on the side the hop goes: its right half on the lower track, or its left on the upper.
      const y = tyOf(tw.low ? tw.track + TWIST_STEP : tw.track);
      const track = noHop.has(key) ? undefined : shapes.find((x) => x.layer === "MET3" && x.net === tw.q && x.y1 === y && (tw.low ? x.x2 === tw.xb : x.x1 === tw.xa));
      const hop = track && twistHop(rules, tw, tyOf, trackW, track, (nets.get(tw.q) ?? []).map(bx));
      if (hop) {
        shapes = shapes.filter((x) => x !== track);
        pushAll(shapes, hop.pieces);
        pushAll(made, hop.shapes);
      }
      pushAll(shapes, made);
      crossed.push({ key, shapes: made, hop: hop?.shapes ?? [], pieces: hop?.pieces ?? [] });
    }

    const labels: LayoutLabel[] = columns.map((c) => ({ text: c.net, layer: "MET2" as LayerName, x: (c.x1 + c.x2) / 2, y: c.at ?? (c.down ? c.ay + 2 * lam : c.ay - 2 * lam) }));
    const allNets = [...nets.keys()];
    const supplies = supplyNets(circuit);
    const ports = (opts.ports ? [...new Set([...opts.ports, ...supplies])] : allNets).filter((p) => nets.has(p));
    const refBoxes = refs.map((r) => refBoxOf(r, library[r.cell].bbox));
    const columnPin = (net: string): LayoutPin => {
      const cs = nets.get(net)!;
      // A mirrored net's pin on its column nearest the axis, so a pair's pins are mirror images
      // and the parent's wires to them start alike (a comparator's outputs into its latch).
      const ups = cs.filter((x) => !x.down);
      const near = mirror?.partner.has(net) ? [...(ups.length ? ups : cs)].sort((a, b) => Math.abs((a.x1 + a.x2) / 2 - mirror.axis) - Math.abs((b.x1 + b.x2) / 2 - mirror.axis))[0] : undefined;
      const c = near ?? ups[0] ?? cs[0];
      if (c.at !== undefined) return { name: net, net, layer: "MET2", x1: c.x1, y1: c.at - 2 * lam, x2: c.x2, y2: c.at + 2 * lam };
      return c.down ? { name: net, net, layer: "MET2", x1: c.x1, y1: c.ay, x2: c.x2, y2: c.ay + 4 * lam } : { name: net, net, layer: "MET2", x1: c.x1, y1: c.ay - 4 * lam, x2: c.x2, y2: c.ay };
    };
    if (opts.portsOnTop) {
      // Each pin's column goes on up past the channel to the top edge, where the parent meets it.
      const gap = ceil5(Math.max(4 * lam, rules.minSpacing.MET2 ?? 0, rules.minSpacing.MET3 ?? 0));
      const yTop = snap(Math.max(0, bboxOf([...shapes, ...refBoxes]).y2) + gap);
      for (const net of ports) {
        const c = nets.get(net)![0];
        shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: c.at ?? c.ay, x2: c.x2, y2: yTop, net, role: "route" });
        labels.push({ text: net, layer: "MET2", x: (c.x1 + c.x2) / 2, y: yTop - 2 * lam });
        pins.push({ name: net, net, layer: "MET2", x1: c.x1, y1: yTop - 4 * lam, x2: c.x2, y2: yTop });
      }
    } else {
      const yTop = snap(Math.max(0, bboxOf([...shapes, ...refBoxes]).y2) + ceil5(Math.max(4 * lam, rules.minSpacing.MET2 ?? 0, rules.minSpacing.MET3 ?? 0)));
      for (const net of ports) {
        if (pins.some((p) => p.net === net)) continue;
        if (edges[net] === "N") {
          const c = nets.get(net)!.find((x) => !x.down)!;
          shapes.push({ id: newShapeId(), layer: "MET2", ...bx(c), y1: c.ay, y2: yTop, net, role: "route" });
          labels.push({ text: net, layer: "MET2", x: (c.x1 + c.x2) / 2, y: yTop - 2 * lam });
          pins.push({ name: net, net, layer: "MET2", x1: c.x1, y1: yTop - 4 * lam, x2: c.x2, y2: yTop });
          continue;
        }
        pins.push(columnPin(net));
      }
    }
    if (straight.length) {
      const joined = straightRisers(rules, { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes, labels: [], pins: [], devices, terminals: [], ports: [], bbox: bboxOf(shapes), rules, notes: [], ...(refs.length ? { refs, library } : {}) }, straight);
      shapes = joined.shapes;
      for (const id of joined.dropped) risers.delete(id);
    }
    shapes = arrayWideCuts(rules, shapes, routedFrom, wide);
    if (wide.size) shapes = widenDeviceWiring(rules, { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes, labels: [], pins: [], devices, terminals: [], ports: [], bbox: bboxOf(shapes), rules, notes: [], ...(refs.length ? { refs, library } : {}) }, wide);
    const bb = grow(bboxOf([...shapes, ...refBoxes]), 2 * lam);
    const bbox = { x1: snap(bb.x1), y1: snap(bb.y1), x2: snap(bb.x2), y2: snap(bb.y2) };
    shapes.push({ id: newShapeId(), layer: "BOUNDARY", ...bbox, role: "cell" });
    for (const d of devices) if (withheld.has(d.id)) d.placeholder = true;
    const cell: LayoutCell = {
      name: opts.name ?? circuit.name,
      pdk: pdk.id,
      lambda: lam,
      shapes,
      labels,
      pins,
      devices,
      terminals,
      ports,
      bbox,
      rules,
      notes,
      ...(refs.length ? { refs, library } : {}),
      ...(constraints.length ? { layoutConstraints: constraints } : {}),
    };
    // A supply that reaches no routed column (only taps and rails): its rail is the pin.
    return { cell: addSupplyPins(cell, supplies).layout, risers, crossings: crossed };
  };
  // A twist whose crossover comes within spacing of another net's metal 3, metal 4 or via 3 (a
  // bridged column's riser, another twist), or that the built-in DRC flags, is drawn untwisted
  // instead: that pair on two tracks side by side.
  const bridge = new Set<string>();
  const noTwist = new Set<string>();
  // A twist whose resistance-matching hop clashes is drawn again without the hop first.
  const noHop = new Set<string>();
  let drawn!: ReturnType<typeof draw>;
  const redraw = () => {
    for (;;) {
      drawn = draw(bridge, noTwist, noHop);
      const bad = twistConflicts(rules, drawn.cell, drawn.crossings);
      if (!bad.length) return;
      // A clash may be a hop's: its own, or another crossover's beside it. Drop those hops and
      // draw again before any pair gives up its crossover.
      const margin = 4 * rules.lambda + Math.max(rules.minSpacing.MET3 ?? 0, rules.minSpacing.MET4 ?? 0, rules.minSpacing.VIA3 ?? 0);
      const hops = new Set<string>();
      for (const key of bad) {
        const own = drawn.crossings.find((c) => c.key === key);
        if (!own) continue;
        for (const c of drawn.crossings) if (c.hop.length && (c === own || gapOf(bboxOf(c.hop), grow(bboxOf(own.shapes), margin)) <= 0)) hops.add(c.key);
      }
      if (hops.size) {
        for (const key of hops) noHop.add(key);
        continue;
      }
      for (const key of bad) {
        noTwist.add(key);
        const [p, q] = key.split("|");
        noteOnce(`Symmetry: ${p} and ${q} could not cross over at the axis, so they run on tracks side by side. Check their parasitics after extraction.`);
      }
    }
  };
  redraw();
  if (!route) return longResistorNote(drawn.cell);
  // The band under the channel lengthens every other riser a little, which can tip one more
  // over the limit: bridge those too (the band does not grow again, so this settles at once).
  for (let pass = 0; pass < 3; pass++) {
    const more = [...antennaBridges(drawn.cell, drawn.risers, trial.columns)].filter((k) => !bridge.has(k));
    if (!more.length) break;
    for (const k of more) bridge.add(k);
    redraw();
  }
  // A width rule the risers could not meet (devices beside them leave no room) is said here, not
  // only by the constraint check afterwards.
  for (const [net, w] of wide) {
    const thin = narrowWires(drawn.cell, net, w);
    if (thin.length) drawn.cell.notes.push(`${net}: ${thin.length} wire${thin.length > 1 ? "s stay" : " stays"} under its ${(w / 1000).toFixed(3)} µm width (narrowest ${(Math.min(...thin.map((t) => t.width)) / 1000).toFixed(3)} µm), hemmed in by the devices beside ${thin.length > 1 ? "them" : "it"}. Space those devices apart, or widen by hand.`);
  }
  return longResistorNote(drawn.cell);
}

/** A straight resistor at least this long (nm) is worth folding when it makes the cell a long strip. */
const FOLD_HINT_NM = 20000;

/**
 * Long resistors drawn straight in a row make a cell a long, thin strip (a resistor DAC: 800 × 5 µm),
 * which no die or pad ring fits well: say which, and the folds that would make it squarer.
 */
function longResistorNote(cell: LayoutCell): LayoutCell {
  const w = cell.bbox.x2 - cell.bbox.x1, h = cell.bbox.y2 - cell.bbox.y1;
  if (w < 6 * h) return cell;
  // Each unit long and lying along the row (its box, of all its units, much lower than one unit is long).
  const long = cell.devices.filter((d) => d.kind === "resistor" && (d.folds ?? 1) <= 1 && d.l * 1000 >= FOLD_HINT_NM && d.bbox.y2 - d.bbox.y1 < (d.l * 1000) / 2);
  if (!long.length) return cell;
  const l = Math.max(...long.map((d) => d.l));
  const legs = Math.max(2, Math.ceil((l * 1000) / FOLD_HINT_NM));
  const ids = long.length > 4 ? `${long.slice(0, 3).map((d) => d.id).join(", ")} and ${long.length - 3} more` : long.map((d) => d.id).join(", ");
  const um = (v: number) => +(v / 1000).toFixed(1);
  cell.notes.push(`${ids}: drawn straight (up to ${+l.toFixed(1)} µm long), so the cell is a ${um(w)} × ${um(h)} µm strip. Fold them for a squarer block: a device layout constraint with folds ${legs} on each (legs of about ${+(l / legs).toFixed(1)} µm), then generate again.`);
  return cell;
}

/** Device terminals that land on a diffusion (they discharge the net while the chip is built). */
const onDiffusion = (kind: LayoutDevice["kind"], pin: string) => (kind === "nmos" || kind === "pmos" ? pin !== "g" : kind !== "resistor" && kind !== "capacitor" && kind !== "inductor");

/**
 * The up-going columns to draw bridged (`draw`'s `bridge`): the ones in an antenna finding of the
 * generated cell whose net has a diffusion somewhere (with none, as on an input nothing drives,
 * no routing can help: that is for an antenna diode).
 */
function antennaBridges(cell: LayoutCell, risers: Map<string, { key: string; net: string }>, columns: PlacedColumn[]): Set<string> {
  const out = new Set<string>();
  if (!risers.size) return out;
  const kindOf = new Map(cell.devices.map((d) => [d.id, d.kind]));
  const diffNets = new Set<string>();
  for (const c of columns) if (c.pins.some((p) => { const k = kindOf.get(p.device); return k === undefined || onDiffusion(k, p.pin); })) diffNets.add(c.net);
  for (const v of runAntennaCheck(cell)) {
    for (const id of v.shapes) {
      const r = risers.get(id);
      if (r && diffNets.has(r.net)) out.add(r.key);
    }
  }
  return out;
}
