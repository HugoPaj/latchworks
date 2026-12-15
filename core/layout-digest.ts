// A token-efficient digest of a layout for AI agents: the cell's size and floorplan, every
// device and placed sub-cell with its box, the open ratsnest, shorts and opens, the layout
// constraints and how they stand, DRC findings grouped by rule and layer, LVS, and optionally
// the parasitics (top nets by R and C, coupling, layout-dependent effects) and the IR drop and
// electromigration hot spots. Never the raw shape list.
// Pure: no DOM, no Node. Nothing here names a specific PDK.

import type { Circuit } from "./netlist.ts";
import type { Pdk } from "./pdk.ts";
import { detectAnalogMotifs, type DigestDevice } from "./agent-motifs.ts";
import { LAYER, type Box, type LayoutCell, type LayoutConstraint, type LayoutEnv } from "./layout-types.ts";
import { bboxOf, grow, overlaps, touches } from "./layout-spatial.ts";
import { runDrc, type DrcViolation } from "./layout-drc.ts";
import { computeRatsnest, extractLayout, type Extraction } from "./layout-extract.ts";
import { runLvs, type LvsReport } from "./layout-lvs.ts";
import { checkLayoutConstraints } from "./layout-constraints.ts";
import { layoutCoreOrSelf } from "./layout-core.ts";
import { refBounds } from "./layout-spatial.ts";
import { extractParasiticSubckt, type PexResult } from "./pex.ts";
import { emCheck } from "./em-check.ts";

export interface LayoutDigestOptions {
  /** Reuse a DRC / LVS / extraction already run. */
  drc?: DrcViolation[];
  lvs?: LvsReport;
  extraction?: Extraction;
  /** Constraints to check (default: the layout's own). */
  constraints?: LayoutConstraint[];
  /** Extract parasitics: true (lumped) or the mode. */
  pex?: boolean | "lumped" | "distributed";
  /** Reuse a parasitic extraction. */
  pexResult?: PexResult;
  includeLde?: boolean;
  /** Device currents (A, by schematic path) for the IR-drop and electromigration hot spots. */
  deviceCurrents?: Record<string, number>;
  supplies?: Record<string, number>;
  /** How many entries each top-N list keeps (default 6). */
  topN?: number;
}

type UmBox = [number, number, number, number];

export interface DrcCluster {
  rule: string;
  layer: string;
  count: number;
  /** Indexes into the full DRC list (for a cropped render). */
  indexes: number[];
  shapes: string[];
  nets: string[];
  bboxUm: UmBox;
  worst: { valueUm: number; requiredUm: number };
  fix: string;
}

export interface LayoutDigest {
  cell: { name: string; pdk: string; widthUm: number; heightUm: number; areaUm2: number; shapes: number; devices: number; refs: number; pins: number; nets: number; ports: string[]; floorplan: string };
  devices: { id: string; device: string; kind: string; w: number; l: number; nf: number; m: number; bboxUm: UmBox; matchedWith?: string; modgen?: string; dummies?: boolean; guardRing?: boolean; orientation?: string; folds?: number; placeholder?: boolean }[];
  refs: { id: string; cell: string; bboxUm: UmBox | null; rot: number; mirror: boolean; nets: Record<string, string> }[];
  connectivity: {
    openEdges: number;
    unroutedNets: Record<string, number>;
    ratsnest: { net: string; fromUm: [number, number]; toUm: [number, number]; manhattanUm: number }[];
    shorts: { net: string; labels: string[] }[];
    opens: { net: string; parts: number }[];
  };
  constraints: { total: number; passing: number; failing: number; findings: { constraint: string; severity: string; message: string; fix: string }[] };
  drc: { clean: boolean; violations: number; clusters: DrcCluster[] };
  lvs: { clean: boolean; verdict: string; summary: string; missing: string[]; extra: string[]; params: string[]; nets: string[] };
  parasitics?: {
    mode: string;
    totalC_F: number;
    totalR_ohm: number;
    couplingC_F: number;
    topC: { net: string; c_F: number; r_ohm: number }[];
    topR: { net: string; r_ohm: number; c_F: number }[];
    topCoupling: { a: string; b: string; c_F: number }[];
    lde?: { device: string; sa: number; sb: number; sd: number; fingers: number; wellEdgeUm?: number }[];
  };
  emIr?: {
    ir: { ok: boolean; summary: string; worst: { net: string; dropV: number; limitV: number; atUm: [number, number]; device?: string }[] };
    em: { ok: boolean; summary: string; worst: { kind: string; net: string; layer: string; utilization: number; atUm: [number, number] }[] };
  };
  /** What to do next, in order. */
  next: string[];
}

