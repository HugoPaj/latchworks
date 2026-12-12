// An on-chip inductor as a package device (kind "inductor", `layout.devices.<id>.spiral`):
//   inductorCoil         the coil the device's params give (`spiralInductorCell`, ports p and n,
//                        and ct for a device with a centre-tap pin)
//   inductorUnit         the generator's unit: the coil turned leads up under its marker, a via
//                        stack and a metal-2 riser at each lead's end, a substrate tie
//   inductorModel        the simulation model: the RF extraction of that coil (`extractRfParasitics`:
//                        Grover L, skin-effect ladder, inter-turn and overlap C, oxide + silicon
//                        shunts) as a subcircuit whose ground is the device's substrate pin
//   findInductors        extraction: each marker, the coil's ports where its metal crosses the
//                        marker's edge, and w, s, d, nr measured across the coil's left side
//   inductorMaskShapes   GDS export: the port boxes and texts the foundry decks recognise it by
//   inductorPortRoles    which of a found inductor's ports is plus, minus and the centre tap
// Pure; nothing here names a PDK: the metals are the package's top two, the rest is its `spiral`.

import type { Pdk, PdkDevice, PdkDeviceLayout } from "./pdk.ts";
import { pinOfRole, type Box, type DrcRules, type LayerName, type LayoutCell, type LayoutDevice, type LayoutRect } from "./layout-types.ts";
import { bboxOf, boxOfPoints, ceilGrid, inside, overlaps, snapGrid, type PolyPoints } from "./layout-spatial.ts";
import { pushViaStack } from "./layout-via-stack.ts";
import { Builder, substrateTap, type Unit } from "./layout-pcell.ts";
import { spiralInductorCell, type SpiralInductorResult } from "./layout-rf.ts";
import { extractRfParasitics } from "./pex-rf.ts";
import { rfMetalsTopDown } from "./rf-stackup.ts";

export type SpiralDeviceLayout = NonNullable<PdkDeviceLayout["spiral"]>;

/** An inductor's size: wire width, space between turns and inner diameter (µm), and turns. */
export interface InductorSize {
  w: number;
  s: number;
  d: number;
  nr: number;
}

/** The device's `spiral`, when the package draws it as one. */
export const spiralOf = (pdk: Pdk | undefined, deviceId: string | undefined): SpiralDeviceLayout | undefined => (deviceId ? pdk?.layout?.devices?.[deviceId]?.spiral : undefined);

/** The roles of an inductor's coil ports, in the order the coil's pins come: plus, minus and (a centre-tapped one) the centre tap. */
export type CoilRole = "plus" | "minus" | "centretap";

/** Has the device a centre-tap pin (a three-port inductor)? */
export const isTapped = (dev: PdkDevice | undefined) => !!dev?.pins.some((p) => p.role === "centretap");

/**
 * The package's drawn inductor a marker with this many coil ports is (a layout read from GDS has
 * no instance to say): a centre-tapped one for three ports, else a two-port one.
 */
export function drawnInductorFor(pdk: Pdk | undefined, ports: number): string | undefined {
  const drawn = Object.entries(pdk?.layout?.devices ?? {}).filter(([, x]) => x.spiral).map(([id]) => id);
  const dev = (id: string) => pdk?.devices.find((d) => d.id === id);
  return drawn.find((id) => isTapped(dev(id)) === (ports === 3)) ?? drawn[0];
}

/** The size an instance's params give (each param's default when left out). */
export function inductorSize(dev: PdkDevice, p: Record<string, number | undefined>): InductorSize {
  const v = (k: string, fallback: number) => p[k] ?? dev.params[k]?.default ?? fallback;
  return { w: v("w", 4), s: v("s", 2), d: v("d", 60), nr: v("nr", 2) };
}

/** The metals of the coil (winding first, then the one its turns cross on). */
export function coilMetals(pdk: Pdk | undefined): LayerName[] {
  return pdk ? rfMetalsTopDown(pdk).slice(0, 2) : ["TOPMETAL2", "TOPMETAL1"];
}

const coilCache = new Map<string, SpiralInductorResult>();

