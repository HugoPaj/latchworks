// Generate-from-source: every PDK device of a circuit as a PCell (layout-mos.ts,
// layout-passives.ts, layout-foundry-place.ts) or a modgen of matched devices (layout-modgen.ts),
// each block of a subcircuit as a placed sub-cell, placed by a floorplan (one row; PMOS over NMOS
// rows with the channel between; or symmetric about an axis), joined by a channel router, with
// pins and labels. Pure; nothing here names a specific PDK.

import { chipScope, joinProbeNets } from "./chip-parts.ts";
import type { Circuit, DeviceInstance } from "./netlist.ts";
import { findDevice, type PdkDevice } from "./pdk.ts";
import { foundryCellMismatch } from "./foundry-cells.ts";
import { paramValueProblem, signoffExceptionAt } from "./device-offer.ts";
import {
  cutBox,
  deriveRules,
  wideWireThreshold,
  newShapeId,
  paramsOf,
  type Box,
  type DeviceConstraint,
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
  type SymmetryConstraint,
} from "./layout-types.ts";
import { bboxOf, ceil5, ceilGrid, flattenLayout, grow, refBoxOf, snap, snapGrid } from "./layout-spatial.ts";
import { Builder, type Column, type Unit } from "./layout-pcell.ts";
import { findPairs, mosSpec, mosStrip, pairOrder, type DiffusionSplit, type MosSpec } from "./layout-mos.ts";
import { modgenOrder, mosFolded, mosModgen } from "./layout-modgen.ts";
import { bipolarUnit, capacitorUnit, diffResistorUnit, diodeUnit, wellResistorUnit, junctionDiodeUnit, mimUnit, mosVaractorUnit, pairVaractorUnit, resistorUnit, schottkyUnit, serpentineResistorUnit, slotResistorUnit } from "./layout-passives.ts";
import { foundryUnit } from "./layout-foundry-place.ts";
import { addSupplyPins, devicesNets, supplyNets } from "./layout-supply-pins.ts";
import { runAntennaCheck } from "./layout-drc.ts";
import { composeBlockRows } from "./layout-compose.ts";
import { optimizePlacement } from "./layout-place.ts";

export type Floorplan = "row" | "2d-rows" | "symmetric";
export type Wiring = "full" | "no-channel" | "devices-only";

/** The wiring `opts` asks for (`route: false` is "no-channel"). */
export function wiringOf(opts: Pick<GenerateOptions, "route" | "wiring">): Wiring {
  return opts.wiring ?? (opts.route === false ? "no-channel" : "full");
}
export type PinEdge = "N" | "S" | "E" | "W";

