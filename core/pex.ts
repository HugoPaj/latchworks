// Post-layout parasitic extraction (PEX) and pre- vs post-layout comparison.
// Geometry-based wire resistance (sheet resistance, contact/via resistance), area + fringe
// capacitance to substrate, junction capacitance of drawn diffusion the device models do
// not already count, and coupling capacitance between neighbouring wires. The result is a
// runnable ngspice `.subckt` that uses the PDK's own device models.
// Pure: runs in the UI and in Node.

import { fmt } from "./expr.ts";
import { buildNetlist, type Circuit, type DeviceInstance, type PassiveInstance, type Subcircuit } from "./netlist.ts";
import { findDevice, type Pdk, type PinRole } from "./pdk.ts";
import { LAYER, extractLayout, flatDeviceInstances, flattenLayout, runLvs, type Box, type ExtractedDevice, type LayerName, type LayoutCell, type LayoutEnv } from "./layout.ts";

export interface ParasiticTech {
  /** Per layer: sheet resistance (ohm/sq), area cap (aF/µm²), fringe cap (aF/µm), coupling cap at min spacing (aF/µm). */
  layers?: Partial<Record<LayerName, { sheetRes?: number; areaCap?: number; fringeCap?: number; couplingCap?: number; cutRes?: number }>>;
  /** Junction capacitance of drawn diffusion (aF/µm²). */
  junctionCap?: number;
  /** Where the numbers come from; written into the netlist header. */
  source?: string;
}

export interface PexOptions {
  /** Subcircuit ports, in order; the layout's ports (minus ground) when left out. */
  ports?: string[];
  /** Subcircuit name; `<layout>_pex` when left out. */
  name?: string;
  /** Overrides the PDK package's `layout.parasitics`; generic estimates are used when neither exists. */
  tech?: ParasiticTech;
  /** Couple wires up to this many minimum spacings apart (default 3). */
  couplingRange?: number;
  /** Ignore capacitors smaller than this (F), default 1e-18. */
  minCap?: number;
}

export interface PexNetStats {
  net: string;
  /** Total wire + via resistance in ohm. */
  r: number;
  /** Total capacitance to ground in farad (wire + junction). */
  c: number;
  terminals: number;
}

export interface PexResult {
  name: string;
  ports: string[];
  subckt: Subcircuit;
  /** The `.subckt ... .ends` text (device lines use the PDK's models, which the parent netlist must load). */
  spice: string;
  nets: PexNetStats[];
  coupling: { a: string; b: string; c: number }[];
  stats: PexStats;
  /** The layout nets each parasitic R and C of `subckt` belongs to (a coupling capacitor: both). */
  owners: Record<string, string[]>;
}

const sanitize = (n: string) => (n === "0" ? "0" : n.replace(/[^A-Za-z0-9_]/g, "_"));

function layerTech(tech: ParasiticTech | undefined, layer: LayerName) {
  const d = LAYER[layer];
  const o = tech?.layers?.[layer] ?? {};
  return { sheetRes: o.sheetRes ?? d.sheetRes ?? 0, areaCap: o.areaCap ?? d.areaCap ?? 0, fringeCap: o.fringeCap ?? d.fringeCap ?? 0, couplingCap: o.couplingCap ?? d.couplingCap ?? 0, cutRes: o.cutRes ?? d.cutRes ?? 0 };
}

const WIRES: LayerName[] = ["POLY", "MET1", "MET2", "MET3"];
const ovl = (a: Box, b: Box) => Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)) * Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));

const ROLE_KEYS: PinRole[] = ["drain", "gate", "source", "bulk", "plus", "minus", "anode", "cathode", "collector", "base", "emitter", "substrate"];

/**
 * Extracts a post-layout netlist from the layout geometry: the devices (with their drawn
 * sizes, matched to the schematic's PDK device types), plus parasitic R and C on every net.
 */