/**
 * The coil of an inductor of this size: centred on the origin, its leads running down to the ports
 * p and n, and with `tapped` the centre tap ct beside them (`spiral.portsInside`: the ports leave
 * the innermost turn on the crossing metal and the tap the outermost one on the winding metal).
 */
export function inductorCoil(pdk: Pdk, rec: SpiralDeviceLayout, size: InductorSize, nets: { p?: string; n?: string; ct?: string } = {}, tapped = false): SpiralInductorResult {
  const key = `${pdk.id}|${pdk.version}|${JSON.stringify(rec)}|${size.w}|${size.s}|${size.d}|${size.nr}|${nets.p ?? ""}|${nets.n ?? ""}|${tapped ? `ct:${nets.ct ?? ""}` : ""}`;
  const hit = coilCache.get(key);
  if (hit) return hit;
  const r = spiralInductorCell(pdk, {
    topology: rec.topology,
    centreTap: tapped,
    ...(tapped && rec.portsInside ? { portsInside: true } : {}),
    turns: size.nr,
    widthUm: size.w,
    spacingUm: size.s,
    innerDiameterUm: size.d,
    leadUm: rec.lead / 1000,
    keepoutUm: 0,
    nets: { p: nets.p || "p", n: nets.n || "n", ...(tapped ? { ct: nets.ct || "ct" } : {}) },
  });
  if (coilCache.size > 64) coilCache.clear();
  coilCache.set(key, r);
  return r;
}

/** Half the coil's outer size across the flats (nm), from the estimate. */
const halfOuter = (r: SpiralInductorResult, g: number) => ceilGrid((r.estimate.outerDiameterUm * 1000) / 2, g);

/**
 * The generator's unit of an inductor: the coil turned so its leads point up (to the channel),
 * under its marker, a via stack from each lead's end down to metal 2 with a riser, and a
 * substrate tie beside the coil on the substrate pin.
 */
export function inductorUnit(pdk: Pdk, rules: DrcRules, id: string, dev: PdkDevice, nets: Record<string, string>, p: Record<string, number>, rec: SpiralDeviceLayout): Unit {
  const g = new Builder(rules, id);
  const grid = rules.grid && rules.grid > 0 ? rules.grid : 5;
  const lam = rules.lambda;
  const plus = pinOfRole(dev, "plus")!, minus = pinOfRole(dev, "minus")!, sub = pinOfRole(dev, "substrate"), tap = pinOfRole(dev, "centretap");
  const size = inductorSize(dev, p);
  const coil = inductorCoil(pdk, rec, size, { p: nets[plus], n: nets[minus], ...(tap ? { ct: nets[tap] } : {}) }, !!tap);
  // Mirrored top to bottom: the leads point up, and p stays on the left. The coil is one
  // conductor from p to n; each piece is named after the lead on its side, so the piece leaving
  // the marker on the right carries n.
  const flip = (y: number) => -y || 0;
  const pNet = nets[plus] || "p", nNet = nets[minus] || "n";
  for (const s of coil.layout.shapes) {
    if (s.layer === "BOUNDARY" || s.role === "keepout") continue;
    const box = { x1: s.x1, x2: s.x2, y1: flip(s.y2), y2: flip(s.y1) };
    const points = s.points?.map(([x, y]): [number, number] => [x, flip(y)]);
    const net = s.net === pNet || s.net === nNet ? (s.x1 + s.x2 < 0 ? pNet : nNet) : s.net;
    g.shapes.push({ ...s, ...box, ...(points ? { points } : {}), ...(net ? { net } : {}), device: id });
  }
  const R = halfOuter(coil, grid);
  const mm = ceilGrid(rec.markerMargin, grid);
  g.r("IND", -R - mm, -R - mm, R + mm, R + mm, undefined, "marker");
  // Each port: the lead's end, a via stack from its metal down to metal 2 there, and a riser. The
  // coil's pins are p, n (and ct) in that order, on the leads left to right after the flip.
  const ports = coil.layout.pins;
  const wanted: [string, string, number][] = [[plus, nets[plus], 0], [minus, nets[minus], 1], ...(tap ? [[tap, nets[tap], 2] as [string, string, number]] : [])];
  for (const [pin, net, k] of wanted) {
    const q = ports[k];
    if (!q) continue;
    const x = snapGrid((q.x1 + q.x2) / 2, grid);
    const top = flip(Math.min(q.y1, q.y2));
    const half = Math.floor(Math.min(q.x2 - q.x1, size.w * 1000) / 2 / grid) * grid;
    const y = snapGrid(top - half, grid);
    const added: LayoutRect[] = [];
    pushViaStack(added, x, y, q.layer, "MET2", net, rules, grid, { width: 2 * half, height: 2 * half });
    for (const s of added) g.shapes.push({ ...s, device: id });
    g.column(net, x - 2 * lam, y - 2 * lam, [{ device: id, pin }]);
  }
  if (sub) {
    const tieGap = Math.max(6 * lam, ceilGrid(rules.minSpacing.DIFF ?? 0, grid));
    const ys = Math.max(...g.columns.map((c) => c.y1));
    substrateTap(g, R + mm + tieGap, ys, nets[sub], id, sub);
  }
  const u = g.finish([]);
  const metal = u.shapes.filter((s) => s.device === id && s.layer !== "IND");
  u.devices = [{ id, kind: "inductor", device: dev.id, w: size.w, l: size.d, fingers: 1, m: 1, nets, bbox: bboxOf(metal.length ? metal : u.shapes) } satisfies LayoutDevice];
  return u;
}