export interface GenerateOptions {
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
   * "symmetric": one row with the `symmetry` constraint's pairs mirrored about its axis.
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
export function generateLayoutFromCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions = {}): LayoutCell {
  // A loop probe is a plain wire on the chip: its two nets are drawn as one.
  return generateCell(joinProbeNets(circuit), env, opts, []);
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

/** A unit's shapes, columns and devices mirrored left to right about x = 0 (orientation MY). */
export function mirrorUnitX(u: Unit): Unit {
  const m = <T extends Box>(b: T): T => ({ ...b, x1: -b.x2, x2: -b.x1 });
  return {
    ...u,
    shapes: u.shapes.map(m),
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
      units.push(oriented(mosModgen(rules, specs, grp.pattern, { dummies: grp.dummies ?? !!opts.addDummies, guard: grp.guardRing ?? !!opts.guardRings, tie: opts.bodyTies !== false, ...(split ? { split } : {}), group: grp.id, minFingerW: wMin ? Math.round(wMin * 1000) : undefined }), grp.devices));
      for (const s of specs) used.add(s.id);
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
    const guard = dc?.guardRing ?? !!opts.guardRings;
    const o = { dummies: dc?.dummies ?? !!opts.addDummies, guard, tie, doubleGate: dc?.doubleGateContact ?? !!opts.doubleGateContact, outerRing: guard ? outerRing(sp.kind, [sp.id]) : undefined, ...(split ? { split } : {}) };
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
    const m = Math.max(1, Math.round(p.m ?? 1));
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
      notes.push(`${inst.id}: ${dev.label ?? dev.id} is drawn straight: ${slot ? "its heads hold the foundry's slot contacts" : "its body is diffusion"}, and the generator folds poly bodies only. Clear its folds, or split it into resistors in series.`);
      legs = 0;
    }
    if (legs && lNm / legs <= wNm) {
      notes.push(`${inst.id}: ${legs} legs of ${(lNm / legs / 1000).toFixed(3)} µm would be shorter than the body is wide; it is drawn straight. Use fewer legs.`);
      legs = 0;
    }
    const list: Unit[] = [];
    for (let k = 0; k < m; k++) {
      const unitId = inst.id;
      const devLayout = pdk.layout?.devices?.[dev.id];
      if (cellId) list.push(foundryUnit(pdk, rules, k ? `${inst.id}_${k + 1}` : inst.id, inst.id, dev, nets, cellId, m));
      else if (dev.kind === "resistor" && diffBody?.layer === "NWELL") list.push(wellResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, diffBody, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor" && diffBody) list.push(diffResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, diffBody, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor" && slot) list.push(slotResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, slot, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor" && legs) list.push(serpentineResistorUnit(rules, unitId, dev, nets, wNm, lNm, p, legs, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      else if (dev.kind === "resistor") list.push(resistorUnit(rules, unitId, dev, nets, wNm, lNm, p, devLayout?.contactGap ?? 0, devLayout?.tieGap ?? 0));
      else if (dev.kind === "capacitor") {
        const rec = devLayout?.mim;
        const vrec = devLayout?.mosVaractor, prec = devLayout?.varactorPair;
        list.push(rec ? mimUnit(rules, unitId, dev, nets, wNm, lNm, p, rec) : vrec ? mosVaractorUnit(rules, unitId, dev, nets, wNm, lNm, p, vrec) : prec ? pairVaractorUnit(rules, unitId, dev, nets, wNm, lNm, p, prec) : capacitorUnit(rules, unitId, dev, nets, wNm, lNm, p));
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
    if (grp.pattern === "common-centroid-2d") notes.push(`${grp.id}: passives are matched in one row (1D common centroid); a 2D arrangement is for transistors.`);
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
    if (!sub) continue;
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
    units.push(blockUnit(child, inst.id, nets));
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

/** A placed sub-cell as a unit: the child's flattened shapes (for spacing), its pins as risers. */
export function blockUnit(child: LayoutCell, id: string, nets: Record<string, string>): Unit {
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

/** The well gap two neighbouring units need (0 when not both have a well). */
export function wellGapBetween(rules: DrcRules, a: Unit, b: Unit | undefined): number {
  if (!b) return 0;
  const wells = a.shapes.some((s) => s.layer === "NWELL") && b.shapes.some((s) => s.layer === "NWELL");
  return wells ? Math.max(rules.minSpacing.NWELL ?? 0, ...[...a.devices, ...b.devices].map((d) => rules.deviceWellSpacing?.[d.device] ?? 0)) : 0;
}

/** Puts a unit's shapes, columns, devices and placement into `out`, moved by (dx, dy) and, for a row above the channel, mirrored top to bottom. */
export function putUnit(out: Placement, u: Unit, dx: number, dy: number, flipY = false) {
  const fy = (y: number) => (flipY ? -y : y);
  const mv = (b: Box): Box => ({ x1: b.x1 + dx, x2: b.x2 + dx, y1: Math.min(fy(b.y1), fy(b.y2)) + dy, y2: Math.max(fy(b.y1), fy(b.y2)) + dy });
  for (const c of u.columns) out.columns.push({ ...c, x1: c.x1 + dx, x2: c.x2 + dx, y1: fy(c.y1) + dy, ay: fy(u.yMax) + dy, ...(c.at !== undefined ? { at: fy(c.at) + dy } : {}), ...(flipY ? { down: true } : {}) });
  if (u.ref) out.refs.push({ ...u.ref, x: dx, y: dy });
  if (u.library) out.library[u.library.name] = u.library;
  if (!u.ref || u.library) for (const s of u.shapes) if (s.role !== "keepout") out.shapes.push({ ...s, ...mv(s) });
  for (const d of u.ref && !u.library ? [] : u.devices) {
    const existing = out.devices.find((e) => e.id === d.id);
    if (existing) {
      existing.bbox = bboxOf([existing.bbox, mv(d.bbox)]);
      continue;
    }
    out.devices.push({ ...d, bbox: mv(d.bbox) });
  }
}

/** The order and gaps of a symmetric row: the symmetry pairs mirrored about the middle of their section. */
function symmetricRow(rules: DrcRules, units: Unit[], sym: SymmetryConstraint | undefined, notes: string[]): { units: Unit[]; gaps: number[] } {
  const lam = rules.lambda;
  const unitOf = (id: string) => units.findIndex((u) => u.devices.some((d) => d.id === id) || u.ref?.id === id);
  const taken = new Set<number>();
  const pairs: [number, number][] = [];
  const self: number[] = [];
  for (const [a, b] of sym?.pairs ?? []) {
    const ia = unitOf(a), ib = unitOf(b);
    if (ia < 0 || ib < 0) {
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
  return { units: order, gaps };
}

/** One row: every unit's access edge on y = 0, spaced by 10 lambda (or the well spacing). */
function placeRow(rules: DrcRules, units: Unit[], gaps?: number[]): Placement {
  const lam = rules.lambda;
  const out: Placement = { shapes: [], columns: [], devices: [], refs: [], library: {} };
  let cursor = 0;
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
 * Two rows with the channel between: NMOS (and passives, blocks) below with risers up to
 * y = 0, PMOS above mirrored top to bottom so their risers hang down to y = `top`. Neighbouring
 * PMOS wells on one net are merged (the gap filled with well) where neither needs its own.
 */
function placeTwoRows(rules: DrcRules, units: Unit[], top: number, isolated: Set<string>): Placement {
  const lam = rules.lambda;
  const lower = units.filter((u) => !onlyPmos(u));
  const upper = units.filter(onlyPmos);
  const out = placeRow(rules, lower);
  let cursor = 0;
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
    cursor = bb.x2 + dx + (merge ? 10 * lam : Math.max(10 * lam, ceil5(wellGapBetween(rules, u, next))));
  });
  return out;
}

function generateCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions, trail: string[]): LayoutCell {
  const pdk = env.pdk;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  const built = buildUnits(circuit, env, opts, trail);
  const { notes, withheld } = built;
  const library: Record<string, LayoutCell> = { ...built.library };
  const constraints = opts.layoutConstraints ?? [];
  const devC = deviceConstraintsOf(constraints);
  const wiring = wiringOf(opts);
  const route = wiring === "full";
  const bare = wiring === "devices-only";

  // A cell of blocks only, in rows: placed, routed and pinned by the composer.
  if ((opts.maxWidth !== undefined || opts.blockRows?.length) && built.units.length) {
    if (built.units.every((u) => u.ref)) {
      const supplies = supplyNets(circuit);
      // The cell's own pins (every net the blocks share when it names none), and its supplies.
      const own = opts.ports ?? (circuit.ports?.length ? circuit.ports : [...new Set(built.units.flatMap((u) => Object.values(u.ref!.nets ?? {})))]);
      const ports = [...new Set([...own, ...supplies])];
      const template: LayoutCell = { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes: [], labels: [], pins: [], devices: [], terminals: [], ports: [], bbox: { x1: 0, y1: 0, x2: 0, y2: 0 }, rules, notes: [] };
      const blocks = built.units.map((u) => ({ id: u.ref!.id, child: library[u.ref!.cell], nets: u.ref!.nets ?? {} }));
      const edges = Object.fromEntries(ports.map((p) => [p, opts.pinEdges?.[p] ?? (supplies.includes(p) ? "N" : "S")])) as Record<string, PinEdge>;
      const r = composeBlockRows(template, blocks, { ...(opts.maxWidth !== undefined ? { maxWidth: opts.maxWidth } : {}), ...(opts.blockRows?.length ? { rows: opts.blockRows } : {}), ...(opts.blockGap !== undefined ? { gap: opts.blockGap } : {}), ports, pinEdges: edges });
      return { ...r.layout, notes: [...notes, ...r.notes], ...(constraints.length ? { layoutConstraints: constraints } : {}) };
    }
    notes.push("Rows: maxWidth and blockRows arrange a cell made only of blocks; this cell has devices of its own, so it is laid out in one row.");
  }

  let floorplan: Floorplan = opts.floorplan ?? "row";
  if (floorplan === "2d-rows" && (opts.portsOnTop || !built.units.some(onlyPmos) || built.units.every(onlyPmos))) {
    if (!opts.portsOnTop) notes.push("Floorplan: two rows need PMOS and other devices; this cell is laid out in one row.");
    floorplan = "row";
  }
  let units = built.units;
  let gaps: number[] | undefined;
  if (floorplan === "symmetric") {
    const syms = constraints.filter((c): c is SymmetryConstraint => c.kind === "symmetry");
    const sym = syms.find((s) => s.axis === "vertical");
    if (!sym) notes.push(syms.length ? "Floorplan: the symmetric floorplan mirrors about a vertical axis; this cell's symmetry is horizontal, so it is laid out in one row." : "Floorplan: symmetric, but the cell has no symmetry constraint. Add one (Constraints, Symmetry) and regenerate.");
    if (syms.length > 1) notes.push("Floorplan: only the first vertical symmetry constraint shapes the placement.");
    ({ units, gaps } = symmetricRow(rules, units, sym, notes));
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
        wellGap: (a, b) => wellGapBetween(rules, a, b),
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
  if (floorplan === "2d-rows") for (const [net, e] of Object.entries(edges)) if (e === "N") {
    notes.push(`${net}: an N pin is not drawn in two rows (the PMOS row is on top); it stays at its column.`);
    delete edges[net];
  }
  for (const [net, e] of Object.entries(edges)) if (e === "S") {
    notes.push(`${net}: the devices fill the cell's south side, so its pin stays at its column on the channel's edge.`);
    delete edges[net];
  }
  // Placement does not depend on the tracks, so a first pass gives the columns' x positions.
  const trial = floorplan === "2d-rows" ? placeTwoRows(rules, units, 0, isolated) : placeRow(rules, units, gaps);
  const byNet = new Map<string, PlacedColumn[]>();
  for (const c of trial.columns) {
    const list = byNet.get(c.net);
    if (list) list.push(c);
    else byNet.set(c.net, [c]);
  }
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
  const draw = (bridge: Set<string>): { cell: LayoutCell; risers: Map<string, { key: string; net: string }> } => {
    const risers = new Map<string, { key: string; net: string }>();
    type Span = { net: string; x1: number; x2: number; track: number; edge?: PinEdge };
    const spans: Span[] = [];
    if (route)
      for (const [net, cs] of byNet) {
        const e = edges[net];
        if (cs.length < 2 && e !== "E" && e !== "W") continue;
        // A via 3 at a track's end needs the track to reach past it by its end enclosure.
        const over = cs.some((c) => c.down || bridge.has(colKey(c))) ? trackOverhang(rules) : 0;
        const x1 = e === "W" ? xmin : cs.reduce((m, c) => Math.min(m, c.x1), Infinity) - over;
        const x2 = e === "E" ? xmax : cs.reduce((m, c) => Math.max(m, c.x2), -Infinity) + over;
        spans.push({ net, x1, x2, track: -1, ...(e ? { edge: e } : {}) });
      }
    spans.sort((a, b) => a.x1 - b.x1);
    const ch = channelGeometry(rules);
    const trackEnd: number[] = [];
    for (const sp of spans) {
      let t = trackEnd.findIndex((end) => end + ch.endGap <= sp.x1);
      if (t < 0) {
        t = trackEnd.length;
        trackEnd.push(0);
      }
      trackEnd[t] = sp.x2;
      sp.track = t;
    }
    // Any order of whole tracks is as valid as the packing's: the tracks whose nets have the most
    // columns rising from below go lowest (shortest risers), the ones fed from the row above highest.
    if (trackEnd.length > 1) {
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
    const placed = floorplan === "2d-rows" ? placeTwoRows(rules, units, channelTop, isolated) : trial;
    for (const [k, v] of Object.entries(placed.library)) library[k] = v;
    const shapes = [...placed.shapes];
    const columns = placed.columns;
    const devices = placed.devices;
    const refs = placed.refs;
    // In one row the channel sits above everything the units drew (a block's pins may stand above y = 0).
    const lift = floorplan === "2d-rows" ? 0 : Math.max(0, bboxOf(shapes.length ? shapes : [{ x1: 0, y1: 0, x2: 0, y2: 0 }]).y2);

    const terminals: LayoutTerminal[] = [];
    for (const c of columns) for (const p of c.pins) terminals.push({ device: p.device, pin: p.pin, net: c.net, x: (c.x1 + c.x2) / 2, y: c.at ?? c.ay, layer: "MET2" });

    const nets = new Map<string, PlacedColumn[]>();
    for (const c of columns) {
      const list = nets.get(c.net);
      if (list) list.push(c);
      else nets.set(c.net, [c]);
    }
    const pins: LayoutPin[] = [];
    for (const sp of spans) {
      const ty = lift + band + base + sp.track * pitch;
      shapes.push({ id: newShapeId(), layer: "MET3", x1: sp.x1, y1: ty, x2: sp.x2, y2: ty + trackW, net: sp.net, role: "route" });
      const tc = snap(ty + trackW / 2);
      for (const c of nets.get(sp.net) ?? []) {
        const mid = (c.x1 + c.x2) / 2;
        if (!c.down && bridge.has(colKey(c))) {
          pushAll(shapes, upColumnShapes(rules, c, c.ay, lift + base, ty, trackW));
          continue;
        }
        if (!c.down) {
          const riser: LayoutRect = { id: newShapeId(), layer: "MET2", x1: c.x1, y1: c.ay, x2: c.x2, y2: ty + trackW, net: sp.net, role: "route" };
          risers.set(riser.id, { key: colKey(c), net: c.net });
          shapes.push(riser);
          shapes.push({ id: newShapeId(), layer: "VIA2", ...cutBox(rules, "VIA2", { x1: mid - lam, y1: tc - lam, x2: mid + lam, y2: tc + lam }), net: sp.net, role: "via" });
          continue;
        }
        // Hanging down from the row above: metal 2, via 2, a metal-3 landing, via 3, metal 4 down to the track.
        pushAll(shapes, downColumnShapes(rules, c, c.ay, ty, trackW));
      }
      if (sp.edge === "E" || sp.edge === "W") {
        const x1 = sp.edge === "W" ? sp.x1 : sp.x2 - trackW;
        pins.push({ name: sp.net, net: sp.net, layer: "MET3", x1, y1: ty, x2: x1 + trackW, y2: ty + trackW });
      }
    }

    const labels: LayoutLabel[] = columns.map((c) => ({ text: c.net, layer: "MET2" as LayerName, x: (c.x1 + c.x2) / 2, y: c.at ?? (c.down ? c.ay + 2 * lam : c.ay - 2 * lam) }));
    const allNets = [...nets.keys()];
    const supplies = supplyNets(circuit);
    const ports = (opts.ports ? [...new Set([...opts.ports, ...supplies])] : allNets).filter((p) => nets.has(p));
    const refBoxes = refs.map((r) => refBoxOf(r, library[r.cell].bbox));
    const columnPin = (net: string): LayoutPin => {
      const cs = nets.get(net)!;
      const c = cs.find((x) => !x.down) ?? cs[0];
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
          shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: c.ay, x2: c.x2, y2: yTop, net, role: "route" });
          labels.push({ text: net, layer: "MET2", x: (c.x1 + c.x2) / 2, y: yTop - 2 * lam });
          pins.push({ name: net, net, layer: "MET2", x1: c.x1, y1: yTop - 4 * lam, x2: c.x2, y2: yTop });
          continue;
        }
        pins.push(columnPin(net));
      }
    }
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
    return { cell: addSupplyPins(cell, supplies).layout, risers };
  };
  let drawn = draw(new Set());
  if (!route) return drawn.cell;
  // The band under the channel lengthens every other riser a little, which can tip one more
  // over the limit: bridge those too (the band does not grow again, so this settles at once).
  const bridge = new Set<string>();
  for (let pass = 0; pass < 3; pass++) {
    const more = [...antennaBridges(drawn.cell, drawn.risers, trial.columns)].filter((k) => !bridge.has(k));
    if (!more.length) break;
    for (const k of more) bridge.add(k);
    drawn = draw(bridge);
  }
  return drawn.cell;
}

/** Device terminals that land on a diffusion (they discharge the net while the chip is built). */
const onDiffusion = (kind: LayoutDevice["kind"], pin: string) => (kind === "nmos" || kind === "pmos" ? pin !== "g" : kind !== "resistor" && kind !== "capacitor");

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
