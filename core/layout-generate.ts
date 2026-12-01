// Generate-from-source: every PDK device of a circuit as a PCell (layout-mos.ts,
// layout-passives.ts, layout-foundry-place.ts), each block of a subcircuit as a placed sub-cell,
// all placed in one row, joined by a metal-3 channel router, with pins and labels.
// Pure; nothing here names a specific PDK.

import { chipScope } from "./chip-parts.ts";
import type { Circuit, DeviceInstance } from "./netlist.ts";
import { findDevice, type PdkDevice } from "./pdk.ts";
import { foundryCellMismatch } from "./foundry-cells.ts";
import { paramValueProblem } from "./device-offer.ts";
import {
  cutBox,
  deriveRules,
  newShapeId,
  paramsOf,
  type Box,
  type LayerName,
  type LayoutCell,
  type LayoutDevice,
  type LayoutEnv,
  type LayoutLabel,
  type LayoutPin,
  type LayoutRect,
  type LayoutRef,
  type LayoutTerminal,
} from "./layout-types.ts";
import { bboxOf, ceil5, flattenLayout, grow, refBoxOf, snap } from "./layout-spatial.ts";
import type { Column, Unit } from "./layout-pcell.ts";
import { findPairs, mosSpec, mosStrip, pairOrder, type MosSpec } from "./layout-mos.ts";
import { bipolarUnit, capacitorUnit, diodeUnit, junctionDiodeUnit, mimUnit, resistorUnit } from "./layout-passives.ts";
import { foundryUnit } from "./layout-foundry-place.ts";
import { addSupplyPins, supplyNets } from "./layout-supply-pins.ts";

export interface GenerateOptions {
  /** Dummy poly fingers at both ends of every MOS strip. */
  addDummies?: boolean;
  /** Lay matched pairs (shared source, same size) out together: true = common-centroid. */
  matchPairs?: boolean | "common-centroid" | "interdigitated";
  /** A guard ring (substrate / well tie) around every MOS device or pair. */
  guardRings?: boolean;
  /** Route every net in a metal-3 channel above the devices (default true). */
  route?: boolean;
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
}

/**
 * Lays out every PDK device of a circuit (core `Circuit`, as produced from a schematic)
 * as parameterised cells in one row, ties them together in a metal-3 routing channel and
 * labels every net. Ideal sources and behavioural parts have no layout and are listed in
 * `notes`.
 */
export function generateLayoutFromCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions = {}): LayoutCell {
  return generateCell(circuit, env, opts, []);
}

/** The nets a block's sub-cell brings out: its ports, then the ground and global nets it uses. */
function blockNets(circuit: Circuit, sub: NonNullable<Circuit["subcircuits"]>[number], inst: { nets: string[] }): Record<string, string> {
  const nets: Record<string, string> = {};
  sub.ports.forEach((p, k) => (nets[p] = inst.nets[k] ?? circuit.ground));
  const globals = new Set(circuit.globals ?? []);
  for (const i of sub.instances) {
    if (!("device" in i)) continue;
    for (const n of Object.values(i.conn)) {
      if (n in nets) continue;
      if (n === "0" || n === circuit.ground) nets[n] = circuit.ground;
      else if (globals.has(n)) nets[n] = n;
    }
  }
  return nets;
}