export function extractParasiticSubckt(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: PexOptions = {}): PexResult {
  const pdk = env.pdk;
  // Through the hierarchy: placed sub-cells are copied in, and their devices are X1/M1.
  layout = flattenLayout(layout);
  const lvs = runLvs(circuit, layout, env);
  const ex = lvs.extraction;
  const ground = circuit.ground;
  const lam = layout.lambda;
  // The PDK package's own numbers (from its extraction deck) unless the caller overrides them.
  const tech: ParasiticTech | undefined = opts.tech ?? (pdk.layout?.parasitics as ParasiticTech | undefined);
  const name = opts.name ?? `${layout.name.replace(/[^A-Za-z0-9_]/g, "_")}_pex`;
  const minCap = opts.minCap ?? 1e-18;

  const pieces = ex.pieces;
  const netList = [...new Set(pieces.map((p) => p.net))];
  // Device terminals per net
  const termsOn = new Map<string, { dev: ExtractedDevice; role: PinRole }[]>();
  for (const d of ex.devices)
    for (const role of ROLE_KEYS) {
      const net = d.terms[role];
      if (!net || net === "?") continue;
      termsOn.set(net, [...(termsOn.get(net) ?? []), { dev: d, role }]);
    }

  // Resistance per net
  const rNet = new Map<string, number>();
  for (const p of pieces) {
    if (!WIRES.includes(p.layer)) continue;
    const t = layerTech(tech, p.layer);
    const w = p.box.x2 - p.box.x1, h = p.box.y2 - p.box.y1;
    const r = (t.sheetRes * Math.max(w, h)) / Math.max(1, Math.min(w, h));
    rNet.set(p.net, (rNet.get(p.net) ?? 0) + r);
  }
  // Cuts: clusters of nearby cuts are in parallel
  const cutsBy = new Map<string, Box[]>();
  for (const c of ex.cuts) {
    const k = `${c.net}|${c.layer}`;
    cutsBy.set(k, [...(cutsBy.get(k) ?? []), c.box]);
  }
  for (const [k, boxes] of cutsBy) {
    const [net, layer] = k.split("|") as [string, LayerName];
    const rc = layerTech(tech, layer).cutRes;
    const parent = boxes.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < boxes.length; i++)
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        const gap = Math.max(Math.max(a.x1, b.x1) - Math.min(a.x2, b.x2), Math.max(a.y1, b.y1) - Math.min(a.y2, b.y2));
        if (gap <= 3 * lam) parent[find(j)] = find(i);
      }
    const sizes = new Map<number, number>();
    for (let i = 0; i < boxes.length; i++) sizes.set(find(i), (sizes.get(find(i)) ?? 0) + 1);
    let r = 0;
    for (const n of sizes.values()) r += rc / n;
    rNet.set(net, (rNet.get(net) ?? 0) + r);
  }

  // Capacitance to ground per net (aF)
  const cNet = new Map<string, number>();
  const addC = (net: string, aF: number) => cNet.set(net, (cNet.get(net) ?? 0) + aF);
  const channels = pieces.filter((p) => p.layer === "DIFF" && p.channel);
  const active = layout.shapes.filter((s) => s.layer === "DIFF" && s.role !== "tap" && s.role !== "guard");
  for (const p of pieces) {
    if (!WIRES.includes(p.layer)) continue;
    const t = layerTech(tech, p.layer);
    const wUm = (p.box.x2 - p.box.x1) / 1000, hUm = (p.box.y2 - p.box.y1) / 1000;
    let area = wUm * hUm, edge = 2 * (wUm + hUm);
    // Poly over a channel is the gate: the MOS model already holds its area and edge
    // (overlap) capacitance, so only field poly counts here.
    if (p.layer === "POLY")
      for (const c of active) {
        const o = { x1: Math.max(p.box.x1, c.x1), y1: Math.max(p.box.y1, c.y1), x2: Math.min(p.box.x2, c.x2), y2: Math.min(p.box.y2, c.y2) };
        if (o.x2 <= o.x1 || o.y2 <= o.y1) continue;
        area -= ((o.x2 - o.x1) * (o.y2 - o.y1)) / 1e6;
        const onEdge = (o.x1 === p.box.x1 ? o.y2 - o.y1 : 0) + (o.x2 === p.box.x2 ? o.y2 - o.y1 : 0) + (o.y1 === p.box.y1 ? o.x2 - o.x1 : 0) + (o.y2 === p.box.y2 ? o.x2 - o.x1 : 0);
        edge -= onEdge / 1000;
      }
    addC(p.net, Math.max(0, area) * t.areaCap + Math.max(0, edge) * t.fringeCap);
  }
  // Junction capacitance of diffusion the device models do not count (dogbone pads)
  const cj = tech?.junctionCap ?? LAYER.DIFF.areaCap ?? 0;
  for (const p of pieces) {
    if (p.layer !== "DIFF" || p.channel) continue;
    const ch = channels.filter((c) => ovl(c.box, p.box) > 0);
    if (!ch.length) continue;
    const excess = ((p.box.x2 - p.box.x1) * (p.box.y2 - p.box.y1) - ch.reduce((a, c) => a + ovl(c.box, p.box), 0)) / 1e6;
    if (excess > 0) addC(p.net, excess * cj);
  }
  // Coupling between neighbouring wires of different nets (aF)
  const coup = new Map<string, number>();
  const range = opts.couplingRange ?? 3;
  for (const layer of WIRES) {
    const t = layerTech(tech, layer);
    const smin = layout.rules.minSpacing[layer] ?? 3 * lam;
    const list = pieces.filter((p) => p.layer === layer);
    const bin = Math.max(2000, smin * range * 2);
    const grid = new Map<string, number[]>();
    list.forEach((p, i) => {
      for (let gx = Math.floor((p.box.x1 - smin * range) / bin); gx <= Math.floor((p.box.x2 + smin * range) / bin); gx++)
        for (let gy = Math.floor((p.box.y1 - smin * range) / bin); gy <= Math.floor((p.box.y2 + smin * range) / bin); gy++) {
          const k = `${gx},${gy}`;
          const l = grid.get(k);
          if (l) l.push(i);
          else grid.set(k, [i]);
        }
    });
    const seen = new Set<string>();
    for (const cell of grid.values())
      for (let x = 0; x < cell.length; x++)
        for (let y = x + 1; y < cell.length; y++) {
          const i = Math.min(cell[x], cell[y]), j = Math.max(cell[x], cell[y]);
          const key = `${i},${j}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const a = list[i], b = list[j];
          if (a.net === b.net) continue;
          // parallel run: overlap in one axis, a gap in the other
          const ox = Math.min(a.box.x2, b.box.x2) - Math.max(a.box.x1, b.box.x1);
          const oy = Math.min(a.box.y2, b.box.y2) - Math.max(a.box.y1, b.box.y1);
          let gap: number, run: number;
          if (ox > 0 && oy <= 0) {
            gap = -oy;
            run = ox;
          } else if (oy > 0 && ox <= 0) {
            gap = -ox;
            run = oy;
          } else continue;
          if (gap <= 0 || gap > smin * range) continue;
          const c = t.couplingCap * (run / 1000) * (smin / gap);
          const nk = [a.net, b.net].sort().join("\u0000");
          coup.set(nk, (coup.get(nk) ?? 0) + c);
        }
  }

  // Build the subcircuit
  const ports = (opts.ports ?? layout.ports).filter((p) => p !== ground && netList.includes(p));
  const instances: Subcircuit["instances"] = [];
  const termNode = (net: string, dev: string, role: string) => (net === "?" ? `nc_${sanitize(dev)}_${role}` : `${sanitize(net)}_${sanitize(dev)}_${role}`);
  const centre = (net: string) => (net === ground ? "0" : sanitize(net));
  let ri = 0, cix = 0;
  const netStats: PexNetStats[] = [];
  const owners: Record<string, string[]> = {};
  for (const net of new Set([...netList, ...termsOn.keys()])) {
    const terms = termsOn.get(net) ?? [];
    const R = rNet.get(net) ?? 0;
    const C = (cNet.get(net) ?? 0) * 1e-18;
    netStats.push({ net, r: R, c: C, terminals: terms.length });
    const branch = Math.max(1e-3, R / Math.max(1, terms.length));
    for (const t of terms) {
      owners[`pex${++ri}`] = [net];
      instances.push({ id: `pex${ri}`, passive: "r", conn: { p: centre(net), n: termNode(net, t.dev.id, t.role) }, value: branch } as PassiveInstance);
    }
    if (net === ground || C < minCap) continue;
    // half on the centre node, the rest shared by the terminals
    const share = terms.length ? C / 2 / terms.length : 0;
    // Capacitors are pexg… so their ids (the keys of `owners`) never equal a resistor's.
    owners[`pexg${++cix}`] = [net];
    instances.push({ id: `pexg${cix}`, passive: "c", conn: { p: centre(net), n: ground }, value: terms.length ? C / 2 : C } as PassiveInstance);
    if (share >= minCap)
      for (const t of terms) {
        owners[`pexj${++cix}`] = [net];
        instances.push({ id: `pexj${cix}`, passive: "c", conn: { p: termNode(net, t.dev.id, t.role), n: ground }, value: share } as PassiveInstance);
      }
  }
  const coupling: PexResult["coupling"] = [];
  for (const [k, aF] of coup) {
    const [a, b] = k.split("\u0000");
    const c = aF * 1e-18;
    if (c < minCap) continue;
    coupling.push({ a, b, c });
    owners[`pexc${++cix}`] = [a, b];
    instances.push({ id: `pexc${cix}`, passive: "c", conn: { p: centre(a), n: centre(b) }, value: c } as PassiveInstance);
  }

  // Devices: geometry from the layout, device type from the matching schematic device.
  const byLayoutId = new Map(lvs.matchedDevices.map((m) => [m.layout, m.schematic]));
  const schInst = new Map(flatDeviceInstances(circuit).map((i) => [i.id, i]));
  let xi = 0;
  for (const d of ex.devices) {
    const schId = byLayoutId.get(d.id);
    const inst = schId ? schInst.get(schId) : undefined;
    const dev = inst ? findDevice(pdk, inst.device) : (pdk.devices.find((x) => x.id === pdk.defaultDevices[d.kind]) ?? pdk.devices.find((x) => x.kind === d.kind));
    if (!dev) continue;
    const params: Record<string, number> = { ...Object.fromEntries(Object.entries(dev.params).map(([k, p]) => [k, p.default])), ...(inst?.params ?? {}) };
    const fk = ["nf", "ng", "fingers", "nfing"].find((k) => k in dev.params);
    if (d.kind === "nmos" || d.kind === "pmos") {
      if ("w" in dev.params) params.w = round(d.w);
      if ("l" in dev.params) params.l = round(d.l);
      if (fk) params[fk] = d.fingers;
      if ("m" in dev.params) params.m = 1;
      // A device wider than the model allows in one instance (a 40-finger pass device): the
      // same fingers as `m` parallel copies, each within the limit.
      const wMax = dev.params.w?.max;
      if (wMax && "w" in dev.params && "m" in dev.params && d.w > wMax && d.fingers > 1) {
        let k = 1;
        for (let n = 2; n <= d.fingers; n++) if (d.fingers % n === 0 && d.w / n <= wMax) { k = n; break; }
        if (k === 1) k = d.fingers;
        params.w = round(d.w / k);
        if (fk) params[fk] = d.fingers / k;
        params.m = k;
      }
    } else if (d.kind === "resistor" || d.kind === "capacitor" || d.kind === "diode") {
      if ("w" in dev.params) params.w = round(d.w);
      if ("l" in dev.params) params.l = round(d.l);
      if ("m" in dev.params) params.m = d.m;
    } else if ("m" in dev.params) params.m = d.m;
    const conn: Record<string, string> = {};
    for (const pin of dev.pins) {
      const net = d.terms[pin.role] ?? ex.substrate;
      conn[pin.name] = termNode(net, d.id, pin.role);
    }
    instances.push({ id: sanitize(schId ?? `${d.id}_x${++xi}`), device: dev.id, conn, params } as DeviceInstance);
  }

  const subckt: Subcircuit = { name, ports: ports.map(sanitize), instances };
  const head = [
    `* Latchworks post-layout extraction of ${layout.name} (${pdk.id})`,
    `* ${lvs.summary}`,
    `* Wire parasitics: ${tech?.source ?? (tech ? "values given by the caller" : "generic estimates, because this PDK package has no layout.parasitics section")}`,
  ];
  const spice = subcktSpice(subckt, ground, pdk, head);
  return { name, ports: subckt.ports, subckt, spice, nets: netStats, coupling, stats: parsePexStats(spice), owners };
}

/** The `.subckt … .ends` text of an extracted subcircuit, with the header lines and the device list. */
function subcktSpice(subckt: Subcircuit, ground: string, pdk: Pdk, head: string[]): string {
  const { name, instances } = subckt;
  const wrap: Circuit = { format: "latchworks.circuit/0", name, ground, subcircuits: [subckt], instances: [], analyses: [] };
  const text = buildNetlist(wrap, pdk).split("\n");
  const from = text.findIndex((l) => l.startsWith(`.subckt ${name} `) || l === `.subckt ${name}`);
  const to = text.findIndex((l, i) => i > from && l.startsWith(`.ends ${name}`));
  const lines = [
    ...head,
    `* ${instances.filter((i) => "passive" in i && i.passive === "r").length} parasitic resistors, ${instances.filter((i) => "passive" in i && i.passive === "c").length} parasitic capacitors`,
    `${PEX_DEVICES_TAG} ${[...new Set(instances.filter((i): i is DeviceInstance => "device" in i).map((i) => i.device))].join(" ")}`,
  ];
  return [...lines, ...text.slice(from, to + 1)].join("\n") + "\n";
}

// ---------- back-annotation ----------

export interface NetParasitic {
  /** The net's name in the layout (the schematic's, when LVS is clean). */
  net: string;
  /** Wire and via resistance (Ω). */
  r: number;
  /** Capacitance to ground (F). */
  c: number;
  /** Coupling capacitance to other nets (F), largest first. */
  couplings: { net: string; c: number }[];
  /** Total coupling capacitance (F). */
  cc: number;
  terminals: number;
}

/** Per-net parasitics of an extraction, by lower-case net name, for annotating the schematic. */
export function netParasitics(pex: Pick<PexResult, "nets" | "coupling">): Map<string, NetParasitic> {
  const out = new Map<string, NetParasitic>();
  for (const n of pex.nets) out.set(n.net.toLowerCase(), { net: n.net, r: n.r, c: n.c, couplings: [], cc: 0, terminals: n.terminals });
  for (const k of pex.coupling)
    for (const [a, b] of [[k.a, k.b], [k.b, k.a]]) {
      const e = out.get(a.toLowerCase());
      if (!e) continue;
      e.couplings.push({ net: b, c: k.c });
      e.cc += k.c;
    }
  for (const e of out.values()) e.couplings.sort((x, y) => y.c - x.c);
  return out;
}

/**
 * The extraction with the parasitics of `nets` only: the other nets' resistors become 1 mΩ
 * (so the netlist keeps its nodes) and their capacitors are left out; a coupling capacitor
 * stays when either of its nets is kept. Used to find which nets move a spec most.
 */
export function pexOnlyNets(pex: PexResult, pdk: Pdk, nets: string[]): PexResult {
  const keep = new Set(nets.map((n) => n.toLowerCase()));
  const kept = (id: string) => (pex.owners[id] ?? []).some((n) => keep.has(n.toLowerCase()));
  const instances: Subcircuit["instances"] = [];
  for (const i of pex.subckt.instances) {
    if (!("passive" in i) || !pex.owners[i.id] || kept(i.id)) instances.push(i);
    else if (i.passive === "r") instances.push({ ...i, value: 1e-3 });
  }
  const subckt: Subcircuit = { ...pex.subckt, instances };
  const spice = subcktSpice(subckt, "0", pdk, [`* Parasitics of ${nets.join(", ")} only`]);
  return { ...pex, subckt, spice, stats: parsePexStats(spice) };
}

/**
 * The circuit simulated with its layout: the laid-out devices (and the blocks that the layout
 * places) are replaced by the extracted subcircuit on the same nets; sources, loads and other
 * test-bench parts stay. Throws when a port of the extraction has no net in the circuit.
 */
/**
 * The nets an extraction must bring out to be back-annotated into `circuit`: the cell's ports
 * and every net its laid-out devices share with the rest of the circuit (sources, loads), but
 * not ground or global nets, which reach inside by name.
 */
export function backAnnotatePorts(circuit: Circuit): string[] {
  const defined = new Set((circuit.subcircuits ?? []).map((s) => s.name));
  const laid = (i: Circuit["instances"][number]) => "device" in i || ("block" in i && defined.has(i.block));
  const netsOf = (i: Circuit["instances"][number]) => ("nets" in i && Array.isArray(i.nets) ? i.nets : "conn" in i && i.conn ? Object.values(i.conn as Record<string, string>) : []);
  const inner = new Set(circuit.instances.filter(laid).flatMap(netsOf));
  const outer = new Set(circuit.instances.filter((i) => !laid(i)).flatMap(netsOf));
  const skip = new Set([circuit.ground, "0", ...(circuit.globals ?? [])].map((n) => n.toLowerCase()));
  const out: string[] = [];
  for (const n of [...(circuit.ports ?? []), ...[...inner].filter((n) => outer.has(n))]) if (inner.has(n) && !skip.has(n.toLowerCase()) && !out.includes(n)) out.push(n);
  return out;
}

export function backAnnotate(circuit: Circuit, pex: Pick<PexResult, "name" | "ports" | "spice">): Circuit {
  const nets = new Set<string>([circuit.ground, ...(circuit.ports ?? []), ...(circuit.globals ?? [])]);
  for (const i of circuit.instances) {
    if ("conn" in i && i.conn) for (const n of Object.values(i.conn as Record<string, string>)) nets.add(n);
    if ("nets" in i && Array.isArray(i.nets)) for (const n of i.nets) nets.add(n);
  }
  const bySanitized = new Map([...nets].map((n) => [sanitize(n), n]));
  const portNets = pex.ports.map((p) => {
    const n = bySanitized.get(p) ?? [...nets].find((x) => sanitize(x).toLowerCase() === p.toLowerCase());
    if (!n) throw new Error(`The extracted cell has a port ${p} that the schematic does not have. Make the layout's pins match the schematic's ports (run LVS), then extract again.`);
    return n;
  });
  const missing = backAnnotatePorts(circuit).filter((n) => !pex.ports.some((p) => p.toLowerCase() === sanitize(n).toLowerCase()));
  if (missing.length) throw new Error(`The extraction does not bring out ${missing.join(", ")}, which the rest of the circuit drives or loads. Extract with those nets as ports (and pins on them in the layout), then run again.`);
  const defined = new Set((circuit.subcircuits ?? []).map((s) => s.name));
  const instances = circuit.instances.filter((i) => !("device" in i) && !("block" in i && defined.has(i.block)));
  return { ...circuit, rawSubckts: [...(circuit.rawSubckts ?? []), pex.spice], instances: [...instances, { id: "PEX", block: pex.name, nets: portNets }] };
}

export interface NetImpactRow extends NetParasitic {
  /** Each spec's value with only this net's parasitics, by measurement name. */
  values: Record<string, number>;
  /** Largest relative change of any spec from the schematic value (0.1 = 10 %), and which. */
  worstPct: number;
  worstSpec: string | null;
}

/**
 * Ranks the nets by how much their parasitics alone move the specs: the schematic is measured
 * once, then once per net (largest capacitance first, `limit` nets) with only that net's
 * parasitics back-annotated. `measure` simulates a circuit and returns the specs by name.
 */
export async function rankParasiticNets(opts: {
  circuit: Circuit;
  pex: PexResult;
  pdk: Pdk;
  measure: (circuit: Circuit) => Promise<Record<string, number | null>>;
  limit?: number;
  concurrency?: number;
  cancelled?: () => boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ pre: Record<string, number>; rows: NetImpactRow[] }> {
  const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => typeof v === "number" && Number.isFinite(v))) as Record<string, number>;
  const per = netParasitics(opts.pex);
  // Largest capacitance first; nets with only resistance (ground) after them.
  const candidates = [...per.values()].sort((a, b) => b.c + b.cc - (a.c + a.cc) || b.r - a.r).slice(0, opts.limit ?? 6);
  const total = candidates.length + 1;
  const pre = clean(await opts.measure(opts.circuit));
  opts.onProgress?.(1, total);
  const results: (NetImpactRow | undefined)[] = new Array(candidates.length);
  const workers = Math.max(1, Math.min(candidates.length || 1, Math.floor(opts.concurrency ?? 4)));
  let nextIdx = 0;
  let done = 1;
  const worker = async () => {
    while (true) {
      if (opts.cancelled?.()) break;
      const idx = nextIdx++;
      if (idx >= candidates.length) break;
      const n = candidates[idx];
      const values = clean(await opts.measure(backAnnotate(opts.circuit, pexOnlyNets(opts.pex, opts.pdk, [n.net]))));
      let worstPct = 0, worstSpec: string | null = null;
      for (const [name, v] of Object.entries(values)) {
        const p = pre[name];
        if (p === undefined) continue;
        const d = Math.abs(v - p) / Math.max(Math.abs(p), 1e-30);
        if (d > worstPct) {
          worstPct = d;
          worstSpec = name;
        }
      }
      results[idx] = { ...n, values, worstPct, worstSpec };
      opts.onProgress?.(++done, total);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const rows = results.filter((r): r is NetImpactRow => r !== undefined);
  rows.sort((a, b) => b.worstPct - a.worstPct);
  return { pre, rows };
}

const round = (v: number) => Math.round(v * 1e4) / 1e4;

/** Header comment listing the PDK device ids an extracted netlist uses (so their model sets can be loaded). */
export const PEX_DEVICES_TAG = "* latchworks-devices:";

/** PDK device ids named by a Latchworks PEX netlist's `* latchworks-devices:` header. */
export function pexDevices(spiceText: string): string[] {
  const line = spiceText.split(/\r?\n/).find((l) => l.startsWith(PEX_DEVICES_TAG));
  return line ? line.slice(PEX_DEVICES_TAG.length).trim().split(/\s+/).filter(Boolean) : [];
}

// ---------- reading any PEX netlist ----------

export interface PexStats {
  resistors: number;
  totalR: number;
  capacitors: number;
  totalC: number;
  groundCaps: number;
  couplingCaps: number;
  totalCouplingC: number;
  /** Pairs of nets joined by coupling capacitors. */
  coupledNets: [string, string][];
  devices: number;
  subckts: string[];
}

const SUFFIX: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, mil: 25.4e-6, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };

/** A SPICE number with an optional scale suffix (10k, 1.5meg, 3.2f, 4e-15, 2.0fF). */
export function parseSpiceNumber(tok: string): number | null {
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|mil|[tgkmunpfa])?/i.exec(tok.trim());
  if (!m) return null;
  const v = Number(m[1]);
  const s = m[2]?.toLowerCase();
  return s ? v * SUFFIX[s] : v;
}

const GROUNDS = new Set(["0", "gnd", "gnd!", "vss", "vgnd", "vssa", "vssd", "sub", "substrate", "vsub"]);

/** Statistics of an imported PEX netlist (Magic, KLayout, Calibre-style or Latchworks). */
export function parsePexStats(spiceText: string): PexStats {
  const lines: string[] = [];
  for (const raw of spiceText.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith("*") || t.startsWith("$")) continue;
    if (t.startsWith("+") && lines.length) lines[lines.length - 1] += " " + t.slice(1);
    else lines.push(t.replace(/\s*;.*$/, "").replace(/\s\$.*$/, ""));
  }
  const s: PexStats = { resistors: 0, totalR: 0, capacitors: 0, totalC: 0, groundCaps: 0, couplingCaps: 0, totalCouplingC: 0, coupledNets: [], devices: 0, subckts: [] };
  const pairs = new Set<string>();
  const value = (toks: string[]) => {
    for (const t of toks.slice(3)) {
      const kv = /^(?:r|c|value)=(.+)$/i.exec(t);
      const v = parseSpiceNumber(kv ? kv[1] : t);
      if (v !== null) return v;
    }
    return 0;
  };
  for (const l of lines) {
    const toks = l.split(/\s+/);
    const head = toks[0].toLowerCase();
    if (head === ".subckt") {
      s.subckts.push(toks[1]);
      continue;
    }
    if (head.startsWith(".")) continue;
    const c = head[0];
    if (c === "r") {
      s.resistors++;
      s.totalR += value(toks);
    } else if (c === "c") {
      const v = value(toks);
      s.capacitors++;
      s.totalC += v;
      const a = toks[1], b = toks[2];
      const ga = GROUNDS.has(a.toLowerCase()), gb = GROUNDS.has(b.toLowerCase());
      if (ga || gb) s.groundCaps++;
      else {
        s.couplingCaps++;
        s.totalCouplingC += v;
        const base = (n: string) => n.replace(/_(?:[A-Za-z]\w*?)_(?:drain|gate|source|bulk|plus|minus|anode|cathode|collector|base|emitter|substrate)$/, "").replace(/[.:#][^.:#]*$/, (m) => (/^[.:#]n?\d+$/.test(m) ? "" : m));
        const k = [base(a), base(b)].sort();
        const key = k.join("\u0000");
        if (!pairs.has(key)) {
          pairs.add(key);
          s.coupledNets.push([k[0], k[1]]);
        }
      }
    } else if (c === "x" || c === "m" || c === "q" || c === "d") s.devices++;
  }
  return s;
}

// ---------- pre vs post ----------

export interface PrePostRow {
  name: string;
  pre: number;
  post: number;
  delta: number;
  /** (post - pre) / |pre| * 100 */
  pct: number;
  /** True when the change makes the circuit worse. */
  worse: boolean;
  unit?: string;
}

export interface PrePostComparison {
  rows: PrePostRow[];
  /** Largest degradation in percent (0 when nothing got worse). */
  worstPct: number;
  worst: string | null;
  summary: string;
}

/** Measurements that are better when larger. */
const HIGHER_BETTER = /gain|bandwidth|\bbw\b|gbw|ugf|unity|phase.?margin|\bpm\b|swing|fmax|freq|slew|psrr|cmrr|snr|enob|margin/i;

type Metrics = Record<string, number | { value: number; unit?: string; higherIsBetter?: boolean }>;

/** Exact deltas and % degradation between pre-layout and post-layout measurements. */
export function comparePrePost(pre: Metrics, post: Metrics, opts: { higherIsBetter?: Record<string, boolean> } = {}): PrePostComparison {
  const rows: PrePostRow[] = [];
  const val = (m: Metrics[string]) => (typeof m === "number" ? m : m.value);
  for (const name of Object.keys(pre)) {
    if (!(name in post)) continue;
    const a = val(pre[name]), b = val(post[name]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const meta = typeof pre[name] === "object" ? (pre[name] as { unit?: string; higherIsBetter?: boolean }) : {};
    const delta = b - a;
    const pct = a === 0 ? (b === 0 ? 0 : Infinity) : (delta / Math.abs(a)) * 100;
    const higher = opts.higherIsBetter?.[name] ?? meta.higherIsBetter ?? HIGHER_BETTER.test(name);
    rows.push({ name, pre: a, post: b, delta, pct, worse: higher ? delta < 0 : delta > 0, ...(meta.unit ? { unit: meta.unit } : {}) });
  }
  let worstPct = 0, worst: string | null = null;
  for (const r of rows)
    if (r.worse && Math.abs(r.pct) > worstPct) {
      worstPct = Math.abs(r.pct);
      worst = r.name;
    }
  const summary = rows.length ? (worst ? `${rows.filter((r) => r.worse).length} of ${rows.length} measurements degrade after layout; worst is ${worst} (${worstPct.toFixed(1)} %).` : `No measurement degrades after layout (${rows.length} compared).`) : "Nothing to compare.";
  return { rows, worstPct, worst, summary };
}

/** "12.3 fF" style text for a capacitance or resistance in the UI. */
export function formatParasitic(v: number, unit: "F" | "Ω"): string {
  const scales: [number, string][] = unit === "F" ? [[1e-12, "p"], [1e-15, "f"], [1e-18, "a"]] : [[1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"]];
  for (const [s, p] of scales) if (Math.abs(v) >= s) return `${fmt(Math.round((v / s) * 100) / 100)} ${p}${unit}`;
  return `${fmt(v)} ${unit}`;
}
