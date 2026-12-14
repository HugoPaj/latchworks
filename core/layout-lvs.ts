// Built-in Layout-vs-Schematic (LVS) comparison: block flattening, schematic device extraction,
// iterative graph-signature unlabeled-net resolution, flavor/model matching, and mismatch diagnostics.
// Pure: PDK-agnostic.

import type { Circuit, DeviceInstance } from "./netlist.ts";
import { findDevice, type DeviceKind, type Pdk } from "./pdk.ts";
import { chipScope, joinProbeNets, listIds, type ChipScope, type ChipScopeOptions, type UnlaidPart } from "./chip-parts.ts";
import { fingerKey, paramsOf, type LayoutCell, type LayoutEnv } from "./layout-types.ts";
import { extractLayout, type ExtractedDevice, type Extraction, type TermRole } from "./layout-extract.ts";
import { checkChipRing, checkHarnessWiring } from "./chip-ring.ts";
import { flattenLayout } from "./layout-spatial.ts";
import { macroPortName, placedMacros, rawSubcktPorts } from "./layout-macro.ts";
import { parseSpiceSubckts } from "./subckt.ts";

export interface LvsDevice {
  id: string;
  kind: DeviceKind;
  w: number;
  l: number;
  fingers: number;
  m: number;
  terms: Partial<Record<TermRole, string>>;
  /** PDK device id (schematic or layout instance side). */
  device?: string;
  /** Expected or extracted device-flavor marker layer names. */
  flavors?: string[];
  /** Schematic side: the package lays this device out as a fixed foundry cell (its size is the cell's). */
  fixed?: boolean;
  /** Sizes a kind has beyond w and l (an inductor's w, s, d in µm and nr turns). */
  params?: Record<string, number>;
}

export interface LvsReport {
  clean: boolean;
  matchedDevices: { schematic: string; layout: string; kind: DeviceKind }[];
  missingInLayout: LvsDevice[];
  extraInLayout: LvsDevice[];
  paramMismatches: { schematic: string; layout: string; param: string; schematicValue: number; layoutValue: number }[];
  netMismatches: { kind: "short" | "open" | "soft" | "terminal" | "missing"; nets: string[]; device?: string; message: string }[];
  summary: string;
  counts: { schematicDevices: number; layoutDevices: number; schematicNets: number; layoutNets: number };
  extraction: Extraction;
  /**
   * "clean": the layout is the whole chip schematic. "incomplete": every laid-out device
   * matches, but parts inside the cell (ideal R, C, L, op-amps...) have no layout, so the chip
   * would lack them. "mismatch": the devices or nets differ. `clean` is true only for "clean".
   */
  verdict: "clean" | "incomplete" | "mismatch";
  /** The devices that were laid out match (the comparison without the parts that have no layout). */
  devicesMatch: boolean;
  /** Schematic parts with no layout: those the chip needs, and the testbench around it. */
  unlaid: ChipScope;
  /**
   * Dummy transistors left out of the comparison (gate, source, drain and bulk on one net: no
   * current, no effect), counted in fingers per side. A dummy whose terminals are not all on one net is not
   * one: it is compared, and shows as an extra device.
   */
  dummies: { layout: number; schematic: number };
}

/** How a verdict is shown: badge text, a short status, and its tone. */
export function lvsVerdictText(r: Pick<LvsReport, "verdict" | "unlaid">): { badge: string; status: string; tone: "good" | "warn" | "bad" } {
  if (r.verdict === "clean") return { badge: "LVS clean", status: "LVS match", tone: "good" };
  if (r.verdict === "mismatch") return { badge: "LVS mismatch", status: "LVS mismatch", tone: "bad" };
  const n = r.unlaid.chip.length;
  return { badge: "LVS incomplete", status: `LVS: ${n} part${n > 1 ? "s" : ""} without layout`, tone: "warn" };
}

/** Ideal parts the PDK has devices for, to name in the fix. */
export function replacementDevices(pdk: Pdk): NonNullable<ChipScopeOptions["replacements"]> {
  const of = (kind: string) => pdk.devices.filter((d) => d.kind === kind).map((d) => d.id);
  return { resistor: of("resistor"), capacitor: of("capacitor"), inductor: of("inductor") };
}

/**
 * The circuit with its blocks (subcircuits it defines) opened up: a part inside block X1 is
 * `X1/M1`, a private net of the block `X1/n1` (`sep` instead of "/" when given); ports take
 * the caller's nets, and the ground and global nets keep their names. Blocks of raw (external)
 * subcircuits stay as they are. Named as `flattenLayout` names the layout.
 */
export function flattenBlocks(circuit: Circuit, sep = "/"): Circuit {
  const subs = new Map((circuit.subcircuits ?? []).map((s) => [s.name, s]));
  const globals = new Set(circuit.globals ?? []);
  const out: Circuit["instances"] = [];
  const walk = (instances: Circuit["instances"], prefix: string, node: (n: string) => string, depth: number) => {
    if (depth > 32) throw new Error("The blocks nest more than 32 deep, or a block contains itself. Check the hierarchy.");
    for (const inst of instances) {
      const sub = "block" in inst ? subs.get(inst.block) : undefined;
      if ("block" in inst && sub) {
        const outer = inst.nets.map(node);
        const scope = `${prefix}${inst.id}${sep}`;
        walk(
          sub.instances,
          scope,
          (n) => {
            if (n === "0" || n === circuit.ground) return circuit.ground;
            const k = sub.ports.indexOf(n);
            if (k >= 0) return outer[k] ?? circuit.ground;
            return globals.has(n) ? n : scope + n;
          },
          depth + 1,
        );
      } else if ("block" in inst) out.push({ ...inst, id: prefix + inst.id, nets: inst.nets.map(node) });
      else {
        const conn = (inst as { conn?: Record<string, string> }).conn;
        out.push({ ...inst, id: prefix + inst.id, ...(conn ? { conn: Object.fromEntries(Object.entries(conn).map(([k, v]) => [k, node(v)])) } : {}) } as Circuit["instances"][number]);
      }
    }
  };
  walk(circuit.instances, "", (n) => n, 0);
  const used = new Set(out.flatMap((i) => ("block" in i ? [i.block] : [])));
  return { ...circuit, instances: out, subcircuits: (circuit.subcircuits ?? []).filter((s) => used.has(s.name)) };
}