/** What an inductor of a size gives, from the first-order estimate of its drawn coil, for the properties panel and the device lists. */
export interface InductorOffer {
  lNh: number;
  rDcOhm: number;
  q: number;
  fGhz: number;
  qPeak: number;
  qPeakGhz: number;
  srfGhz: number;
  outerUm: number;
  text: string;
}

/**
 * The estimate of a package inductor of this size (its params, each param's default when left
 * out): L, DC resistance, Q at the model's frequency and at its peak, the self-resonance and the
 * coil's outer size; null for any other device, or a size the coil cannot be drawn at.
 */
export function inductorOffer(pdk: Pdk, deviceRef: string, p: Record<string, number | undefined> = {}): InductorOffer | null {
  const dev = pdk.devices.find((d) => d.id === deviceRef || d.label === deviceRef);
  const rec = dev?.kind === "inductor" ? spiralOf(pdk, dev.id) : undefined;
  if (!dev || !rec) return null;
  try {
    const e = inductorCoil(pdk, rec, inductorSize(dev, p), {}, isTapped(dev)).estimate;
    const r = (v: number, k = 3) => Number(v.toPrecision(k));
    return { lNh: r(e.lNh), rDcOhm: r(e.rDcOhm), q: r(e.qEst), fGhz: e.fGhz, qPeak: r(e.qPeak), qPeakGhz: r(e.qPeakGhz), srfGhz: r(e.srfGhz), outerUm: r(e.outerDiameterUm, 4), text: `≈ ${r(e.lNh)} nH, ${r(e.rDcOhm)} Ω DC, Q ${r(e.qEst)} at ${e.fGhz} GHz (peak ${r(e.qPeak)} at ${r(e.qPeakGhz)} GHz), self-resonance ${r(e.srfGhz)} GHz; ${r(e.outerDiameterUm, 4)} µm across` };
  } catch {
    return null;
  }
}

// ---------- simulation model ----------

const modelCache = new Map<string, { name: string; lines: string[]; summary: string }>();