const u3 = (nm: number) => Math.round(nm) / 1000;
const umBox = (b: Box): UmBox => [u3(b.x1), u3(b.y1), u3(b.x2), u3(b.y2)];
const sig = (v: number, d = 4) => (Number.isFinite(v) ? Number(v.toPrecision(d)) : v);

/** One line on how the devices are placed: rows, PMOS over NMOS, a symmetry axis. */
export function floorplanSummary(layout: LayoutCell): string {
  const devs = layout.devices.filter((d) => !d.id.includes("/"));
  if (!devs.length) return layout.refs?.length ? `${layout.refs.length} placed sub-cell${layout.refs.length > 1 ? "s" : ""}, no devices of its own` : "empty";
  const tol = 4 * layout.lambda;
  // A device is in a row when it spans at least half the height of the shorter of the two (the
  // generator lines a row up at its top, so a short resistor beside tall transistors is one row).
  type Row = { y1: number; y2: number; ids: string[]; kinds: Set<string> };
  const joins = (a: { y1: number; y2: number }, b: { y1: number; y2: number }) =>
    Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1) >= Math.max(0, Math.min(a.y2 - a.y1, b.y2 - b.y1) / 2 - tol);
  // Rows are the connected groups of devices that join pairwise (a tall device joining two that do
  // not join each other makes them one row), so the result does not depend on the devices' order.
  const root = devs.map((_, k) => k);
  const find = (k: number): number => (root[k] === k ? k : (root[k] = find(root[k])));
  // Sorted by bottom edge, a device past another's top cannot join it (a join needs some overlap).
  const up = devs.map((_, k) => k).sort((a, b) => devs[a].bbox.y1 - devs[b].bbox.y1);
  for (let i = 0; i < up.length; i++)
    for (let j = i + 1; j < up.length && devs[up[j]].bbox.y1 <= devs[up[i]].bbox.y2; j++)
      if (joins(devs[up[i]].bbox, devs[up[j]].bbox)) root[find(up[i])] = find(up[j]);
  const byRoot = new Map<number, Row>();
  devs.forEach((d, k) => {
    const r = byRoot.get(find(k));
    if (!r) byRoot.set(find(k), { y1: d.bbox.y1, y2: d.bbox.y2, ids: [d.id], kinds: new Set([d.kind]) });
    else r.ids.push(d.id), r.kinds.add(d.kind), (r.y1 = Math.min(r.y1, d.bbox.y1)), (r.y2 = Math.max(r.y2, d.bbox.y2));
  });
  const rows = [...byRoot.values()];
  rows.sort((a, b) => a.y1 + a.y2 - (b.y1 + b.y2));
  const parts = [`${devs.length} device${devs.length > 1 ? "s" : ""} in ${rows.length} row${rows.length > 1 ? "s" : ""}`];
  if (rows.length >= 2) {
    const top = rows[rows.length - 1], bottom = rows[0];
    if (top.kinds.has("pmos") && !top.kinds.has("nmos") && bottom.kinds.has("nmos")) parts.push("PMOS over NMOS (2d-rows)");
  }
  const sym = (layout.layoutConstraints ?? []).filter((c) => c.kind === "symmetry");
  if (sym.length) parts.push(`${sym.length} symmetry constraint${sym.length > 1 ? "s" : ""}`);
  const modgens = new Set(devs.map((d) => d.modgen).filter(Boolean));
  if (modgens.size) parts.push(`${modgens.size} modgen${modgens.size > 1 ? "s" : ""}`);
  if (layout.refs?.length) parts.push(`${layout.refs.length} placed sub-cell${layout.refs.length > 1 ? "s" : ""}`);
  if (layout.chip) parts.push(`pad ring with ${layout.chip.pads.length} pads`);
  if (layout.harness) parts.push(`placed in the ${layout.harness.label}, ${Object.keys(layout.harness.connections).length} pins wired`);
  return parts.join("; ");
}