/**
 * Blocks netlisted from a raw `.subckt` (a cell's SPICE or extracted view, a hardened macro's
 * model) that nothing in the layout places. The built-in LVS compares PDK devices only, so such a
 * block is invisible to it: without this the layout of a cell that leaves it out would pass.
 */
export function unplacedRawBlocks(circuit: Circuit, layout: LayoutCell, pdk?: Pdk): UnlaidPart[] {
  // With the package, a subcircuit made of its devices only (a standard cell's SPICE) is compared
  // device by device (`rawDeviceSubckts`), so it is not invisible, wherever it is placed.
  const read = pdk ? rawDeviceSubckts(circuit, pdk) : new Map();
  const raw = new Set((circuit.rawSubckts ?? []).flatMap((t) => [...t.matchAll(/^\s*\.subckt\s+(\S+)/gim)].map((m) => m[1].toLowerCase())).filter((n) => !read.has(n)));
  if (!raw.size) return [];
  const offChip = new Set(circuit.offChip ?? []);
  const placed = new Set<string>();
  const walk = (cell: LayoutCell, depth: number) => {
    for (const r of cell.refs ?? []) {
      const child = cell.library?.[r.cell] ?? layout.library?.[r.cell];
      placed.add(r.cell.toLowerCase());
      if (child) {
        placed.add(child.name.toLowerCase());
        if (depth < 32) walk(child, depth + 1);
      }
    }
  };
  walk(layout, 0);
  // A flattened layout keeps its placed macros as opaque instances.
  for (const op of layout.opaque ?? []) if (op.foundry.macro) placed.add(op.foundry.cell.toLowerCase());
  return flattenBlocks(circuit).instances
    // A cell's view is named after it ("<cell>_<view>" for a behavioural one): placing the cell places the block.
    .filter((i): i is Extract<Circuit["instances"][number], { block: string }> => "block" in i && i.touchstone === undefined && raw.has(i.block.toLowerCase()) && !offChip.has(i.id.split("/")[0]))
    .filter((i) => ![...placed].some((p) => i.block.toLowerCase() === p || i.block.toLowerCase().startsWith(`${p}_`)))
    .map((i) => ({
      id: i.id,
      what: `${i.block} block (netlisted from a SPICE view)`,
      nets: [...new Set(i.nets)],
      role: "chip" as const,
      why: `its netlist is a .subckt written as text, so the built-in LVS cannot compare it, and nothing in the layout places ${i.block}`,
      fix: `Place ${i.block}'s layout (its cell's saved layout, or a hardened macro's GDS) in this cell and check the chip with the foundry LVS deck, or mark ${i.id} off-chip if it stands outside the chip.`,
    }));
}

/** The PDK devices of a circuit through its blocks (`X1/M1`), as `flattenBlocks` names them. */
export function flatDeviceInstances(circuit: Circuit): DeviceInstance[] {
  return flattenBlocks(circuit).instances.filter((i): i is DeviceInstance => "device" in i);
}

const SPICE_SCALE: Record<string, number> = { t: 1e12, g: 1e9, meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15, a: 1e-18 };
const spiceValue = (tok: string): number | null => {
  const m = /^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)(meg|[tgkmunpfa])?$/i.exec(tok.trim());
  return m ? Number(m[1]) * (m[2] ? SPICE_SCALE[m[2].toLowerCase()] : 1) : null;
};

/**
 * The package devices inside each raw `.subckt` made of nothing else (a standard cell's SPICE,
 * imported with a schematic), by subcircuit name in lower case. Each line is read through its
 * device's own SPICE template: the pins before the model in the template's order, and each
 * `w={w}u`-style size in the template's unit (`w=1e+06u` against SKY130's `W={w}` is 1, as the
 * simulator reads it under the package's scale). A subcircuit with any other line (a macro's
 * model, a behavioural block, a device whose template this cannot read) is left out: the
 * built-in LVS cannot see into it.
 */
export function rawDeviceSubckts(circuit: Circuit, pdk: Pdk): Map<string, { ports: string[]; devices: DeviceInstance[] }> {
  const out = new Map<string, { ports: string[]; devices: DeviceInstance[] }>();
  if (!circuit.rawSubckts?.length) return out;
  const models = new Map<string, { id: string; pins: string[]; sizes: Map<string, { param: string; unit: number }> }>();
  for (const d of pdk.devices) {
    const tokens = (d.lvs ?? d.spice ?? "").trim().split(/\s+/);
    if (!/^[Xx]\{name\}$/.test(tokens[0] ?? "")) continue;
    const pins: string[] = [];
    let k = 1;
    for (; k < tokens.length && /^\{pin\.\w+\}$/.test(tokens[k]); k++) pins.push(tokens[k].slice(5, -1));
    const model = tokens[k];
    if (!model || model.includes("{") || models.has(model.toLowerCase())) continue;
    const sizes = new Map<string, { param: string; unit: number }>();
    for (const t of tokens.slice(k + 1)) {
      const m = /^(\w+)=\{(\w+)\}([a-z]*)$/i.exec(t);
      if (m && m[2] in d.params) sizes.set(m[1].toLowerCase(), { param: m[2], unit: m[3] ? (SPICE_SCALE[m[3].toLowerCase()] ?? 1) : 1 });
    }
    models.set(model.toLowerCase(), { id: d.id, pins, sizes });
  }
  for (const raw of circuit.rawSubckts) {
    for (const sub of parseSpiceSubckts(raw)) {
      const devices: DeviceInstance[] = [];
      let ok = true;
      for (const line of sub.raw.split("\n").slice(1)) {
        const t = line.trim();
        if (!t || t.startsWith("*") || /^\.ends\b/i.test(t)) continue;
        const tokens = t.split(/\s+/);
        const at = tokens.findIndex((x, i) => i > 0 && models.has(x.toLowerCase()));
        const dev = at > 0 ? models.get(tokens[at].toLowerCase())! : undefined;
        if (!/^x/i.test(tokens[0]) || !dev || at - 1 !== dev.pins.length) {
          ok = false;
          break;
        }
        const params: Record<string, number> = {};
        for (const kv of tokens.slice(at + 1)) {
          const [key, value] = kv.split("=");
          const size = value !== undefined ? dev.sizes.get(key.toLowerCase()) : undefined;
          const v = size ? spiceValue(value) : null;
          if (size && v !== null) params[size.param] = v / size.unit;
        }
        devices.push({ id: tokens[0], device: dev.id, conn: Object.fromEntries(dev.pins.map((p, i) => [p, tokens[1 + i]])), params });
      }
      if (ok && devices.length) out.set(sub.name.toLowerCase(), { ports: sub.ports, devices });
    }
  }
  return out;
}