/** A SPICE name for a size: "lw_ind_<device>_w4_s2p1_d60_n2". */
export function inductorModelName(deviceId: string, size: InductorSize): string {
  const n = (v: number) => String(Number(v.toFixed(4))).replace(".", "p").replace("-", "m");
  return `lw_${deviceId}_w${n(size.w)}_s${n(size.s)}_d${n(size.d)}_n${n(size.nr)}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

/**
 * The model of an inductor of this size: the RF extraction of its drawn coil as a subcircuit
 * `<name> p n sub` (a centre-tapped one `<name> p n ct sub`; the oxide and silicon shunts end on
 * the substrate pin), with its summary. Passive, its DC resistance the coil's own; its resistors
 * make the coil's thermal noise.
 */
export function inductorModel(pdk: Pdk, dev: PdkDevice, p: Record<string, number | undefined>): { name: string; lines: string[]; summary: string } {
  const rec = spiralOf(pdk, dev.id);
  if (!rec) throw new Error(`${dev.label} has no drawn coil in the ${pdk.manifest?.name ?? pdk.id} package (layout.devices.${dev.id}.spiral), so it has no model. Add one to the package, or use an ideal inductor.`);
  const size = inductorSize(dev, p);
  const name = inductorModelName(dev.id, size);
  const key = `${pdk.id}|${pdk.version}|${name}|${rec.modelGhz ?? 5}`;
  const hit = modelCache.get(key);
  if (hit) return hit;
  const tapped = isTapped(dev);
  const coil = inductorCoil(pdk, rec, size, {}, tapped);
  const fGhz = rec.modelGhz ?? 5;
  const pins = tapped ? ["p", "n", "ct"] : ["p", "n"];
  const rf = extractRfParasitics(coil.layout, pdk, { fGhz, subcktName: name, pins });
  if (!rf.branches.length) throw new Error(`${dev.label} (${name}): the coil has no path between its ports to model. ${rf.notes.join(" ")}`);
  // The subcircuit's ground (node 0) is the device's substrate pin.
  const lines: string[] = [];
  for (const line of rf.subckt.split("\n")) {
    if (!line.trim()) continue;
    if (/^\.subckt\b/i.test(line)) {
      lines.push(`.subckt ${name} ${pins.join(" ")} sub`);
      continue;
    }
    if (/^[RLC]/i.test(line)) {
      const w = line.trim().split(/\s+/);
      for (const k of [1, 2]) if (w[k] === "0") w[k] = "sub";
      lines.push(w.join(" "));
      continue;
    }
    lines.push(line);
  }
  const out = { name, lines, summary: rf.summary };
  if (modelCache.size > 128) modelCache.clear();
  modelCache.set(key, out);
  return out;
}

// ---------- extraction ----------

/** One inductor found in a (flattened) layout. */
export interface FoundInductor {
  marker: LayoutRect;
  /** Measured: wire width, space and inner diameter (µm), turns. Null when no coil lies under the marker. */
  size: InductorSize | null;
  /**
   * Where the coil's metal leaves the marker, in the order its pins come (the instance's pins by
   * net when the shapes name them, else left to right, bottom to top): the layer and a box just
   * outside the edge, on the lead.
   */
  ports: { layer: LayerName; probe: Box; net?: string }[];
}

/** The crossings of a horizontal line with a shape (rectangle or polygon), as x intervals. */
function cutAt(s: LayoutRect, y: number): [number, number][] {
  if (!s.points?.length) return s.y1 <= y && s.y2 >= y ? [[s.x1, s.x2]] : [];
  const pts: PolyPoints = s.points;
  const xs: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i], [bx, by] = pts[(i + 1) % pts.length];
    if (ay === by) continue;
    if ((y >= Math.min(ay, by) && y < Math.max(ay, by))) xs.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
  }
  xs.sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < xs.length; i += 2) out.push([xs[i], xs[i + 1]]);
  return out;
}

/** A shape with x and y swapped (to cut it along a vertical line with `cutAt`). */
const transposed = (s: LayoutRect): LayoutRect => ({ ...s, x1: s.y1, x2: s.y2, y1: s.x1, y2: s.x2, ...(s.points ? { points: s.points.map(([x, y]): [number, number] => [y, x]) } : {}) });

/** w, s, d and nr of the coil under a marker, measured across its left side at the coil's middle height. */
function measureCoil(winding: LayoutRect[], m: Box, portSide: "top" | "bottom" | "left" | "right" | null): InductorSize | null {
  if (!winding.length) return null;
  const clip = winding.map((s) => ({ ...s, ...boxOfPoints([[Math.max(s.x1, m.x1), Math.max(s.y1, m.y1)], [Math.min(s.x2, m.x2), Math.min(s.y2, m.y2)]]) }));
  const b = bboxOf(clip);
  // The coil is as tall as it is wide; its leads run out on the port side only.
  const D = portSide === "left" || portSide === "right" ? b.y2 - b.y1 : b.x2 - b.x1;
  const cx = portSide === "left" ? b.x2 - D / 2 : portSide === "right" ? b.x1 + D / 2 : (b.x1 + b.x2) / 2;
  const cy = portSide === "top" ? b.y1 + D / 2 : portSide === "bottom" ? b.y2 - D / 2 : (b.y1 + b.y2) / 2;
  // A scan line just off the middle (clear of a vertex there).
  const y = cy + 0.5;
  const raw = winding.flatMap((s) => cutAt(s, y)).filter(([a]) => a < cx).sort((p, q) => p[0] - q[0]);
  const runs: [number, number][] = [];
  for (const r of raw) {
    const last = runs[runs.length - 1];
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else runs.push([r[0], r[1]]);
  }
  if (!runs.length) return null;
  const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : 0);
  const w = median(runs.map(([a, c]) => c - a));
  const s = median(runs.slice(1).map(([a], i) => a - runs[i][1]));
  const d = 2 * (cx - runs[runs.length - 1][1]);
  const um = (v: number) => Number((v / 1000).toFixed(4));
  return { w: um(w), s: um(s), d: um(d), nr: runs.length };
}

/**
 * The inductors of a flattened layout (before its polygons are seen as rectangles): every
 * marker, the coil under it measured, and its ports. `devices` names the instance a marker was
 * drawn for (its pins' nets put the ports in the pins' order).
 */
export function findInductors(layout: LayoutCell, pdk: Pdk | undefined): FoundInductor[] {
  const markers = layout.shapes.filter((s) => s.layer === "IND" && s.role !== "keepout");
  if (!markers.length) return [];
  const [T, U] = coilMetals(pdk);
  const devById = new Map(layout.devices.map((d) => [d.id, d]));
  return markers.map((m) => {
    const metal = layout.shapes.filter((s) => (s.layer === T || s.layer === U) && overlaps(s, m) && s.role !== "fill");
    // Ports: coil metal reaching past the marker's edge, probed just outside it where it crosses.
    const ports: (FoundInductor["ports"][number] & { at: number; side: string })[] = [];
    for (const s of metal) {
      if (inside(s, m)) continue;
      const sides: ["top" | "bottom" | "left" | "right", boolean][] = [["top", s.y2 > m.y2], ["bottom", s.y1 < m.y1], ["left", s.x1 < m.x1], ["right", s.x2 > m.x2]];
      for (const [side, out] of sides) {
        if (!out) continue;
        const horizontal = side === "top" || side === "bottom";
        const line = side === "top" ? m.y2 + 0.5 : side === "bottom" ? m.y1 - 0.5 : side === "left" ? m.x1 - 0.5 : m.x2 + 0.5;
        const runs = horizontal ? cutAt(s, line) : cutAt(transposed(s), line);
        for (const [a0, b0] of runs) {
          const a = Math.max(a0, horizontal ? m.x1 : m.y1), b = Math.min(b0, horizontal ? m.x2 : m.y2);
          if (b <= a) continue;
          const at = (a + b) / 2;
          if (ports.some((q) => q.side === side && q.layer === s.layer && at > q.at - 1 && Math.abs(q.at - at) < (b - a) / 2)) continue;
          const lo = Math.ceil(a), hi = Math.floor(b);
          const probe: Box =
            side === "top" ? { x1: lo, y1: m.y2, x2: hi, y2: m.y2 + 1 } : side === "bottom" ? { x1: lo, y1: m.y1 - 1, x2: hi, y2: m.y1 } : side === "left" ? { x1: m.x1 - 1, y1: lo, x2: m.x1, y2: hi } : { x1: m.x2, y1: lo, x2: m.x2 + 1, y2: hi };
          ports.push({ layer: s.layer, probe, ...(s.net ? { net: s.net } : {}), at, side });
        }
      }
    }
    const tagged = m.device ? devById.get(m.device) : undefined;
    const order = tagged ? Object.values(tagged.nets) : [];
    ports.sort((a, b) => {
      const ia = a.net ? order.indexOf(a.net) : -1, ib = b.net ? order.indexOf(b.net) : -1;
      if (ia >= 0 && ib >= 0 && ia !== ib) return ia - ib;
      return a.probe.x1 - b.probe.x1 || a.probe.y1 - b.probe.y1;
    });
    const sides = [...new Set(ports.map((p) => p.side))];
    const portSide = sides.length === 1 ? (sides[0] as "top" | "bottom" | "left" | "right") : null;
    const measured = measureCoil(metal.filter((s) => s.layer === T), m, portSide);
    // One turn has no space between turns: its s is the gap between its two leads, as the foundry draws and measures it.
    const lead = ports.filter((p) => p.layer === T);
    const gap = lead.length === 2 && lead[0].side === lead[1].side ? (lead[0].side === "top" || lead[0].side === "bottom" ? Math.max(lead[0].probe.x1, lead[1].probe.x1) - Math.min(lead[0].probe.x2, lead[1].probe.x2) : Math.max(lead[0].probe.y1, lead[1].probe.y1) - Math.min(lead[0].probe.y2, lead[1].probe.y2)) : 0;
    const size = measured && measured.nr === 1 && gap > 0 ? { ...measured, s: Number((gap / 1000).toFixed(4)) } : measured;
    return { marker: m, size, ports: ports.map(({ layer, probe, net }) => ({ layer, probe, ...(net ? { net } : {}) })) };
  });
}

/**
 * Which of a found inductor's ports is plus, minus and (three ports) the centre tap. The centre tap
 * is the port on a metal of its own (IHP's: the winding metal, the others the crossing metal), else
 * the middle one; plus and minus follow the instance's pins by net when the ports carry their
 * nets, else go left to right (bottom to top), as the decks order them.
 */
export function inductorPortRoles(f: FoundInductor, inst?: Pick<LayoutDevice, "nets">, dev?: PdkDevice): (CoilRole | undefined)[] {
  const roles: (CoilRole | undefined)[] = f.ports.map(() => undefined);
  let rest = f.ports.map((_, i) => i);
  if (f.ports.length === 3) {
    const odd = f.ports.findIndex((p, i) => {
      const o = f.ports.filter((_, j) => j !== i);
      return o[0].layer === o[1].layer && o[0].layer !== p.layer;
    });
    const ct = odd >= 0 ? odd : 1;
    roles[ct] = "centretap";
    rest = rest.filter((i) => i !== ct);
  }
  const pinRole = (net?: string): CoilRole | undefined => {
    if (!net || !inst || !dev) return undefined;
    const pins = Object.entries(inst.nets).filter(([, n]) => n === net).map(([k]) => dev.pins.find((q) => q.name === k)?.role);
    const r = pins.filter((x) => x === "plus" || x === "minus");
    return r.length === 1 ? (r[0] as CoilRole) : undefined;
  };
  const byNet = rest.map((i) => pinRole(f.ports[i].net));
  const named = byNet.length === 2 && byNet[0] && byNet[1] && byNet[0] !== byNet[1];
  rest.forEach((i, k) => (roles[i] = named ? byNet[k] : k === 0 ? "plus" : k === 1 ? "minus" : undefined));
  return roles;
}

/**
 * Shapes as extraction sees them: the coil metal inside an inductor marker is not a wire (the
 * device stands there), so it is cut away; what reaches past the marker's edge stays, as the leads
 * the ports are on.
 */
export function withoutCoilMetal(shapes: LayoutRect[], markers: Box[], pdk: Pdk | undefined): LayoutRect[] {
  if (!markers.length) return shapes;
  const coil = new Set(coilMetals(pdk));
  const out: LayoutRect[] = [];
  for (const s of shapes) {
    if (!coil.has(s.layer)) {
      out.push(s);
      continue;
    }
    let parts: Box[] = [s];
    for (const m of markers) parts = parts.flatMap((p) => (overlaps(p, m) ? subtractBox(p, m) : [p]));
    if (parts.length === 1 && parts[0] === s) out.push(s);
    else parts.forEach((p, k) => out.push({ ...s, ...p, id: `${s.id}~i${k}`, points: undefined }));
  }
  return out;
}

function subtractBox(a: Box, b: Box): Box[] {
  const out: Box[] = [];
  if (b.y1 > a.y1) out.push({ x1: a.x1, y1: a.y1, x2: a.x2, y2: Math.min(a.y2, b.y1) });
  if (b.y2 < a.y2) out.push({ x1: a.x1, y1: Math.max(a.y1, b.y2), x2: a.x2, y2: a.y2 });
  const y1 = Math.max(a.y1, b.y1), y2 = Math.min(a.y2, b.y2);
  if (y2 > y1 && b.x1 > a.x1) out.push({ x1: a.x1, y1, x2: Math.min(a.x2, b.x1), y2 });
  if (y2 > y1 && b.x2 < a.x2) out.push({ x1: Math.max(a.x1, b.x2), y1, x2: a.x2, y2 });
  return out.filter((p) => p.x2 > p.x1 && p.y2 > p.y1);
}

// ---------- GDS ----------

/**
 * What the foundry's decks recognise an inductor by, beyond its drawn marker: at each port (where
 * a lead crosses the marker's edge) a box on the marker's pin layer reaching `portReach` nm to
 * either side and the port's name on the marker's text layer (`spiral.ports`), and the device's
 * recognition text (`layout.devices.<id>.text`) in the middle of the marker.
 */
export function inductorMaskShapes(layout: LayoutCell, pdk: Pdk | undefined): { pins: Box[]; portTexts: { text: string; x: number; y: number }[]; texts: { text: string; gds: [number, number]; x: number; y: number }[] } {
  const out = { pins: [] as Box[], portTexts: [] as { text: string; x: number; y: number }[], texts: [] as { text: string; gds: [number, number]; x: number; y: number }[] };
  if (!pdk?.layout || !layout.shapes.some((s) => s.layer === "IND")) return out;
  const devById = new Map(layout.devices.map((d) => [d.id, d]));
  for (const f of findInductors(layout, pdk)) {
    const inst = f.marker.device ? devById.get(f.marker.device) : undefined;
    // An untagged marker (a layout read from GDS) is the package's drawn inductor with as many ports.
    const devId = inst?.device ?? drawnInductorFor(pdk, f.ports.length);
    const dl = devId ? pdk.layout.devices?.[devId] : undefined;
    const rec = dl?.spiral;
    if (!rec) continue;
    const dev = pdk.devices.find((d) => d.id === devId);
    const reach = rec.portReach;
    const roles = inductorPortRoles(f, inst, dev);
    f.ports.forEach((p, i) => {
      const pin = roles[i] && dev ? pinOfRole(dev, roles[i]!) : undefined;
      const name = pin ? rec.ports?.[pin] : undefined;
      const b = p.probe;
      const box = b.y2 - b.y1 === 1 ? { x1: b.x1, x2: b.x2, y1: (b.y1 === f.marker.y2 ? b.y1 : b.y2) - reach, y2: (b.y1 === f.marker.y2 ? b.y1 : b.y2) + reach } : { y1: b.y1, y2: b.y2, x1: (b.x1 === f.marker.x2 ? b.x1 : b.x2) - reach, x2: (b.x1 === f.marker.x2 ? b.x1 : b.x2) + reach };
      out.pins.push(box);
      if (name) out.portTexts.push({ text: name, x: Math.round((box.x1 + box.x2) / 2), y: Math.round((box.y1 + box.y2) / 2) });
    });
    if (dl?.text) out.texts.push({ text: dl.text.text, gds: dl.text.gds, x: Math.round((f.marker.x1 + f.marker.x2) / 2), y: Math.round((f.marker.y1 + f.marker.y2) / 2) });
  }
  return out;
}