function generateCell(circuit: Circuit, env: LayoutEnv, opts: GenerateOptions, trail: string[]): LayoutCell {
  const pdk = env.pdk;
  const rules = deriveRules(pdk);
  const lam = rules.lambda;
  const notes: string[] = [];
  const mos: MosSpec[] = [];
  const others: { inst: DeviceInstance; dev: PdkDevice }[] = [];
  const scope = chipScope(circuit);
  for (const p of scope.chip) notes.push(`${p.id}: no physical layout (${p.what} inside the cell; the chip needs a real one)`);
  for (const p of scope.testbench) notes.push(`${p.id}: no physical layout (${p.what}, testbench)`);
  // A value the package withholds (the models have it, its layout breaks a foundry rule) is drawn, but as a placeholder, and said so.
  const withheld = new Set<string>();
  for (const inst of circuit.instances) {
    if (!("device" in inst)) continue;
    const dev = findDevice(pdk, inst.device);
    for (const [k, def] of Object.entries(dev.params)) {
      const v = inst.params?.[k] ?? def.default;
      if (!def.withheld?.values.includes(v)) continue;
      withheld.add(inst.id);
      notes.push(`${inst.id}: ${paramValueProblem(pdk, dev.id, k, v, { fixedCell: false })} This one is drawn as a placeholder, not for tapeout.`);
    }
    if (dev.kind === "nmos" || dev.kind === "pmos") mos.push(mosSpec(pdk, inst, dev, rules));
    else others.push({ inst, dev });
  }

  const units: Unit[] = [];
  const style = opts.matchPairs === "interdigitated" ? "interdigitated" : "common-centroid";
  const paired = new Set<string>();
  if (opts.matchPairs) {
    for (const [a, b] of findPairs(mos)) {
      units.push(mosStrip(rules, [a, b], pairOrder(a.nf, style), { dummies: !!opts.addDummies, guard: !!opts.guardRings }));
      paired.add(a.id);
      paired.add(b.id);
    }
  }
  const rest = mos.filter((s) => !paired.has(s.id)).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "pmos" ? -1 : 1));
  for (const sp of rest) units.push(mosStrip(rules, [sp], Array(sp.nf).fill(0), { dummies: !!opts.addDummies, guard: !!opts.guardRings }));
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
    const first = units.length;
    for (let k = 0; k < m; k++) {
      const unitId = inst.id;
      if (cellId) units.push(foundryUnit(pdk, rules, k ? `${inst.id}_${k + 1}` : inst.id, inst.id, dev, nets, cellId, m));
      else if (dev.kind === "resistor") units.push(resistorUnit(rules, unitId, dev, nets, wNm, lNm, p, pdk.layout?.devices?.[dev.id]?.contactGap ?? 0, pdk.layout?.devices?.[dev.id]?.tieGap ?? 0));
      else if (dev.kind === "capacitor") {
        const rec = pdk.layout?.devices?.[dev.id]?.mim;
        units.push(rec ? mimUnit(rules, unitId, dev, nets, wNm, lNm, p, rec) : capacitorUnit(rules, unitId, dev, nets, wNm, lNm, p));
      }
      else if (dev.kind === "diode") {
        const rec = pdk.layout?.devices?.[dev.id]?.junction;
        units.push(rec ? junctionDiodeUnit(rules, unitId, dev, nets, wNm, lNm, p, rec, pdk.layout?.devices?.[dev.id]?.tieGap ?? 0) : diodeUnit(rules, unitId, dev, nets, wNm, lNm, p));
      }
      else units.push(bipolarUnit(rules, unitId, dev, nets, p));
    }
    if (off.length) for (const u of units.slice(first)) for (const d of u.devices) d.placeholder = true;
  }

  // Blocks of subcircuits this circuit defines: each is generated once as a sub-cell with its
  // pins on top, and placed like a device, its pins standing in for risers.
  const library: Record<string, LayoutCell> = {};
  const subs = new Map((circuit.subcircuits ?? []).map((sc) => [sc.name, sc]));
  for (const inst of circuit.instances) {
    if (!("block" in inst)) continue;
    const sub = subs.get(inst.block);
    if (!sub) continue;
    if (trail.includes(sub.name) || trail.length > 16) throw new Error(`Block ${inst.id} (${sub.name}) contains itself. Remove that block from its own schematic.`);
    const nets = blockNets(circuit, sub, inst);
    let child = library[sub.name];
    if (!child) {
      const subCircuit: Circuit = { ...circuit, name: sub.name, instances: sub.instances, ports: sub.ports, offChip: [], analyses: [] };
      child = generateCell(subCircuit, env, { ...opts, name: sub.name, ports: Object.keys(nets), portsOnTop: true }, [...trail, circuit.name]);
      library[sub.name] = child;
    }
    const ref: LayoutRef = { id: inst.id, cell: child.name, x: 0, y: 0, rot: 0, nets };
    const flat = flattenLayout({ ...child });
    const top = Math.max(...child.pins.map((p) => p.y2), 0);
    units.push({
      shapes: flat.shapes.filter((x) => x.layer !== "BOUNDARY"),
      columns: child.pins.map((p) => ({ net: nets[p.net] ?? p.net, pins: [], x1: p.x1, x2: p.x2, y1: p.y1 })),
      devices: flat.devices,
      yMax: top,
      ref,
    });
  }

  // Place in one row: every unit's access edge on y = 0, spaced by 10 lambda.
  const shapes: LayoutRect[] = [];
  const columns: Column[] = [];
  const devices: LayoutDevice[] = [];
  const refs: LayoutRef[] = [];
  let cursor = 0;
  for (const u of units) {
    const bb = bboxOf(u.shapes);
    const dx = cursor - bb.x1, dy = -u.yMax;
    const mv = (b: Box): Box => ({ x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy });
    for (const c of u.columns) columns.push({ ...c, x1: c.x1 + dx, x2: c.x2 + dx, y1: c.y1 + dy });
    if (u.ref) refs.push({ ...u.ref, x: dx, y: dy });
    if (u.library) library[u.library.name] = u.library;
    if (!u.ref || u.library) for (const s of u.shapes) if (s.role !== "keepout") shapes.push({ ...s, ...mv(s) });
    for (const d of u.ref && !u.library ? [] : u.devices) {
      const existing = devices.find((e) => e.id === d.id);
      if (existing) {
        existing.bbox = bboxOf([existing.bbox, mv(d.bbox)]);
        continue;
      }
      devices.push({ ...d, bbox: mv(d.bbox) });
    }
    // Two wells on different nets need the well spacing between them.
    const next = units[units.indexOf(u) + 1];
    const wells = u.shapes.some((s) => s.layer === "NWELL") && !!next?.shapes.some((s) => s.layer === "NWELL");
    const wellGap = wells ? Math.max(rules.minSpacing.NWELL ?? 0, ...[...u.devices, ...next!.devices].map((d) => rules.deviceWellSpacing?.[d.device] ?? 0)) : 0;
    cursor = bb.x2 + dx + Math.max(10 * lam, ceil5(wellGap));
  }

  const terminals: LayoutTerminal[] = [];
  for (const c of columns) for (const p of c.pins) terminals.push({ device: p.device, pin: p.pin, net: c.net, x: (c.x1 + c.x2) / 2, y: 0, layer: "MET2" });

  // Channel router: one metal-3 track per multi-pin net, left-edge packed.
  const route = opts.route ?? true;
  const byNet = new Map<string, Column[]>();
  for (const c of columns) {
    const list = byNet.get(c.net);
    if (list) list.push(c);
    else byNet.set(c.net, [c]);
  }
  if (route) {
    const base = Math.max(0, bboxOf(shapes).y2) + 4 * lam;
    const spans = [...byNet.entries()].filter(([, cs]) => cs.length > 1).map(([net, cs]) => ({ net, cs, x1: Math.min(...cs.map((c) => c.x1)), x2: Math.max(...cs.map((c) => c.x2)) })).sort((a, b) => a.x1 - b.x1);
    const trackEnd: number[] = [];
    for (const sp of spans) {
      let t = trackEnd.findIndex((end) => end + 3 * lam <= sp.x1);
      if (t < 0) {
        t = trackEnd.length;
        trackEnd.push(0);
      }
      trackEnd[t] = sp.x2;
      const ty = base + t * 7 * lam;
      shapes.push({ id: newShapeId(), layer: "MET3", x1: sp.x1, y1: ty, x2: sp.x2, y2: ty + 4 * lam, net: sp.net, role: "route" });
      for (const c of sp.cs) {
        const mid = (c.x1 + c.x2) / 2;
        shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: 0, x2: c.x2, y2: ty + 4 * lam, net: sp.net, role: "route" });
        shapes.push({ id: newShapeId(), layer: "VIA2", ...cutBox(rules, "VIA2", { x1: mid - lam, y1: ty + lam, x2: mid + lam, y2: ty + 3 * lam }), net: sp.net, role: "via" });
      }
    }
  }

  const labels: LayoutLabel[] = columns.map((c) => ({ text: c.net, layer: "MET2" as LayerName, x: (c.x1 + c.x2) / 2, y: -2 * lam }));
  const allNets = [...byNet.keys()];
  const supplies = supplyNets(circuit);
  const ports = (opts.ports ? [...new Set([...opts.ports, ...supplies])] : allNets).filter((p) => byNet.has(p));
  const refBoxes = refs.map((r) => refBoxOf(r, library[r.cell].bbox));
  let pins: LayoutPin[];
  if (opts.portsOnTop) {
    // Each pin's column goes on up past the channel to the top edge, where the parent meets it.
    const gap = ceil5(Math.max(4 * lam, rules.minSpacing.MET2 ?? 0, rules.minSpacing.MET3 ?? 0));
    const yTop = snap(Math.max(0, bboxOf([...shapes, ...refBoxes]).y2) + gap);
    pins = ports.map((net) => {
      const c = byNet.get(net)![0];
      shapes.push({ id: newShapeId(), layer: "MET2", x1: c.x1, y1: 0, x2: c.x2, y2: yTop, net, role: "route" });
      labels.push({ text: net, layer: "MET2", x: (c.x1 + c.x2) / 2, y: yTop - 2 * lam });
      return { name: net, net, layer: "MET2" as LayerName, x1: c.x1, y1: yTop - 4 * lam, x2: c.x2, y2: yTop };
    });
  } else
    pins = ports.map((net) => {
      const c = byNet.get(net)![0];
      return { name: net, net, layer: "MET2" as LayerName, x1: c.x1, y1: -4 * lam, x2: c.x2, y2: 0 };
    });
  const bb = grow(bboxOf([...shapes, ...refBoxes]), 2 * lam);
  const bbox = { x1: snap(bb.x1), y1: snap(bb.y1), x2: snap(bb.x2), y2: snap(bb.y2) };
  shapes.push({ id: newShapeId(), layer: "BOUNDARY", ...bbox, role: "cell" });
  for (const d of devices) if (withheld.has(d.id)) d.placeholder = true;
  const cell: LayoutCell = { name: opts.name ?? circuit.name, pdk: pdk.id, lambda: lam, shapes, labels, pins, devices, terminals, ports, bbox, rules, notes, ...(refs.length ? { refs, library } : {}) };
  // A supply that reaches no routed column (only taps and rails): its rail is the pin.
  return addSupplyPins(cell, supplies).layout;
}