/** The devices `rawDeviceSubckts` finds, through every block on one of those subcircuits (`x1/X0`). */
export function rawBlockDevices(circuit: Circuit, pdk: Pdk): DeviceInstance[] {
  const subs = rawDeviceSubckts(circuit, pdk);
  if (!subs.size) return [];
  const out: DeviceInstance[] = [];
  for (const inst of flattenBlocks(circuit).instances) {
    const sub = "block" in inst ? subs.get(inst.block.toLowerCase()) : undefined;
    if (!sub || !("block" in inst)) continue;
    // SPICE names are case-blind: `.subckt inv A Y` may wire `X0 y a ...`.
    const ports = sub.ports.map((p) => p.toLowerCase());
    const node = (n: string) => {
      const k = ports.indexOf(n.toLowerCase());
      return k >= 0 ? (inst.nets[k] ?? circuit.ground) : n === "0" ? circuit.ground : `${inst.id}/${n}`;
    };
    for (const d of sub.devices) out.push({ ...d, id: `${inst.id}/${d.id}`, conn: Object.fromEntries(Object.entries(d.conn).map(([k, v]) => [k, node(v)])) });
  }
  return out;
}

function deviceFlavors(pdk: Pdk, deviceId: string, kind: DeviceKind): string[] | undefined {
  if (kind !== "nmos" && kind !== "pmos") return undefined;
  const layers = pdk.layout?.devices?.[deviceId]?.layers;
  if (!layers?.length) return undefined;
  const names = [...new Set(layers.map((l) => l.name))].sort();
  return names.length ? names : undefined;
}

/** The PDK devices of a circuit as LVS sees them (parallel devices combined), through its blocks. */
export function schematicDevices(circuit: Circuit, pdk: Pdk): LvsDevice[] {
  const out: LvsDevice[] = [];
  for (const inst of [...flatDeviceInstances(circuit), ...rawBlockDevices(circuit, pdk)]) {
    const dev = findDevice(pdk, inst.device);
    const p = paramsOf(dev, inst);
    // A device without a multiplier (a package inductor) is one device whatever m an instance carries, as it simulates.
    const m = dev.params.m ? Math.max(1, Math.round(p.m ?? 1)) : 1;
    const terms: Partial<Record<TermRole, string>> = {};
    for (const pin of dev.pins) terms[pin.role] = inst.conn[pin.name] ?? (pin.role === "bulk" || pin.role === "substrate" ? circuit.ground : "");
    const flavors = deviceFlavors(pdk, dev.id, dev.kind);
    if (dev.kind === "nmos" || dev.kind === "pmos") {
      const fk = fingerKey(dev);
      out.push({ id: inst.id, kind: dev.kind, device: dev.id, ...(flavors ? { flavors } : {}), w: (p.w ?? 1) * m, l: p.l ?? 0, fingers: Math.max(1, Math.round(fk ? p[fk] : 1)) * m, m: 1, terms });
    } else if (dev.kind === "inductor") {
      const params = { w: p.w ?? 0, s: p.s ?? 0, d: p.d ?? 0, nr: Math.round(p.nr ?? 0) };
      out.push({ id: inst.id, kind: dev.kind, device: dev.id, w: params.w, l: params.d, fingers: 1, m, terms, params });
    } else if (pdk.layout?.devices?.[dev.id]?.cell) out.push({ id: inst.id, kind: dev.kind, device: dev.id, ...(flavors ? { flavors } : {}), w: 0, l: 0, fingers: 1, m, terms, fixed: true });
    // A capacitor of finger pairs (a differential varactor's `nx`) compares them as fingers.
    else out.push({ id: inst.id, kind: dev.kind, device: dev.id, ...(flavors ? { flavors } : {}), w: p.w ?? (dev.kind === "diode" ? 1 : 0), l: p.l ?? (dev.kind === "diode" ? 1 : 0), fingers: dev.kind === "capacitor" && "nx" in dev.params ? Math.max(1, Math.round(p.nx ?? 1)) : 1, m, terms });
  }
  return out;
}

const SD_KINDS = new Set<DeviceKind>(["nmos", "pmos"]);

/** A transistor with gate, source, drain and bulk all on one net (a dummy). */
export function isShortedMos(d: Pick<LvsDevice, "kind" | "terms">): boolean {
  if (!SD_KINDS.has(d.kind)) return false;
  const t = d.terms;
  return !!t.gate && t.gate === t.source && t.source === t.drain && t.drain === t.bulk;
}