/** DRC findings grouped by rule and layer, largest group first, each with its box and fix. */
export function clusterDrc(drc: DrcViolation[], netOfShape?: (id: string) => string | undefined): DrcCluster[] {
  const groups = new Map<string, { v: DrcViolation; i: number }[]>();
  drc.forEach((v, i) => {
    const k = `${v.rule}|${v.layer}`;
    const list = groups.get(k);
    if (list) list.push({ v, i });
    else groups.set(k, [{ v, i }]);
  });
  const area = (r: string) => r === "area";
  return [...groups.values()]
    .map((list) => {
      const v0 = list[0].v;
      const worst = list.reduce((a, b) => (b.v.required - b.v.value > a.v.required - a.v.value ? b : a)).v;
      const shapes = [...new Set(list.flatMap((x) => x.v.shapes))];
      const nets = netOfShape ? [...new Set(shapes.map(netOfShape).filter((n): n is string => !!n))].slice(0, 8) : [];
      return {
        rule: v0.rule,
        layer: v0.layer,
        count: list.length,
        indexes: list.map((x) => x.i).slice(0, 12),
        shapes: shapes.slice(0, 8),
        nets,
        bboxUm: umBox(bboxOf(list.map((x) => x.v.bbox))),
        worst: area(v0.rule) ? { valueUm: sig(worst.value / 1e6), requiredUm: sig(worst.required / 1e6) } : { valueUm: u3(worst.value), requiredUm: u3(worst.required) },
        fix: worst.fix,
      };
    })
    .sort((a, b) => b.count - a.count);
}

/**
 * Differential pairs and current mirrors of the circuit's top level that no matched-group
 * constraint covers, with the pattern that suits each (a pair: 1D common centroid; a mirror:
 * interdigitated).
 */
export function unmatchedMotifs(circuit: Circuit, pdk: Pdk, constraints: readonly LayoutConstraint[]): { what: string; devices: string[]; pattern: string }[] {
  const devices: DigestDevice[] = [];
  for (const i of circuit.instances) {
    if (!("device" in i) || !i.device) continue;
    const dev = pdk.devices.find((d) => d.id === i.device);
    if (!dev || (dev.kind !== "nmos" && dev.kind !== "pmos")) continue;
    const pins: Record<string, string> = {};
    for (const p of dev.pins) {
      const k = p.role === "drain" ? "d" : p.role === "gate" ? "g" : p.role === "source" ? "s" : p.role === "bulk" ? "b" : null;
      if (k && i.conn[p.name]) pins[k] = i.conn[p.name];
    }
    devices.push({ name: i.id, kind: dev.kind, pins, params: i.params as Record<string, number> | undefined });
  }
  const supplies = (circuit.globals ?? []).filter((g) => g !== circuit.ground);
  const covered = new Set(constraints.filter((c) => c.kind === "matched-group").flatMap((c) => (c as { devices: string[] }).devices.map((d) => d.toLowerCase())));
  const out: { what: string; devices: string[]; pattern: string }[] = [];
  for (const m of detectAnalogMotifs(devices, { ground: [circuit.ground, "0"], supplies: supplies.length ? supplies : ["vdd"] })) {
    // A latch's cross-coupled pair sets its offset as much as an input pair does.
    const kindOf = (d: string) => devices.find((x) => x.name === d)?.kind;
    const pair = m.type === "diff_pair" || (m.type === "cross_coupled" && kindOf(m.devices[0]) === kindOf(m.devices[1]));
    const ds = pair ? m.devices.slice(0, 2) : m.type === "current_mirror" ? m.devices : [];
    if (ds.length < 2 || ds.some((d) => covered.has(d.toLowerCase()))) continue;
    out.push({ what: m.type === "diff_pair" ? "The differential pair" : m.type === "cross_coupled" ? "The cross-coupled pair" : "The current mirror", devices: ds, pattern: pair ? "common-centroid-1d" : "interdigitated" });
  }
  return out;
}

