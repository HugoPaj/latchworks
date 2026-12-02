// Layout constraints: matched groups (modgens), symmetry, net and per-device intent, kept on a
// schematic cell (`Cell.layoutConstraints`) and on its layout. Validating them against the
// schematic, checking a layout against them, and editing the list. The generator
// (layout-generate.ts) draws them. Pure; nothing here names a specific PDK.

import type { Circuit } from "./netlist.ts";
import {
  LAYER,
  type Box,
  type DeviceConstraint,
  type LayoutCell,
  type LayoutConstraint,
  type LayoutDevice,
  type LayoutRect,
  type MatchedGroupConstraint,
  type ModgenPattern,
  type NetConstraint,
  type SymmetryConstraint,
} from "./layout-types.ts";
import { bboxOf, overlaps } from "./layout-spatial.ts";

export type { DeviceConstraint, LayoutConstraint, MatchedGroupConstraint, ModgenPattern, NetConstraint, SymmetryConstraint };

export interface ConstraintFinding {
  /** The constraint it is about. */
  constraint: string;
  severity: "error" | "warning";
  message: string;
  /** What to do about it. */
  fix: string;
  /** Devices or nets it is about (for cross-probing). */
  devices?: string[];
  nets?: string[];
}

export const PATTERN_LABEL: Record<ModgenPattern, string> = {
  "common-centroid-1d": "Common centroid (1D)",
  "common-centroid-2d": "Common centroid (2D)",
  interdigitated: "Interdigitated",
};