function flavorsMatch(s: Pick<LvsDevice, "kind" | "device" | "flavors" | "fixed">, l: Pick<LvsDevice, "kind" | "device" | "flavors">): boolean {
  const sf = (s.flavors ?? []).join(",");
  const lf = (l.flavors ?? []).join(",");
  if (sf !== lf) return false;
  if (SD_KINDS.has(s.kind) && s.device && l.device && s.device !== l.device) return false;
  // A bipolar's model is its size (the foundry draws one cell per emitter): another one is another device.
  if ((s.kind === "npn" || s.kind === "pnp") && s.device && l.device && s.device !== l.device) return false;
  // So is an inductor's (a centre-tapped coil is not a two-port one).
  if (s.kind === "inductor" && s.device && l.device && s.device !== l.device) return false;
  // So is a fixed foundry cell's (an ESD diode of 2 kV is not one of 4 kV).
  if (s.fixed && s.device && l.device && s.device !== l.device) return false;
  return true;
}

function termsMatch(s: LvsDevice, l: LvsDevice | ExtractedDevice): { equal: number; total: number } {
  let equal = 0, total = 0;
  const roles = Object.keys(s.terms) as TermRole[];
  const pairUnordered = (a: TermRole, b: TermRole) => {
    total += 2;
    const sa = [s.terms[a], s.terms[b]].sort(), la = [l.terms[a], l.terms[b]].sort();
    if (sa[0] === la[0] && sa[1] === la[1]) equal += 2;
    else if (s.terms[a] === l.terms[a] || s.terms[a] === l.terms[b] || s.terms[b] === l.terms[a] || s.terms[b] === l.terms[b]) equal += 1;
  };
  const done = new Set<TermRole>();
  if (SD_KINDS.has(s.kind)) {
    pairUnordered("source", "drain");
    done.add("source");
    done.add("drain");
  } else if (s.kind === "resistor" || s.kind === "inductor") {
    pairUnordered("plus", "minus");
    done.add("plus");
    done.add("minus");
  }
  for (const r of roles) {
    if (done.has(r)) continue;
    total++;
    if (s.terms[r] === l.terms[r]) equal++;
  }
  return { equal, total };
}

function closeEnough(a: number, b: number) {
  return Math.abs(a - b) <= Math.max(0.006, 0.02 * Math.max(Math.abs(a), Math.abs(b)));
}

const isUnknownNet = (n?: string) => !!n && /^net\d+$/.test(n);

/** Candidate unknown-net substitutions implied if device `l` realizes schematic device `s`. */
function impliedUnknownBindings(s: LvsDevice, l: LvsDevice): Map<string, string> | null {
  if (l.kind !== s.kind || !flavorsMatch(s, l)) return null;
  const map = new Map<string, string>();
  const bind = (u: string, target: string) => {
    const prev = map.get(u);
    if (prev !== undefined && prev !== target) return false;
    map.set(u, target);
    return true;
  };
  const roles = Object.keys(s.terms) as TermRole[];
  const done = new Set<TermRole>();
  const checkUnordered = (a: TermRole, b: TermRole) => {
    done.add(a);
    done.add(b);
    const sa = s.terms[a], sb = s.terms[b], la = l.terms[a], lb = l.terms[b];
    if (!sa || !sb || !la || !lb) return false;
    const ua = isUnknownNet(la), ub = isUnknownNet(lb);
    if (!ua && !ub) return [la, lb].sort().join(",") === [sa, sb].sort().join(",");
    if (ua && !ub) {
      if (lb === sa) return bind(la, sb);
      if (lb === sb) return bind(la, sa);
      return false;
    }
    if (!ua && ub) {
      if (la === sa) return bind(lb, sb);
      if (la === sb) return bind(lb, sa);
      return false;
    }
    if (la === lb && sa === sb) return bind(la, sa);
    return false;
  };
  if (SD_KINDS.has(s.kind)) {
    if (!checkUnordered("source", "drain")) return null;
  } else if (s.kind === "resistor" || s.kind === "inductor") {
    if (!checkUnordered("plus", "minus")) return null;
  }
  for (const r of roles) {
    if (done.has(r)) continue;
    const sv = s.terms[r], lv = l.terms[r];
    if (!sv || !lv) return null;
    if (isUnknownNet(lv)) {
      if (!bind(lv, sv)) return null;
    } else if (lv !== sv) return null;
  }
  return map.size ? map : null;
}