/**
 * The digest of a layout an agent reads instead of its shapes (see the file comment). Runs DRC,
 * extraction and LVS unless they are given; the parasitics and EM/IR only when asked for.
 */
export function describeLayoutDigest(circuit: Circuit, layout: LayoutCell, env: LayoutEnv, opts: LayoutDigestOptions = {}): LayoutDigest {
  const topN = opts.topN ?? 6;
  const drc = opts.drc ?? runDrc(layout);
  const ex = opts.extraction ?? extractLayout(layout);
  const lvs = opts.lvs ?? runLvs(circuit, layout, env);
  const rats = computeRatsnest(layout, ex);
  const byNet: Record<string, number> = {};
  for (const r of rats) byNet[r.net] = (byNet[r.net] ?? 0) + 1;
  const named = ex.nets.filter((n) => n.labels.length || !/^net\d+$/.test(n.name));
  const findings = checkLayoutConstraints(layoutCoreOrSelf(layout), opts.constraints ?? layout.layoutConstraints ?? layoutCoreOrSelf(layout).layoutConstraints);
  const constraints = opts.constraints ?? layout.layoutConstraints ?? layoutCoreOrSelf(layout).layoutConstraints ?? [];
  const failing = new Set(findings.filter((f) => f.severity === "error").map((f) => f.constraint));
  const w = layout.bbox.x2 - layout.bbox.x1, h = layout.bbox.y2 - layout.bbox.y1;
  const out: LayoutDigest = {
    cell: {
      name: layout.name,
      pdk: layout.pdk,
      widthUm: u3(w),
      heightUm: u3(h),
      areaUm2: sig((w / 1000) * (h / 1000)),
      shapes: layout.shapes.length,
      devices: layout.devices.length,
      refs: layout.refs?.length ?? 0,
      pins: layout.pins.length,
      nets: named.length,
      ports: layout.ports,
      floorplan: floorplanSummary(layout),
    },
    devices: layout.devices.map((d) => ({
      id: d.id,
      device: d.device,
      kind: d.kind,
      w: d.w,
      l: d.l,
      nf: d.fingers,
      m: d.m,
      bboxUm: umBox(d.bbox),
      ...(d.matchedWith ? { matchedWith: d.matchedWith } : {}),
      ...(d.modgen ? { modgen: d.modgen } : {}),
      ...(d.dummies ? { dummies: true } : {}),
      ...(d.guardRing ? { guardRing: true } : {}),
      ...(d.orientation && d.orientation !== "R0" ? { orientation: d.orientation } : {}),
      ...(d.folds && d.folds > 1 ? { folds: d.folds } : {}),
      ...(d.placeholder ? { placeholder: true } : {}),
    })),
    refs: (layout.refs ?? []).map((r) => {
      const b = refBounds(layout, r);
      return { id: r.id, cell: r.cell, bboxUm: b ? umBox(b) : null, rot: r.rot, mirror: !!r.mirror, nets: r.nets ?? {} };
    }),
    connectivity: {
      openEdges: rats.length,
      unroutedNets: byNet,
      ratsnest: rats
        .map((r) => ({ net: r.net, fromUm: [u3(r.from.x), u3(r.from.y)] as [number, number], toUm: [u3(r.to.x), u3(r.to.y)] as [number, number], manhattanUm: u3(Math.abs(r.to.x - r.from.x) + Math.abs(r.to.y - r.from.y)) }))
        .sort((a, b) => b.manhattanUm - a.manhattanUm)
        .slice(0, 3 * topN),
      shorts: ex.shorts.slice(0, topN).map((s) => ({ net: s.net, labels: s.labels })),
      opens: ex.opens.slice(0, topN).map((o) => ({ net: o.label, parts: o.parts.length })),
    },
    constraints: {
      total: constraints.length,
      passing: constraints.filter((c) => !failing.has(c.id)).length,
      failing: failing.size,
      findings: findings.slice(0, 3 * topN).map((f) => ({ constraint: f.constraint, severity: f.severity, message: f.message, fix: f.fix })),
    },
    drc: { clean: drc.length === 0, violations: drc.length, clusters: clusterDrc(drc, (id) => ex.netOfShape.get(id)).slice(0, 2 * topN) },
    lvs: {
      clean: lvs.clean,
      verdict: lvs.verdict,
      summary: lvs.summary,
      missing: lvs.missingInLayout.map((d) => d.id),
      extra: lvs.extraInLayout.map((d) => d.id),
      params: lvs.paramMismatches.slice(0, topN).map((p) => `${p.schematic}.${p.param}: schematic ${sig(p.schematicValue)} vs layout ${sig(p.layoutValue)}`),
      nets: lvs.netMismatches.slice(0, topN).map((n) => n.message),
    },
    next: [],
  };

  if (opts.pex || opts.pexResult) {
    const mode = opts.pex === "distributed" ? "distributed" : "lumped";
    const pex = opts.pexResult ?? extractParasiticSubckt(circuit, layout, env, { ports: layout.ports.filter((p) => p !== "0"), mode, includeLde: opts.includeLde ?? true });
    const nets = [...pex.nets];
    out.parasitics = {
      mode: pex.mode ?? mode,
      totalC_F: sig(pex.stats.totalC),
      totalR_ohm: sig(pex.stats.totalR),
      couplingC_F: sig(pex.stats.totalCouplingC),
      topC: [...nets].sort((a, b) => b.c - a.c).slice(0, topN).map((n) => ({ net: n.net, c_F: sig(n.c, 3), r_ohm: sig(n.r, 3) })),
      topR: [...nets].sort((a, b) => b.r - a.r).slice(0, topN).map((n) => ({ net: n.net, r_ohm: sig(n.r, 3), c_F: sig(n.c, 3) })),
      topCoupling: [...pex.coupling].sort((a, b) => b.c - a.c).slice(0, topN).map((c) => ({ a: c.a, b: c.b, c_F: sig(c.c, 3) })),
      ...(pex.lde?.length ? { lde: pex.lde.slice(0, 2 * topN).map((d) => ({ device: d.schematic ?? d.device, sa: sig(d.sa, 3), sb: sig(d.sb, 3), sd: sig(d.sd, 3), fingers: d.fingers, ...(d.wellEdge !== undefined ? { wellEdgeUm: sig(d.wellEdge, 3) } : {}) })) } : {}),
    };
  }

  if (opts.deviceCurrents && Object.keys(opts.deviceCurrents).length) {
    try {
      const em = emCheck(circuit, layout, env, { deviceCurrents: opts.deviceCurrents, ...(opts.supplies ? { supplies: opts.supplies } : {}) });
      out.emIr = {
        ir: {
          ok: em.ir.ok,
          summary: em.ir.summary,
          worst: [...em.ir.nets].sort((a, b) => b.worstDrop / (b.limit || 1) - a.worstDrop / (a.limit || 1)).slice(0, topN).map((n) => ({ net: n.net, dropV: sig(n.worstDrop, 3), limitV: sig(n.limit, 3), atUm: [u3(n.worstAt.x), u3(n.worstAt.y)] as [number, number], ...(n.worstAt.device ? { device: n.worstAt.device } : {}) })),
        },
        em: {
          ok: em.ok,
          summary: em.summary,
          worst: [...em.violations, ...em.warnings].slice(0, topN).map((x) => ({ kind: x.kind, net: x.net, layer: x.layer, utilization: sig(x.utilization, 3), atUm: [u3(x.x), u3(x.y)] as [number, number] })),
        },
      };
    } catch (e) {
      out.emIr = { ir: { ok: false, summary: `IR drop could not be computed: ${(e as Error).message}`, worst: [] }, em: { ok: false, summary: "Skipped.", worst: [] } };
    }
  }

  // What to do next, in the order the copilot workflow fixes things.
  const next = out.next;
  if (lvs.missingInLayout.length || lvs.extraInLayout.length || lvs.paramMismatches.length) next.push("Bring the layout up to date with the schematic: patch_layout op update_from_schematic.");
  if (ex.shorts.length) next.push(`Remove the short${ex.shorts.length > 1 ? "s" : ""} first (${ex.shorts.slice(0, 3).map((s) => s.labels.join("/")).join(", ")}): delete_net_routes on one of the nets and route it again with assist_route.`);
  if (rats.length) next.push(`Route the ${rats.length} open connection${rats.length > 1 ? "s" : ""} (${Object.keys(byNet).slice(0, 6).join(", ")}) with patch_layout assist_route (fromUm/toUm from the ratsnest), route_diff_pair for diff-pair nets.`);
  // Diff pairs and mirrors laid out with no matching constraint: the layout gives away their matching.
  for (const m of unmatchedMotifs(circuit, env.pdk, constraints)) next.push(`${m.what} ${m.devices.join(", ")} are not matched in the layout: set_layout_constraints add a matched-group {devices: [${m.devices.map((d) => `"${d}"`).join(", ")}], pattern: "${m.pattern}", dummies: true}, then regenerate (generate_and_verify_layout).`);
  if (failing.size) next.push(`Fix the failing constraint${failing.size > 1 ? "s" : ""} ${[...failing].join(", ")} (see constraints.findings).`);
  const fixable = drc.filter((v) => ["off-grid", "cut-size", "width", "area", "enclosure", "notch", "spacing", "tap-distance"].includes(v.rule)).length;
  if (fixable) next.push(`Run patch_layout op fix_drc: ${fixable} of ${drc.length} DRC findings are of kinds the deterministic autofixer repairs.`);
  if (drc.length && !fixable) next.push("The DRC findings need hand edits or a reroute: inspect them with inspect_layout_digest (violationIndex) for a cropped view.");
  if (!next.length) next.push(out.parasitics ? "Clean. Check the post-layout specs (generate_and_verify_layout simulate=true) and run the foundry decks (signoff=true)." : "Clean. Extract parasitics (pex=true) and run the foundry decks before sign-off.");
  return out;
}