/** A constraint id not used yet ("MG1", "SYM2", ...). */
export function freeConstraintId(list: LayoutConstraint[] | undefined, kind: LayoutConstraint["kind"]): string {
  const prefix = { "matched-group": "MG", symmetry: "SYM", net: "NET", device: "DEV" }[kind];
  const used = new Set((list ?? []).map((c) => c.id));
  for (let i = 1; ; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
}

/** The list with `c` added, or replacing the constraint of the same id. A device or net constraint replaces the one already on that device or net. */
export function upsertConstraint(list: LayoutConstraint[] | undefined, c: LayoutConstraint): LayoutConstraint[] {
  const out = (list ?? []).filter((x) => x.id !== c.id);
  if (c.kind === "device") return [...out.filter((x) => !(x.kind === "device" && x.device === c.device)), c];
  if (c.kind === "net") return [...out.filter((x) => !(x.kind === "net" && x.net === c.net)), c];
  // A device is in one matched group only.
  if (c.kind === "matched-group") return [...out.map((x) => (x.kind === "matched-group" ? { ...x, devices: x.devices.filter((d) => !c.devices.includes(d)) } : x)).filter((x) => x.kind !== "matched-group" || x.devices.length >= 2), c];
  return [...out, c];
}

export function removeConstraint(list: LayoutConstraint[] | undefined, id: string): LayoutConstraint[] {
  return (list ?? []).filter((c) => c.id !== id);
}

/** Device constraints for `device` merged with `patch` (an empty override removes it). */
export function setDeviceOverride(list: LayoutConstraint[] | undefined, device: string, patch: Partial<Omit<DeviceConstraint, "id" | "kind" | "device">>): LayoutConstraint[] {
  const cur = (list ?? []).find((c): c is DeviceConstraint => c.kind === "device" && c.device === device);
  const next: DeviceConstraint = { ...(cur ?? { id: freeConstraintId(list, "device"), kind: "device", device }), ...patch };
  for (const k of Object.keys(next) as (keyof DeviceConstraint)[]) if (next[k] === undefined) delete next[k];
  const empty = Object.keys(next).every((k) => k === "id" || k === "kind" || k === "device" || (k === "orientation" && next.orientation === "R0") || (k === "folds" && (next.folds ?? 1) <= 1) || (k === "doubleGateContact" && !next.doubleGateContact));
  const rest = (list ?? []).filter((c) => !(c.kind === "device" && c.device === device));
  return empty ? rest : [...rest, next];
}

/** The device ids of a circuit (its top level): PDK devices and blocks. */
function sourceIds(circuit: Circuit): { devices: Set<string>; nets: Set<string> } {
  const devices = new Set<string>();
  const nets = new Set<string>();
  for (const i of circuit.instances) {
    if ("device" in i) {
      devices.add(i.id);
      for (const n of Object.values(i.conn)) nets.add(n);
    } else if ("block" in i) {
      devices.add(i.id);
      for (const n of i.nets) nets.add(n);
    }
  }
  return { devices, nets };
}

/** Problems with the constraints themselves against the schematic: unknown devices or nets, groups too small, a device in two groups. */
export function validateConstraints(constraints: LayoutConstraint[] | undefined, circuit: Circuit): ConstraintFinding[] {
  const out: ConstraintFinding[] = [];
  const { devices, nets } = sourceIds(circuit);
  const inGroup = new Map<string, string>();
  const unknown = (c: LayoutConstraint, ids: string[]) => {
    const missing = ids.filter((d) => !devices.has(d));
    if (missing.length) out.push({ constraint: c.id, severity: "error", message: `${c.id}: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not in the schematic.`, fix: "Remove them from the constraint, or put the devices back in the schematic.", devices: missing });
  };
  for (const c of constraints ?? []) {
    if (c.kind === "matched-group") {
      unknown(c, c.devices);
      if (c.devices.length < 2) out.push({ constraint: c.id, severity: "error", message: `${c.id}: a matched group needs two or more devices.`, fix: "Select two or more devices and group them again, or delete the group.", devices: c.devices });
      for (const d of c.devices) {
        const other = inGroup.get(d);
        if (other) out.push({ constraint: c.id, severity: "error", message: `${d} is in both ${other} and ${c.id}.`, fix: `Remove ${d} from one of the groups.`, devices: [d] });
        inGroup.set(d, c.id);
      }
    } else if (c.kind === "symmetry") {
      unknown(c, [...c.pairs.flat(), ...(c.selfSymmetric ?? [])]);
      for (const [a, b] of c.pairs) if (a === b) out.push({ constraint: c.id, severity: "error", message: `${c.id}: ${a} is paired with itself.`, fix: `List ${a} as self-symmetric instead.`, devices: [a] });
      if (!c.pairs.length && !(c.selfSymmetric ?? []).length) out.push({ constraint: c.id, severity: "warning", message: `${c.id} has no devices.`, fix: "Add a symmetric pair, or delete it.", devices: [] });
    } else if (c.kind === "net") {
      for (const n of [c.net, c.partnerNet, c.shieldNet].filter((x): x is string => !!x))
        if (!nets.has(n)) out.push({ constraint: c.id, severity: "error", message: `${c.id}: net ${n} is not in the schematic.`, fix: "Pick a net of this cell.", nets: [n] });
      if (c.role === "diff-pair" && !c.partnerNet) out.push({ constraint: c.id, severity: "warning", message: `${c.id}: ${c.net} is marked as half of a differential pair without its partner.`, fix: "Set the partner net.", nets: [c.net] });
      if (c.role === "shielded" && !c.shieldNet) out.push({ constraint: c.id, severity: "warning", message: `${c.id}: ${c.net} is shielded but no shield net is set.`, fix: "Set the shield net (usually ground).", nets: [c.net] });
    } else {
      unknown(c, [c.device]);
      if (c.folds !== undefined && (!Number.isInteger(c.folds) || c.folds < 1)) out.push({ constraint: c.id, severity: "error", message: `${c.id}: the fold count must be a whole number of 1 or more.`, fix: "Set folds to 1, 2, 3 ...", devices: [c.device] });
    }
  }
  return out;
}

/** The shapes that are a device's working part: gate fingers, resistor bodies, MIM plates, diode or bipolar markers. */
function coreShapes(layout: LayoutCell, id: string): LayoutRect[] {
  return layout.shapes.filter((s) => s.device === id && ((s.layer === "POLY" && (s.role === "gate" || s.role === "body")) || s.layer === "MIM" || s.layer === "DIODE" || s.layer === "BJT"));
}

/** Area-weighted centre of a device's working part (its box's centre when it has none drawn by the generator). */
export function deviceCentroid(layout: LayoutCell, id: string): { x: number; y: number } | null {
  // A gate counts where it crosses diffusion (its channel), not its run out to the gate bar.
  const diffs = layout.shapes.filter((s) => s.layer === "DIFF");
  const core = coreShapes(layout, id).flatMap((s): Box[] => {
    if (!(s.layer === "POLY" && s.role === "gate")) return [s];
    return diffs.filter((d) => overlaps(d, s)).map((d) => ({ x1: Math.max(d.x1, s.x1), y1: Math.max(d.y1, s.y1), x2: Math.min(d.x2, s.x2), y2: Math.min(d.y2, s.y2) }));
  });
  if (core.length) {
    let a = 0, x = 0, y = 0;
    for (const s of core) {
      const w = (s.x2 - s.x1) * (s.y2 - s.y1);
      a += w;
      x += w * (s.x1 + s.x2) / 2;
      y += w * (s.y1 + s.y2) / 2;
    }
    if (a > 0) return { x: x / a, y: y / a };
  }
  const d = layout.devices.find((e) => e.id === id);
  if (d) return { x: (d.bbox.x1 + d.bbox.x2) / 2, y: (d.bbox.y1 + d.bbox.y2) / 2 };
  const r = layout.refs?.find((e) => e.id === id);
  return r ? { x: r.x, y: r.y } : null;
}

const fmtUm = (nm: number) => `${(nm / 1000).toFixed(3)} µm`;

/** A device's box: its own, or a placed block's outline. */
function boxOf(layout: LayoutCell, id: string): Box | null {
  const d = layout.devices.find((e) => e.id === id);
  if (d) return d.bbox;
  const r = layout.refs?.find((e) => e.id === id);
  const child = r && layout.library?.[r.cell];
  if (!r || !child) return null;
  const pts = [[child.bbox.x1, child.bbox.y1], [child.bbox.x2, child.bbox.y2]].map(([x, y]) => {
    let px = x, py = r.mirror ? -y : y;
    for (let k = 0; k < r.rot / 90; k++) [px, py] = [-py, px];
    return { x: px + r.x, y: py + r.y };
  });
  return { x1: Math.min(pts[0].x, pts[1].x), y1: Math.min(pts[0].y, pts[1].y), x2: Math.max(pts[0].x, pts[1].x), y2: Math.max(pts[0].y, pts[1].y) };
}

/**
 * Checks a layout against its constraints (the given ones, else the layout's own): matched
 * groups share one centroid (common centroid) or interleave (interdigitated) and carry the
 * dummies and guard ring asked for; symmetric pairs mirror about one axis; nets keep their
 * minimum width, shields and pair lengths; per-device overrides hold.
 */
export function checkLayoutConstraints(layout: LayoutCell, constraints: LayoutConstraint[] | undefined = layout.layoutConstraints): ConstraintFinding[] {
  const out: ConstraintFinding[] = [];
  const lam = layout.lambda;
  const grid = layout.rules.grid && layout.rules.grid > 0 ? layout.rules.grid : 5;
  const dev = (id: string): LayoutDevice | undefined => layout.devices.find((d) => d.id === id);
  for (const c of constraints ?? []) {
    if (c.kind === "matched-group") {
      const missing = c.devices.filter((id) => !dev(id));
      if (missing.length) {
        out.push({ constraint: c.id, severity: "error", message: `${c.id}: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not in the layout.`, fix: "Update the layout from the schematic (ECO) or regenerate it.", devices: missing });
        continue;
      }
      const cents = c.devices.map((id) => deviceCentroid(layout, id)!);
      const tol = Math.max(2 * lam, 4 * grid);
      if (c.pattern !== "interdigitated") {
        const cx = cents.reduce((a, p) => a + p.x, 0) / cents.length, cy = cents.reduce((a, p) => a + p.y, 0) / cents.length;
        const worst = Math.max(...cents.map((p) => Math.hypot(p.x - cx, p.y - cy)));
        if (worst > tol) out.push({ constraint: c.id, severity: "error", message: `${c.id}: the devices' centroids are up to ${fmtUm(worst)} apart; a common centroid needs them on one point.`, fix: `Regenerate with the group's pattern (${PATTERN_LABEL[c.pattern]}), or give the devices even finger or unit counts.`, devices: c.devices });
        if (c.pattern === "common-centroid-2d") {
          const rows = new Set(c.devices.flatMap((id) => coreShapes(layout, id).map((s) => Math.round((s.y1 + s.y2) / 2))));
          if (rows.size < 2) out.push({ constraint: c.id, severity: "warning", message: `${c.id}: the group is laid out in one row; a 2D common centroid uses two.`, fix: "Regenerate the layout so the modgen is drawn in two rows.", devices: c.devices });
        }
      } else {
        const spans = c.devices.map((id) => bboxOf(coreShapes(layout, id).length ? coreShapes(layout, id) : [dev(id)!.bbox]));
        const apart = spans.some((a, i) => spans.some((b, j) => i < j && (a.x2 <= b.x1 || b.x2 <= a.x1)));
        if (apart) out.push({ constraint: c.id, severity: "error", message: `${c.id}: the devices are side by side, not interdigitated.`, fix: "Regenerate the layout so the group's fingers or units interleave.", devices: c.devices });
      }
      const span = bboxOf(c.devices.map((id) => dev(id)!.bbox));
      const near = { x1: span.x1 - 20 * lam, y1: span.y1 - 20 * lam, x2: span.x2 + 20 * lam, y2: span.y2 + 20 * lam };
      if (c.dummies && c.devices.some((id) => !dev(id)!.dummies) && !layout.shapes.some((s) => s.role === "dummy" && overlaps(s, near))) out.push({ constraint: c.id, severity: "warning", message: `${c.id}: dummies are asked for but not drawn.`, fix: "Regenerate the layout.", devices: c.devices });
      if (c.guardRing && c.devices.some((id) => dev(id)!.kind === "nmos" || dev(id)!.kind === "pmos") && c.devices.some((id) => !dev(id)!.guardRing)) out.push({ constraint: c.id, severity: "warning", message: `${c.id}: a guard ring is asked for but not drawn.`, fix: "Regenerate the layout.", devices: c.devices });
    } else if (c.kind === "symmetry") {
      const ids = [...c.pairs.flat(), ...(c.selfSymmetric ?? [])];
      const missing = ids.filter((id) => !boxOf(layout, id));
      if (missing.length) {
        out.push({ constraint: c.id, severity: "error", message: `${c.id}: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not in the layout.`, fix: "Update the layout from the schematic or edit the constraint.", devices: missing });
        continue;
      }
      const v = c.axis === "vertical";
      const centre = (id: string) => {
        const b = boxOf(layout, id)!;
        return { a: v ? (b.x1 + b.x2) / 2 : (b.y1 + b.y2) / 2, o: v ? (b.y1 + b.y2) / 2 : (b.x1 + b.x2) / 2 };
      };
      // Pairs placed in one modgen are symmetric by construction: their shared box is its own mirror.
      const pairs = c.pairs.filter(([a, b]) => { const A = boxOf(layout, a)!, B = boxOf(layout, b)!; return !(A.x1 === B.x1 && A.x2 === B.x2 && A.y1 === B.y1 && A.y2 === B.y2); });
      const mids = pairs.map(([a, b]) => (centre(a).a + centre(b).a) / 2);
      const axis = mids.length ? mids.reduce((x, y) => x + y, 0) / mids.length : (c.selfSymmetric ?? []).length ? centre(c.selfSymmetric![0]).a : 0;
      const tol = Math.max(grid, lam);
      pairs.forEach(([a, b], k) => {
        const off = Math.abs(mids[k] - axis);
        if (off > tol) out.push({ constraint: c.id, severity: "error", message: `${a} and ${b} are mirrored about an axis ${fmtUm(off)} off the group's.`, fix: "Move one of them so both sit at the same distance from the axis, or regenerate with the symmetric floorplan.", devices: [a, b] });
        const dO = Math.abs(centre(a).o - centre(b).o);
        if (dO > tol) out.push({ constraint: c.id, severity: "error", message: `${a} and ${b} are ${fmtUm(dO)} apart ${v ? "in height" : "sideways"}; mirror images line up.`, fix: `Align them ${v ? "vertically" : "horizontally"}.`, devices: [a, b] });
        const A = boxOf(layout, a)!, B = boxOf(layout, b)!;
        if (Math.abs((A.x2 - A.x1) - (B.x2 - B.x1)) > tol || Math.abs((A.y2 - A.y1) - (B.y2 - B.y1)) > tol) out.push({ constraint: c.id, severity: "warning", message: `${a} and ${b} differ in size, so they cannot be exact mirror images.`, fix: "Give them the same parameters and PCell options.", devices: [a, b] });
      });
      for (const id of c.selfSymmetric ?? []) {
        const off = Math.abs(centre(id).a - axis);
        if (mids.length && off > tol) out.push({ constraint: c.id, severity: "error", message: `${id} sits ${fmtUm(off)} off the symmetry axis.`, fix: "Centre it on the axis, or regenerate with the symmetric floorplan.", devices: [id] });
      }
    } else if (c.kind === "net") {
      const wires = layout.shapes.filter((s) => s.net === c.net && !s.device && (s.role === "route" || s.role === "user") && LAYER[s.layer].kind === "metal");
      if (c.minWidthNm) {
        const thin = wires.filter((s) => Math.min(s.x2 - s.x1, s.y2 - s.y1) < c.minWidthNm!);
        if (thin.length) out.push({ constraint: c.id, severity: "error", message: `${c.net}: ${thin.length} wire${thin.length > 1 ? "s are" : " is"} narrower than ${fmtUm(c.minWidthNm)} (narrowest ${fmtUm(Math.min(...thin.map((s) => Math.min(s.x2 - s.x1, s.y2 - s.y1))))}).`, fix: "Widen them (Stretch, or the Inspector's coordinates) or route the net again at that width.", nets: [c.net] });
      }
      if (c.role === "shielded" && c.shieldNet) {
        const reach = 8 * lam + Math.max(...Object.values(layout.rules.minSpacing).map((v) => v ?? 0), 0);
        const bare = wires.filter((w) => !layout.shapes.some((s) => s.net === c.shieldNet && s.layer === w.layer && overlaps({ x1: s.x1 - reach, y1: s.y1 - reach, x2: s.x2 + reach, y2: s.y2 + reach }, w)));
        if (bare.length) out.push({ constraint: c.id, severity: "warning", message: `${c.net}: ${bare.length} of ${wires.length} wires have no ${c.shieldNet} shield beside them on their layer.`, fix: `Route ${c.shieldNet} along both sides of ${c.net}.`, nets: [c.net, c.shieldNet] });
      }
      if (c.role === "diff-pair" && c.partnerNet) {
        const len = (net: string) => layout.shapes.filter((s) => s.net === net && !s.device && (s.role === "route" || s.role === "user") && LAYER[s.layer].kind === "metal").reduce((a, s) => a + Math.max(s.x2 - s.x1, s.y2 - s.y1), 0);
        const a = len(c.net), b = len(c.partnerNet);
        if (Math.max(a, b) > 0 && Math.abs(a - b) > 0.1 * Math.max(a, b)) out.push({ constraint: c.id, severity: "warning", message: `${c.net} and ${c.partnerNet} are routed with ${fmtUm(a)} and ${fmtUm(b)} of wire: more than 10 % apart.`, fix: "Route the two nets alike (mirror one route onto the other).", nets: [c.net, c.partnerNet] });
      }
    } else {
      const d = dev(c.device);
      if (!d) {
        out.push({ constraint: c.id, severity: "error", message: `${c.id}: ${c.device} is not in the layout.`, fix: "Update the layout from the schematic.", devices: [c.device] });
        continue;
      }
      const mos = d.kind === "nmos" || d.kind === "pmos";
      if (mos && c.dummies !== undefined && !!d.dummies !== c.dummies) out.push({ constraint: c.id, severity: "warning", message: `${d.id} is drawn ${d.dummies ? "with" : "without"} dummies; its override says ${c.dummies ? "with" : "without"}.`, fix: "Apply the override (Inspector) or regenerate.", devices: [d.id] });
      if (mos && c.guardRing !== undefined && !!d.guardRing !== c.guardRing) out.push({ constraint: c.id, severity: "warning", message: `${d.id} is drawn ${d.guardRing ? "with" : "without"} a guard ring; its override says ${c.guardRing ? "with" : "without"}.`, fix: "Apply the override (Inspector) or regenerate.", devices: [d.id] });
      if (c.folds && c.folds > 1 && (d.folds ?? 1) !== c.folds) out.push({ constraint: c.id, severity: "warning", message: `${d.id} is drawn in ${d.folds ?? 1} fold${(d.folds ?? 1) > 1 ? "s" : ""}; its override asks for ${c.folds}.`, fix: "Apply the override (Inspector) or regenerate.", devices: [d.id] });
      if (c.orientation && c.orientation !== "R0" && (d.orientation ?? "R0") !== c.orientation) out.push({ constraint: c.id, severity: "warning", message: `${d.id} is drawn ${d.orientation ?? "R0"}; its override asks for ${c.orientation}.`, fix: c.orientation === "MY" ? "Apply the override (Inspector) or regenerate." : "Turn or mirror it (T, F) and route it again.", devices: [d.id] });
      if (c.isolatedWell && d.kind === "pmos") {
        const wells = layout.shapes.filter((s) => s.layer === "NWELL" && overlaps(s, d.bbox));
        const others = layout.devices.filter((o) => o.id !== d.id && o.kind === "pmos" && !(o.modgen && o.modgen === d.modgen) && o.matchedWith !== d.id && wells.some((w) => overlaps(w, o.bbox)));
        const joined = layout.shapes.filter((s) => s.layer === "NWELL" && !wells.includes(s) && wells.some((w) => overlaps({ x1: w.x1, y1: w.y1, x2: w.x2 + 1, y2: w.y2 }, s) || overlaps({ x1: w.x1 - 1, y1: w.y1, x2: w.x2, y2: w.y2 }, s)));
        if (others.length || joined.length) out.push({ constraint: c.id, severity: "error", message: `${d.id}'s well is shared with ${others.length ? others.map((o) => o.id).join(", ") : "a neighbour's"}.`, fix: "Move them apart by the well spacing, or regenerate (an isolated well is never merged).", devices: [d.id, ...others.map((o) => o.id)] });
      }
    }
  }
  return out;
}