/** Structural neighborhood signature of a net for resolving unlabeled internal nodes across symmetric stages. */
function netSignature(net: string, devices: LvsDevice[], maskUnknown: boolean): string {
  const inc: string[] = [];
  for (const d of devices) {
    const flavor = `${d.kind}:${(d.flavors ?? []).join("+")}:${d.w.toFixed(3)}:${d.l.toFixed(3)}`;
    const roleTerms = Object.entries(d.terms) as [TermRole, string | undefined][];
    for (const [role, val] of roleTerms) {
      if (val !== net) continue;
      const group = SD_KINDS.has(d.kind) && (role === "source" || role === "drain")
        ? "sd"
        : (d.kind === "resistor" || d.kind === "inductor") && (role === "plus" || role === "minus")
          ? "pm"
          : role;
      const others = roleTerms
        .filter(([r]) => r !== role)
        .map(([r, v]) => `${r}=${maskUnknown && isUnknownNet(v) ? "?" : v ?? ""}`)
        .sort()
        .join(",");
      inc.push(`${flavor}|${group}|${others}`);
    }
  }
  return inc.sort().join(";");
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * A placed hardened macro is a closed box to the built-in LVS (the foundry decks compare its
 * inside): each of its pins must sit on the net the schematic gives the block's port of that name.
 * The layout's net at a pin is its label, or the schematic net the device matching bound it to; an
 * unlabeled net nothing bound (only macro pins on it) may stand for a schematic net no labelled
 * layout net has, the same one wherever it appears.
 */
function macroPinMismatches(circuit: Circuit, layout: LayoutCell, ex: Extraction, bound: Map<string, string>, used: Set<string>): LvsReport["netMismatches"] {
  if (!placedMacros(layout).length) return [];
  const flat = flattenLayout(layout);
  const sch = new Map(flattenBlocks(joinProbeNets(circuit)).instances.filter((i): i is Extract<Circuit["instances"][number], { block: string }> => "block" in i).map((i) => [i.id.toLowerCase(), i]));
  const free = new Map<string, string>();
  const out: LvsReport["netMismatches"] = [];
  for (const op of flat.opaque ?? []) {
    if (!op.foundry.macro) continue;
    const inst = sch.get(op.id.toLowerCase());
    if (!inst) {
      out.push({ kind: "missing", nets: [], device: op.id, message: `The layout places the macro ${op.foundry.cell} as ${op.id}, which the schematic has no block of. Rename the placement after its block, or delete it.` });
      continue;
    }
    const ports = rawSubcktPorts(circuit.rawSubckts ?? [], inst.block) ?? [];
    const want = new Map(ports.map((p, k) => [macroPortName(p).toLowerCase(), inst.nets[k]]));
    const seen = new Set<string>();
    for (const p of op.pins) {
      const key = macroPortName(p.name).toLowerCase();
      if (seen.has(key)) continue;
      const w = want.get(key);
      if (w === undefined) continue;
      const cxp = (p.box.x1 + p.box.x2) / 2, cyp = (p.box.y1 + p.box.y2) / 2;
      const piece = ex.pieces.find((q) => q.layer === p.layer && q.box.x1 <= cxp && cxp <= q.box.x2 && q.box.y1 <= cyp && cyp <= q.box.y2);
      if (!piece) continue;
      seen.add(key);
      let got = bound.get(piece.net) ?? piece.net;
      if (isUnknownNet(got)) {
        const prev = free.get(got);
        if (prev === undefined && !used.has(w)) {
          free.set(got, w);
          continue;
        }
        if (prev === w) continue;
        got = prev ?? `an unconnected net`;
      }
      if (got !== w) out.push({ kind: "terminal", nets: [w, got], device: op.id, message: `${op.id}.${p.name} (the macro ${op.foundry.cell}) is on ${w} in the schematic but on ${got} in the layout.` });
    }
  }
  return out;
}

/**
 * Layout versus schematic: extracts devices and nets from the layout geometry and compares
 * them with the circuit's PDK devices (device type/flavor, W, L, fingers, multiplier, and
 * the net on every terminal).
 */
export function runLvs(circuit: Circuit, layout: LayoutCell, env: LayoutEnv): LvsReport {
  // A chip with a pad ring: the core is compared with the schematic, and the ring's wiring is
  // checked pad pin to core pin (the pads are the foundry's black boxes; its LVS deck compares them).
  if (layout.chip) {
    const ref = layout.refs?.find((r) => r.id === layout.chip!.core);
    const core = ref ? layout.library?.[ref.cell] : undefined;
    if (core) {
      const report = runLvs(circuit, core, env);
      const ring = checkChipRing(layout);
      if (!ring.length) return report;
      const n = ring.length;
      return { ...report, clean: false, verdict: "mismatch", netMismatches: [...report.netMismatches, ...ring], summary: `${report.summary} Pad ring: ${n} problem${n > 1 ? "s" : ""} between the pads and the core.` };
    }
  }
  // A core placed in a shuttle harness: the core is compared with the schematic, and the
  // wiring from the harness pins to the core pins is checked.
  if (layout.harness) {
    const ref = layout.refs?.find((r) => r.id === layout.harness!.core);
    const core = ref ? layout.library?.[ref.cell] : undefined;
    if (core) {
      const report = runLvs(circuit, core, env);
      const wiring = checkHarnessWiring(layout);
      if (!wiring.length) return report;
      const n = wiring.length;
      return { ...report, clean: false, verdict: "mismatch", netMismatches: [...report.netMismatches, ...wiring], summary: `${report.summary} Harness: ${n} problem${n > 1 ? "s" : ""} between the pins and the core.` };
    }
  }
  let ex = extractLayout(layout, env.pdk);
  // Devices drawn as modgens, also inside placed cells (`X1/M3`): a modgen draws a device as more fingers.
  const modgens = new Set(flattenLayout(layout).devices.filter((d) => d.modgen).map((d) => d.id));
  // Dummy transistors (every terminal on one net) are left out on both sides, as the foundry
  // decks' "purge shorted devices" options do.
  // A loop probe is a plain wire on the chip: its two nets are one, as the foundry decks see them.
  const allSch = schematicDevices(joinProbeNets(circuit), env.pdk);
  const sch = allSch.filter((d) => !isShortedMos(d));
  // Net names are case-blind, as in SPICE and the foundry decks: the schematic writes them in
  // lower case, and a layout read from a GDS keeps its labels' case (VDD is the schematic's vdd).
  const schNames = new Map<string, string>();
  const schExact = new Set<string>();
  for (const n of [...sch.flatMap((d) => Object.values(d.terms)), ...(circuit.ports ?? [])]) if (n) (schNames.set(n.toLowerCase(), n), schExact.add(n));
  const canon = (n: string) => (n && !schExact.has(n) ? (schNames.get(n.toLowerCase()) ?? n) : n);
  if ([...ex.nets.flatMap((n) => [n.name, ...n.labels]), ...layout.pins.map((p) => p.net)].some((n) => canon(n) !== n)) {
    ex = {
      ...ex,
      devices: ex.devices.map((d) => ({ ...d, terms: Object.fromEntries(Object.entries(d.terms).map(([k, v]) => [k, v === undefined ? v : canon(v)])) })),
      nets: ex.nets.map((n) => ({ ...n, name: canon(n.name), labels: n.labels.map(canon) })),
      shorts: ex.shorts.map((x) => ({ ...x, net: canon(x.net), labels: x.labels.map(canon) })),
      opens: ex.opens.map((x) => ({ ...x, label: canon(x.label) })),
    };
    layout = { ...layout, pins: layout.pins.map((p) => ({ ...p, net: canon(p.net), name: canon(p.name) })) };
  }
  const dummies = { layout: ex.devices.filter((d) => d.dummy).reduce((n, d) => n + d.fingers, 0), schematic: allSch.filter(isShortedMos).reduce((n, d) => n + d.fingers, 0) };
  const lay: LvsDevice[] = ex.devices.filter((d) => !d.dummy).map((d) => ({
    id: d.id,
    kind: d.kind,
    w: d.w,
    l: d.l,
    fingers: d.fingers,
    m: d.m,
    terms: { ...d.terms },
    ...(d.device ? { device: d.device } : {}),
    ...(d.flavors?.length ? { flavors: d.flavors } : {}),
    ...(d.params ? { params: { ...d.params } } : {}),
  }));

  // Resolve unlabeled layout nets iteratively via known-neighbor device matches (including S/D)
  // and unique structural net signatures, never overwriting an already-used net (so opens stay opens).
  const usedLayNets = new Set<string>();
  for (const d of lay) for (const n of Object.values(d.terms)) if (n && !isUnknownNet(n)) usedLayNets.add(n);
  for (const net of ex.nets) for (const lbl of net.labels) usedLayNets.add(lbl);
  // Unlabeled layout nets bound to schematic nets (for the macro pins, below).
  const bound = new Map<string, string>();
  const rename = (from: string, to: string) => {
    for (const d of lay) for (const k of Object.keys(d.terms) as TermRole[]) if (d.terms[k] === from) d.terms[k] = to;
    usedLayNets.add(to);
    bound.set(from, to);
  };

  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    // Step A: device-constrained propagation (where all known terminals agree, including MOS source/drain).
    const allVotes = new Map<string, Set<string>>();
    const sizedVotes = new Map<string, Set<string>>();
    for (const s of sch) {
      for (const l of lay) {
        const b = impliedUnknownBindings(s, l);
        if (!b) continue;
        const sized = closeEnough(s.w, l.w) && closeEnough(s.l, l.l);
        for (const [u, target] of b) {
          if (usedLayNets.has(target)) continue;
          let set = allVotes.get(u);
          if (!set) {
            set = new Set();
            allVotes.set(u, set);
          }
          set.add(target);
          if (sized) {
            let sset = sizedVotes.get(u);
            if (!sset) {
              sset = new Set();
              sizedVotes.set(u, sset);
            }
            sset.add(target);
          }
        }
      }
    }
    const chosen = new Map<string, string>();
    for (const [u, targets] of allVotes) {
      const cand = sizedVotes.get(u)?.size === 1 ? [...sizedVotes.get(u)!] : targets.size === 1 ? [...targets] : [];
      if (cand.length === 1 && !usedLayNets.has(cand[0])) chosen.set(u, cand[0]);
    }
    // Commit only targets uniquely claimed by one unknown net in this round.
    const claimCount = new Map<string, number>();
    for (const target of chosen.values()) claimCount.set(target, (claimCount.get(target) ?? 0) + 1);
    for (const [u, target] of chosen) {
      if (claimCount.get(target) === 1 && !usedLayNets.has(target)) {
        rename(u, target);
        changed = true;
      }
    }

    // Step B: unique structural-signature match for any remaining unknown nets.
    if (!changed) {
      const unkNets = [...new Set(lay.flatMap((d) => Object.values(d.terms)).filter((n): n is string => isUnknownNet(n)))];
      if (unkNets.length) {
        const schCandNets = [...new Set(sch.flatMap((d) => Object.values(d.terms)).filter((n): n is string => !!n && !usedLayNets.has(n)))];
        const schSigs = new Map<string, string[]>();
        for (const n of schCandNets) {
          const sig = netSignature(n, sch, false);
          const list = schSigs.get(sig);
          if (list) list.push(n);
          else schSigs.set(sig, [n]);
        }
        const laySigs = new Map<string, string[]>();
        for (const u of unkNets) {
          const sig = netSignature(u, lay, true);
          const list = laySigs.get(sig);
          if (list) list.push(u);
          else laySigs.set(sig, [u]);
        }
        for (const [sig, us] of laySigs) {
          if (us.length !== 1) continue;
          const ss = schSigs.get(sig);
          if (ss?.length === 1 && !usedLayNets.has(ss[0])) {
            rename(us[0], ss[0]);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  const matched: LvsReport["matchedDevices"] = [];
  const params: LvsReport["paramMismatches"] = [];
  const netMis: LvsReport["netMismatches"] = [];
  const freeL = new Set(lay);
  const freeS = new Set(sch);
  const paramDiff = (s: LvsDevice, l: LvsDevice) => {
    const diffs: { param: string; a: number; b: number }[] = [];
    if (s.kind === "npn" || s.kind === "pnp") {
      if (s.m !== l.m) diffs.push({ param: "m", a: s.m, b: l.m });
      return diffs;
    }
    // An inductor: its wire width, spacing and inner diameter within 5 % (the foundry decks' tolerance; the
    // drawn coil rounds its pitch to the grid), and its turns exactly.
    if (s.kind === "inductor") {
      const sp = s.params ?? {}, lp = l.params ?? {};
      for (const k of ["w", "s", "d"]) {
        const a = sp[k] ?? 0, b = lp[k] ?? 0;
        if (Math.abs(a - b) > Math.max(0.006, 0.05 * Math.max(Math.abs(a), Math.abs(b)))) diffs.push({ param: k, a, b });
      }
      if ((sp.nr ?? 0) !== (lp.nr ?? 0)) diffs.push({ param: "nr", a: sp.nr ?? 0, b: lp.nr ?? 0 });
      return diffs;
    }
    if (!closeEnough(s.w, l.w)) diffs.push({ param: "w", a: s.w, b: l.w });
    if (!closeEnough(s.l, l.l)) diffs.push({ param: "l", a: s.l, b: l.l });
    const splitModgen = SD_KINDS.has(s.kind) && closeEnough(s.w, l.w) && l.fingers > s.fingers && l.fingers % s.fingers === 0 && modgens.has(s.id);
    if (SD_KINDS.has(s.kind) ? s.fingers !== l.fingers && !splitModgen : s.m !== l.m) diffs.push(SD_KINDS.has(s.kind) ? { param: "fingers", a: s.fingers, b: l.fingers } : { param: "m", a: s.m, b: l.m });
    if (s.kind === "capacitor" && s.fingers !== l.fingers) diffs.push({ param: "fingers", a: s.fingers, b: l.fingers });
    return diffs;
  };
  // Transistors in parallel (same gate, source/drain pair and bulk) are one device drawn with
  // more fingers, however they are split: separate schematic devices against one extracted device
  // of their summed W and fingers (an imported layout has no tags to keep them apart), or one
  // schematic device against several extracted ones.
  const parallelPass = () => {
    const sameNets = (a: LvsDevice, b: LvsDevice) => a.kind === b.kind && flavorsMatch(a, b) && (() => { const t = termsMatch(a, b); return t.equal === t.total; })();
    const combine = (one: LvsDevice, many: LvsDevice[]) =>
      many.length > 1 && many.every((x) => closeEnough(x.l, one.l)) && closeEnough(many.reduce((t, x) => t + x.w, 0), one.w) && many.reduce((t, x) => t + x.fingers, 0) === one.fingers;
    for (const l of [...freeL]) {
      if (!SD_KINDS.has(l.kind)) continue;
      const group = [...freeS].filter((s) => sameNets(s, l));
      if (!combine(l, group)) continue;
      freeL.delete(l);
      for (const s of group) {
        freeS.delete(s);
        matched.push({ schematic: s.id, layout: l.id, kind: s.kind });
      }
    }
    for (const s of [...freeS]) {
      if (!SD_KINDS.has(s.kind)) continue;
      const group = [...freeL].filter((l) => sameNets(s, l));
      if (!combine(s, group)) continue;
      freeS.delete(s);
      for (const l of group) {
        freeL.delete(l);
        matched.push({ schematic: s.id, layout: l.id, kind: s.kind });
      }
    }
  };
  // pass 1: same terminals, flavor and parameters; then parallel transistors combined; pass 2:
  // same terminals and flavor
  for (const strict of [true, false]) {
    if (!strict) parallelPass();
    for (const s of [...freeS]) {
      const cands = [...freeL].filter((l) => l.kind === s.kind && flavorsMatch(s, l) && (() => { const t = termsMatch(s, l); return t.equal === t.total; })());
      const pick = cands.find((l) => !strict || paramDiff(s, l).length === 0) ?? (strict ? undefined : cands[0]);
      if (!pick) continue;
      freeS.delete(s);
      freeL.delete(pick);
      matched.push({ schematic: s.id, layout: pick.id, kind: s.kind });
      for (const d of paramDiff(s, pick)) params.push({ schematic: s.id, layout: pick.id, param: d.param, schematicValue: d.a, layoutValue: d.b });
    }
  }
  // pass 3: same kind & flavor, most terminals in common -> wiring difference
  for (const s of [...freeS]) {
    let best: { l: LvsDevice; score: number } | null = null;
    for (const l of freeL) {
      if (l.kind !== s.kind || !flavorsMatch(s, l)) continue;
      const t = termsMatch(s, l);
      if (t.equal * 2 >= t.total && (!best || t.equal > best.score)) best = { l, score: t.equal };
    }
    if (!best) continue;
    freeS.delete(s);
    freeL.delete(best.l);
    matched.push({ schematic: s.id, layout: best.l.id, kind: s.kind });
    const doneRoles = new Set<TermRole>();
    const reportPair = (a: TermRole, b: TermRole) => {
      doneRoles.add(a);
      doneRoles.add(b);
      const sa = s.terms[a], sb = s.terms[b], la = best.l.terms[a], lb = best.l.terms[b];
      if ((sa === la && sb === lb) || (sa === lb && sb === la)) return;
      const mis = (role: TermRole, want: string | undefined, got: string | undefined) =>
        netMis.push({ kind: "terminal", nets: [want ?? "", got ?? ""], device: s.id, message: `${s.id}.${role} is on ${want} in the schematic but on ${got} in the layout.` });
      if (sa === la) mis(b, sb, lb);
      else if (sb === lb) mis(a, sa, la);
      else if (sa === lb) mis(b, sb, la);
      else if (sb === la) mis(a, sa, lb);
      else {
        mis(a, sa, la);
        mis(b, sb, lb);
      }
    };
    if (SD_KINDS.has(s.kind)) reportPair("source", "drain");
    else if (s.kind === "resistor" || s.kind === "inductor") reportPair("plus", "minus");
    for (const role of Object.keys(s.terms) as TermRole[]) {
      if (doneRoles.has(role)) continue;
      const want = s.terms[role], got = best.l.terms[role];
      if (want !== got) netMis.push({ kind: "terminal", nets: [want ?? "", got ?? ""], device: s.id, message: `${s.id}.${role} is on ${want} in the schematic but on ${got} in the layout.` });
    }
    for (const d of paramDiff(s, best.l)) params.push({ schematic: s.id, layout: best.l.id, param: d.param, schematicValue: d.a, layoutValue: d.b });
  }
  netMis.push(...macroPinMismatches(circuit, layout, ex, bound, usedLayNets));
  for (const sh of ex.shorts) netMis.push({ kind: "short", nets: sh.labels, message: `Nets ${sh.labels.join(" and ")} are shorted together in the layout.` });
  for (const op of ex.opens) netMis.push({ kind: "open", nets: op.parts, message: `Net ${op.label} is split into ${op.parts.length} unconnected pieces in the layout.` });
  for (const j of ex.softJoins ?? []) netMis.push({ kind: "soft", nets: j.parts.map(canon), message: `Net ${canon(j.net)}'s metal is in ${j.parts.length} pieces joined only through ${j.via === "well" ? "an N-well" : "the substrate"}, kΩ apart, not wired. Wire them with metal: Route open nets.` });
  const schNets = new Set(sch.flatMap((d) => Object.values(d.terms).filter((x): x is string => !!x)));
  const layNets = new Set(lay.flatMap((d) => Object.values(d.terms).filter((x): x is string => !!x)));
  for (const n of schNets) if (!layNets.has(n) && !ex.nets.some((x) => x.labels.includes(n))) netMis.push({ kind: "missing", nets: [n], message: `Net ${n} does not appear in the layout.` });
  // The cell's pins: a port that its laid-out devices or placed cells use needs a pin in the
  // layout, or a parent, the pad ring or a harness has nothing to wire it to. Supplies and
  // ground are left to addSupplyPins.
  const rails = new Set([circuit.ground, "0", ...(circuit.globals ?? [])].map((n) => n.toLowerCase()));
  const pinNets = new Set(layout.pins.flatMap((p) => [p.net, p.name]));
  const placedNets = new Set((layout.refs ?? []).flatMap((r) => Object.values(r.nets ?? {})));
  for (const p of circuit.ports ?? []) {
    if (rails.has(p.toLowerCase()) || pinNets.has(p) || !(schNets.has(p) || placedNets.has(p))) continue;
    netMis.push({ kind: "missing", nets: [p], message: `Port ${p} has no pin in the layout, so a parent, the pad ring or a harness cannot connect to it. Generate the layout again, or add a pin for ${p} on its metal.` });
  }

  const missing = [...freeS];
  const extra = [...freeL];
  const flavorMismatches: string[] = [];
  for (const s of missing) {
    const twin = extra.find((l) => l.kind === s.kind && !flavorsMatch(s, l) && (() => { const t = termsMatch(s, l); return t.equal === t.total; })());
    if (twin) {
      const sDesc = s.flavors?.length ? `${s.device ?? s.kind} (${s.flavors.join("+")})` : (s.device ?? s.kind);
      const lDesc = twin.flavors?.length ? `${twin.device ?? twin.kind} (${twin.flavors.join("+")})` : (twin.device ?? twin.kind);
      flavorMismatches.push(`${s.id}: schematic uses ${sDesc} while layout has ${lDesc}`);
    }
  }
  const devicesMatch = !missing.length && !extra.length && !params.length && !netMis.length;
  const scope = chipScope(circuit, { replacements: replacementDevices(env.pdk) });
  const rawBlocks = unplacedRawBlocks(circuit, layout, env.pdk);
  const unlaid: ChipScope = rawBlocks.length ? { ...scope, chip: [...scope.chip, ...rawBlocks] } : scope;
  const verdict = !devicesMatch ? "mismatch" : unlaid.chip.length ? "incomplete" : "clean";
  const clean = verdict === "clean";
  const parts: string[] = [];
  parts.push(`${new Set(matched.map((x) => x.schematic)).size} of ${sch.length} schematic devices matched`);
  if (flavorMismatches.length) parts.push(`device type/flavor mismatch (${flavorMismatches.join("; ")})`);
  if (missing.length) parts.push(`${missing.length} missing in layout (${missing.map((d) => d.id).join(", ")})`);
  if (extra.length) parts.push(`${extra.length} extra in layout`);
  if (params.length) parts.push(`${params.length} parameter mismatch${params.length > 1 ? "es" : ""}`);
  if (netMis.length) parts.push(`${netMis.length} net problem${netMis.length > 1 ? "s" : ""}`);
  if (unlaid.chip.length) parts.push(`${unlaid.chip.length} schematic part${unlaid.chip.length > 1 ? "s" : ""} inside the cell with no layout (${listIds(unlaid.chip)})`);
  const n = unlaid.chip.length;
  const dummyNote = dummies.layout || dummies.schematic ? ` ${count(dummies.layout, "dummy finger")} in the layout${dummies.schematic ? ` and ${dummies.schematic} in the schematic` : ""} (gate, source, drain and bulk on one net) left out.` : "";
  const summary =
    (verdict === "clean"
      ? `LVS clean: ${count(sch.length, "device")} and ${count(schNets.size, "net")} match.`
      : verdict === "incomplete"
        ? `Laid-out devices match (${count(sch.length, "device")}, ${count(schNets.size, "net")}), but ${n} schematic part${n > 1 ? "s" : ""} inside the cell ${n > 1 ? "have" : "has"} no layout: ${listIds(unlaid.chip)}. ${
            rawBlocks.length === n ? rawBlocks[0].fix : `Replace ${n > 1 ? "them" : "it"} with PDK devices${rawBlocks.length ? ` (${listIds(rawBlocks)}: ${rawBlocks[0].fix})` : ""}, or mark ${n > 1 ? "them" : "it"} off-chip if ${n > 1 ? "they are" : "it is"} part of the testbench.`
          }`
        : parts.join("; ") + ".") + dummyNote;
  return {
    clean,
    verdict,
    devicesMatch,
    unlaid,
    dummies,
    matchedDevices: matched,
    missingInLayout: missing,
    extraInLayout: extra,
    paramMismatches: params,
    netMismatches: netMis,
    summary,
    counts: { schematicDevices: sch.length, layoutDevices: lay.length, schematicNets: schNets.size, layoutNets: ex.nets.length },
    extraction: ex,
  };
}