/** The box (nm) around a digest target for a cropped render: a DRC finding, a net, a device or a µm box. */
export function digestFocus(layout: LayoutCell, target: { violation?: DrcViolation; net?: string; device?: string; bboxUm?: UmBox }, ex?: Extraction): Box | null {
  if (target.bboxUm) {
    const [a, b, c, d] = target.bboxUm.map((v) => Math.round(v * 1000));
    return { x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) };
  }
  if (target.violation) return target.violation.bbox;
  if (target.device) {
    const d = layout.devices.find((x) => x.id === target.device);
    if (d) return d.bbox;
    const r = layout.refs?.find((x) => x.id === target.device);
    return r ? refBounds(layout, r) : null;
  }
  if (target.net) {
    const n = target.net.toLowerCase();
    const shapes = layout.shapes.filter((s) => s.net?.toLowerCase() === n && LAYER[s.layer].kind !== "marker");
    if (shapes.length) return bboxOf(shapes);
    const pieces = (ex ?? extractLayout(layout)).pieces.filter((p) => p.net.toLowerCase() === n);
    return pieces.length ? bboxOf(pieces.map((p) => p.box)) : null;
  }
  return null;
}

/** Violations that touch a box (nm), with their index in the full list. */
export function violationsIn(drc: DrcViolation[], box: Box): { index: number; v: DrcViolation }[] {
  const g = grow(box, 1);
  return drc.map((v, index) => ({ index, v })).filter(({ v }) => overlaps(g, v.bbox) || touches(g, v.bbox));
}
