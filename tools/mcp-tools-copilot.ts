// MCP tools of the layout copilot: an agent drives the layout engine with analog intent and is
// checked on every step. Layout constraints (read and write, persisted on the cell), an atomic
// multi-op layout transaction verified with DRC, LVS and the constraints (rolled back when it
// fails or makes things worse), the deterministic DRC autofix, a compact digest of the layout
// with cropped renders of its hot spots, and layout variants forked, compared and promoted.

import {
  abutInstances,
  addShielding,
  addRouteSegment,
  applyRouteSegments,
  routeOpenNets,
  assistRoute,
  autofixLayoutDrc,
  AUTOFIX_RULES,
  checkLayoutConstraints,
  computeRatsnest,
  deleteNetRoutes,
  extractLayout,
  flipLayoutInstance,
  freeConstraintId,
  floorplanOf,
  generateLayoutFromCell,
  isLayer,
  LAYER,
  netWidthRules,
  mirrorRouteSegments,
  moveLayoutInstance,
  partnerNetOf,
  partnerNets,
  regenerateDevice,
  removeConstraint,
  rotateLayoutInstance,
  routeBus,
  routeDiffPair,
  runDrc,
  runLvs,
  setDeviceOverride,
  symmetryAxisOf,
  updateLayoutFromSource,
  diffLayoutAgainstSource,
  upsertConstraint,
  validateConstraints,
  type AutofixRule,
  type Box,
  type DeviceOrientation,
  type LayerName,
  type LayoutCell,
  type LayoutConstraint,
  type LvsReport,
  type ModgenPattern,
  type RouteSegmentOptions,
  type SymmetryConstraint,
  flattenLayout,
  layoutExtentProblem,
  MAX_DIE_UM,
} from "../core/layout.ts";
import { addBodyTaps, addLabel, addPin, addRectangle, addTap, alignItems, chopShapes, deletePin, distributeItems, gridNm, mergeShapes, placeVia, updatePin, type AlignMode, type LayoutItem } from "../core/layout-edit.ts";
import { arrayRef, defaultRefPitch, editRef, flipRef, moveRef, placeMacro, placeSubcell, removeRef, rotateRef } from "../core/layout-hierarchy.ts";
import { describeLayoutDigest, digestFocus } from "../core/layout-digest.ts";
import { renderLayoutSvg } from "../core/agent-svg.ts";
import { rankLayoutVariants, type LayoutVariantMetrics } from "../core/agent-experiments.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { emCheck } from "../core/em-check.ts";
import type { Circuit } from "../core/netlist.ts";
import type { Pdk } from "../core/pdk.ts";
import { layoutCore, layoutCoreOrSelf } from "../core/layout-core.ts";
import { layoutCircuit } from "../core/model/circuit.ts";
import type { Cell, Project } from "../core/model/types.ts";
import type { Env } from "../core/model/symbols.ts";
import { deviceCurrentsOf, generateOptionsFromArgs, pexPortsOf } from "./mcp-tools-layout.ts";
import { benchSpecsWithLayout, specBenchOf, type McpServer, type ToolDef, defTool, ToolError, sig, num, target, cellArg, runtimeOf, replaceCell, presence, pdkOf, measureByName, macroCellsOf } from "./mcp-core.ts";
import { backAnnotate } from "../core/pex.ts";
import { TOOL_SCHEMAS } from "./mcp-schemas.ts";
import { planRuns } from "../app/src/model/run.ts";
import { runPlannedHeadless } from "./cli.ts";
import type { PlotData } from "../app/src/bridge.ts";

// ---------- argument helpers ----------

/** A length or coordinate in µm, in nm; one past any die (a move or a point of 1e300 µm) is refused before an op steps over it. */
const umNm = (v: unknown, name: string) => {
  const um = num(v, name);
  if (!(Math.abs(um) <= MAX_DIE_UM)) throw new ToolError(`${name} is ${um} µm, past any die (at most ${MAX_DIE_UM} µm): give a length or point on the chip.`);
  return Math.round(um * 1000);
};

/** A point in µm, as {x, y} or [x, y], in nm. */
function ptArg(v: unknown, name: string): { x: number; y: number } {
  if (Array.isArray(v) && v.length === 2) return { x: umNm(v[0], `${name}[0]`), y: umNm(v[1], `${name}[1]`) };
  if (v && typeof v === "object" && "x" in v && "y" in v) return { x: umNm((v as { x: unknown }).x, `${name}.x`), y: umNm((v as { y: unknown }).y, `${name}.y`) };
  throw new ToolError(`${name} must be a point in µm: {"x": 1.2, "y": 3.4} or [1.2, 3.4].`);
}

function ptsArg(v: unknown, name: string, min = 2): { x: number; y: number }[] {
  if (!Array.isArray(v) || v.length < min) throw new ToolError(`${name} must list at least ${min} points in µm.`);
  return v.map((p, i) => ptArg(p, `${name}[${i}]`));
}

/** A box in µm, [x1, y1, x2, y2] or {x1, y1, x2, y2}, in nm. */
function boxArg(v: unknown, name: string): Box {
  const arr = Array.isArray(v) ? v : v && typeof v === "object" ? [(v as Box).x1, (v as Box).y1, (v as Box).x2, (v as Box).y2] : null;
  if (!arr || arr.length !== 4) throw new ToolError(`${name} must be a box in µm: [x1, y1, x2, y2].`);
  const [a, b, c, d] = arr.map((x, i) => umNm(x, `${name}[${i}]`));
  return { x1: Math.min(a, c), y1: Math.min(b, d), x2: Math.max(a, c), y2: Math.max(b, d) };
}

function layerArg(L: LayoutCell, v: unknown, name: string, fallback?: LayerName): LayerName {
  if (v === undefined || v === null || v === "") {
    if (fallback) return fallback;
    throw new ToolError(`${name} is required: a layer such as MET1, MET2, MET3.`);
  }
  const l = String(v).toUpperCase();
  if (!isLayer(l)) throw new ToolError(`${name}: "${v}" is not a layer. Layers this PDK routes on: ${Object.keys(L.rules.minWidth).filter((x) => LAYER[x as LayerName]?.kind === "metal").join(", ")}.`);
  return l;
}

const umBox = (b: Box) => [b.x1, b.y1, b.x2, b.y2].map((v) => v / 1000);

/** The layer of what is at a point: a terminal, a pin, else the topmost conductor there. */
function layerAt(L: LayoutCell, p: { x: number; y: number }, fallback: LayerName): LayerName {
  const t = L.terminals.find((x) => x.x === p.x && x.y === p.y);
  if (t) return t.layer;
  const pin = L.pins.find((x) => p.x >= x.x1 && p.x <= x.x2 && p.y >= x.y1 && p.y <= x.y2);
  if (pin) return pin.layer;
  const metals = L.shapes.filter((s) => LAYER[s.layer].kind === "metal" && p.x >= s.x1 && p.x <= s.x2 && p.y >= s.y1 && p.y <= s.y2);
  const order = ["MET1", "MET2", "MET3", "MET4", "MET5", "TOPMETAL1", "TOPMETAL2"];
  metals.sort((a, b) => order.indexOf(b.layer) - order.indexOf(a.layer));
  return metals[0]?.layer ?? fallback;
}

const lvsScore = (r: LvsReport) => r.missingInLayout.length + r.extraInLayout.length + r.paramMismatches.length + r.netMismatches.length;

/** The working layout of a cell (the server's session layout, else the saved one). */
function workingLayout(server: McpServer, t: ReturnType<typeof target>, cell: Cell): LayoutCell {
  const rt = runtimeOf(server, t.key(cell.name));
  const L = rt.layout ?? cell.layout;
  if (!L) throw new ToolError(`No layout for ${cell.name}: call generate_and_verify_layout first.`);
  return L;
}

function verifySummary(circuit: Circuit, L: LayoutCell, env: { pdk: Env["pdk"] }, constraints: LayoutConstraint[] | undefined) {
  const drc = runDrc(L);
  const lvs = runLvs(circuit, L, env);
  const ex = lvs.extraction ?? extractLayout(L);
  const rats = computeRatsnest(L, ex);
  const f = checkLayoutConstraints(layoutCoreOrSelf(L), constraints);
  return { drc, lvs, rats, constraintErrors: f.filter((x) => x.severity === "error").length, findings: f };
}

// ---------- layout constraints ----------

const PATTERNS: ModgenPattern[] = ["common-centroid-1d", "common-centroid-2d", "interdigitated"];
const ORIENTATIONS: DeviceOrientation[] = ["R0", "R90", "R180", "R270", "MX", "MY"];

/** A constraint from an agent's JSON (µm widths to nm), with an id when it has none. */
export function parseConstraint(o: Record<string, any>, list: LayoutConstraint[] | undefined, i = 0): LayoutConstraint {
  const where = `constraints[${i}]`;
  const kind = o?.kind;
  const strs = (v: unknown, n: string) => {
    if (!Array.isArray(v)) throw new ToolError(`${where}.${n} must be a list of names.`);
    return v.map(String);
  };
  const bool = (k: string) => (o[k] !== undefined ? { [k]: !!o[k] } : {});
  if (kind === "matched-group") {
    const pattern = (o.pattern ?? "common-centroid-1d") as ModgenPattern;
    if (!PATTERNS.includes(pattern)) throw new ToolError(`${where}.pattern must be one of ${PATTERNS.join(", ")}.`);
    return { id: o.id ?? freeConstraintId(list, kind), kind, devices: strs(o.devices, "devices"), pattern, ...bool("dummies"), ...bool("guardRing") };
  }
  if (kind === "symmetry") {
    const axis = o.axis ?? "vertical";
    if (axis !== "vertical" && axis !== "horizontal") throw new ToolError(`${where}.axis must be vertical or horizontal.`);
    const pairs = (Array.isArray(o.pairs) ? o.pairs : []).map((p: unknown, k: number) => {
      if (!Array.isArray(p) || p.length !== 2) throw new ToolError(`${where}.pairs[${k}] must be two device names.`);
      return [String(p[0]), String(p[1])] as [string, string];
    });
    return { id: o.id ?? freeConstraintId(list, kind), kind, axis, pairs, ...(o.selfSymmetric ? { selfSymmetric: strs(o.selfSymmetric, "selfSymmetric") } : {}) };
  }
  if (kind === "net") {
    if (!o.net) throw new ToolError(`${where}.net is required.`);
    const roles = ["diff-pair", "shielded", "supply", "clock"];
    if (o.role !== undefined && !roles.includes(o.role)) throw new ToolError(`${where}.role must be one of ${roles.join(", ")}.`);
    return { id: o.id ?? freeConstraintId(list, kind), kind, net: String(o.net), ...(o.role ? { role: o.role } : {}), ...(o.partnerNet ? { partnerNet: String(o.partnerNet) } : {}), ...(o.minWidthUm !== undefined ? { minWidthNm: umNm(o.minWidthUm, `${where}.minWidthUm`) } : {}), ...(o.shieldNet ? { shieldNet: String(o.shieldNet) } : {}) };
  }
  if (kind === "device") {
    if (!o.device) throw new ToolError(`${where}.device is required.`);
    if (o.orientation !== undefined && !ORIENTATIONS.includes(o.orientation)) throw new ToolError(`${where}.orientation must be one of ${ORIENTATIONS.join(", ")}.`);
    return { id: o.id ?? freeConstraintId(list, kind), kind, device: String(o.device), ...bool("dummies"), ...bool("guardRing"), ...bool("isolatedWell"), ...bool("doubleGateContact"), ...(o.orientation ? { orientation: o.orientation } : {}), ...(o.folds !== undefined ? { folds: Number(o.folds) } : {}) };
  }
  throw new ToolError(`${where}.kind must be matched-group, symmetry, net or device.`);
}

function constraintsReport(circuit: Circuit, list: LayoutConstraint[], layout: LayoutCell | undefined, pdk: Pdk) {
  const problems = validateConstraints(list, circuit);
  const out: Record<string, unknown> = {
    constraints: list,
    valid: !problems.some((p) => p.severity === "error"),
    problems: problems.map((p) => ({ constraint: p.constraint, severity: p.severity, message: p.message, fix: p.fix })),
  };
  if (layout) {
    // A chip, a harnessed core or an RF frame: the constraints are the core's.
    let core: LayoutCell;
    try {
      core = layoutCore(layout);
    } catch (e) {
      out.layout = { checked: false, note: (e as Error).message };
      return out;
    }
    const f = checkLayoutConstraints(core, list);
    const bad = new Set(f.filter((x) => x.severity === "error").map((x) => x.constraint));
    // Findings of a layout older than the schematic read off sizes it no longer has: say so.
    const diff = diffLayoutAgainstSource(circuit, core, { pdk });
    const stale = diff && !diff.inSync ? `The layout differs from the schematic (${diff.summary}), so these findings are of the layout as drawn. Regenerate it (generate_and_verify_layout) or update it in place (patch_layout update_from_schematic), then check again.` : undefined;
    out.layout = { checked: true, ...(stale ? { stale } : {}), passing: list.filter((c) => !bad.has(c.id)).length, total: list.length, findings: f.map((x) => ({ constraint: x.constraint, severity: x.severity, message: x.message, fix: x.fix })) };
  } else out.layout = { checked: false, note: "No layout yet: generate_and_verify_layout draws the constraints (matched groups as modgens, symmetry with the symmetric floorplan, its default when the cell has one)." };
  return out;
}

// ---------- patch_layout ----------

interface OpResult {
  op: string;
  ok: boolean;
  message: string;
  [k: string]: unknown;
}

interface PatchCtx {
  circuit: Circuit;
  env: { pdk: Env["pdk"] };
  cell: Cell;
  /** The cell's constraints as the transaction changes them. */
  constraints: LayoutConstraint[] | undefined;
  genArgs: Record<string, any>;
  /** The layout of another cell of the project, to place: its saved one, else generated. */
  childLayout: (name: string) => { layout: LayoutCell; source: string };
}

/** Shapes, devices and placed sub-cells named by id, as the items align and distribute arrange. */
function itemsArg(L: LayoutCell, v: unknown, kind: string): LayoutItem[] {
  if (!Array.isArray(v) || !v.length) throw new ToolError(`${kind} needs items: ids of devices, placed sub-cells or shapes.`);
  return v.map((x) => {
    const id = String(x);
    if (L.devices.some((d) => d.id === id)) return { kind: "instance" as const, id };
    if (L.refs?.some((r) => r.id === id)) return { kind: "ref" as const, id };
    if (L.shapes.some((sh) => sh.id === id)) return { kind: "shape" as const, id };
    throw new ToolError(`${kind}: "${id}" is not a device, placed sub-cell or shape. Devices: ${L.devices.map((d) => d.id).join(", ") || "none"}; sub-cells: ${L.refs?.map((r) => r.id).join(", ") || "none"}.`);
  });
}

const strMap = (v: unknown, name: string): Record<string, string> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ToolError(`${name} must map the placed cell's nets to this layout's nets, like {"out": "n1"}.`);
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, String(x)]));
};

/** Where a field an op does not read belongs instead (set_placement does not turn a placement: rotate does). */
const OTHER_OP_FIELD: Record<string, Record<string, string>> = {
  set_placement: { rot: "rotate {ref, turns}", mirror: "flip {ref, axis}", at: "move {ref, dx, dy}", cell: "remove_placement then place_cell" },
  move: { at: "move takes dx, dy (µm) from where it is", rot: "rotate {ref, turns}", turns: "rotate {ref, turns}" },
  rotate: { rot: "rotate takes turns (quarter turns: 1, 2, 3)" },
  place_cell: { turns: "place_cell takes rot in degrees" },
};

/**
 * Each op's fields as patch_layout's description lists them (`set_placement {ref, newName?, …}`,
 * `chop {shapes, bboxUm}`): a listed field an op reads only on some paths (assist_route's
 * `taper` without a width) is never refused.
 */
const OP_FIELDS: Map<string, Set<string>> = (() => {
  const m = new Map<string, Set<string>>();
  for (const [, names, fields] of (TOOL_SCHEMAS.patch_layout?.description ?? "").matchAll(/([a-z_/]+) \{([^}]*)\}/g)) {
    const set = new Set(fields.split(/[,|]/).map((f) => f.trim().replace(/\?$/, "")).filter(Boolean));
    for (const name of names.split("/")) m.set(name, set);
  }
  return m;
})();

/**
 * Applies one op and refuses it when it was given a field it never read and does not list (`rot` on
 * set_placement, a field of another op), so an agent's intent is not silently dropped while the op
 * reports success.
 */
function applyOpChecked(L: LayoutCell, op: Record<string, any>, ctx: PatchCtx): { layout: LayoutCell; result: OpResult } {
  const read = new Set<string>(["op", ...(OP_FIELDS.get(String(op.op ?? "")) ?? [])]);
  const tracked = new Proxy(op, {
    get: (t, k) => (typeof k === "string" && read.add(k), Reflect.get(t, k)),
    has: (t, k) => (typeof k === "string" && read.add(k), Reflect.has(t, k)),
  });
  const r = applyOp(L, tracked, ctx);
  const far = layoutExtentProblem(r.layout);
  if (far) throw new ToolError(`${String(op.op ?? "")}: ${far}`);
  const unread = Object.keys(op).filter((k) => !read.has(k) && op[k] !== undefined && op[k] !== null);
  if (unread.length) {
    const kind = String(op.op ?? "");
    const hints = unread.map((k) => (OTHER_OP_FIELD[kind]?.[k] ? `${k} (use ${OTHER_OP_FIELD[kind][k]})` : k));
    throw new ToolError(`${kind} did not use ${hints.join(", ")}, so the op was not applied: leave ${unread.length > 1 ? "them" : "it"} out, or give ${unread.length > 1 ? "them" : "it"} to the op that takes ${unread.length > 1 ? "them" : "it"} (the patch_layout description lists each op's fields).`);
  }
  return r;
}

function applyOp(L: LayoutCell, op: Record<string, any>, ctx: PatchCtx): { layout: LayoutCell; result: OpResult } {
  const kind = String(op.op ?? "");
  const ok = (layout: LayoutCell, message: string, extra: Record<string, unknown> = {}) => ({ layout, result: { op: kind, ok: true, message, ...extra } });
  const devOrRef = () => {
    const id = op.device ?? op.ref ?? op.id;
    if (!id) throw new ToolError(`${kind} needs device (or ref for a placed sub-cell).`);
    if (L.devices.some((d) => d.id === id)) return { kind: "device" as const, id: String(id) };
    if (L.refs?.some((r) => r.id === id)) return { kind: "ref" as const, id: String(id) };
    throw new ToolError(`${kind}: "${id}" is not a device or placed sub-cell. Devices: ${L.devices.map((d) => d.id).join(", ")}${L.refs?.length ? `; sub-cells: ${L.refs.map((r) => r.id).join(", ")}` : ""}.`);
  };
  const gen = () => ({ ...generateOptionsFromArgs(ctx.circuit, ctx.cell, ctx.genArgs), ...(ctx.constraints?.length ? { layoutConstraints: ctx.constraints } : {}) });
  const widthOf = (k = "widthUm") => (op[k] !== undefined ? umNm(op[k], k) : undefined);
  switch (kind) {
    case "update_from_schematic": {
      const r = updateLayoutFromSource(ctx.circuit, L, ctx.env, { ...gen(), ...(op.removeOrphans === false ? { removeOrphans: false } : {}) });
      const s = r.summary;
      return ok(r.layout, r.diff.inSync ? "Already in sync with the schematic." : `Added ${s.added.length}, removed ${s.removed.length}, redrawn ${s.regenerated.length + s.relocated.length}, rewired ${s.rewired.length}.`, { summary: s });
    }
    case "regenerate_device": {
      if (!op.device || !L.devices.some((d) => d.id === op.device)) throw new ToolError(`regenerate_device needs device: one of ${L.devices.map((d) => d.id).join(", ")}.`);
      const patch: Record<string, unknown> = {};
      for (const k of ["dummies", "guardRing", "isolatedWell", "doubleGateContact"]) if (op[k] !== undefined) patch[k] = !!op[k];
      if (op.orientation !== undefined) {
        if (!ORIENTATIONS.includes(op.orientation)) throw new ToolError(`orientation must be one of ${ORIENTATIONS.join(", ")}.`);
        patch.orientation = op.orientation;
      }
      if (op.folds !== undefined) patch.folds = Number(op.folds);
      if (Object.keys(patch).length) ctx.constraints = setDeviceOverride(ctx.constraints, op.device, patch);
      const r = regenerateDevice(ctx.circuit, L, ctx.env, op.device, gen());
      return ok(r.layout, `Redrew ${op.device}${Object.keys(patch).length ? ` with ${Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(", ")}` : ""}.`, { summary: r.summary });
    }
    case "abut": {
      const a = op.a ?? op.devices?.[0], b = op.b ?? op.devices?.[1];
      if (!a || !b) throw new ToolError("abut needs a and b (two transistors of one kind).");
      try {
        const r = abutInstances(L, String(a), String(b));
        return ok(r.layout, `Abutted ${b} to ${a} with a ${r.gap / 1000} µm gap.`, { gapUm: r.gap / 1000 });
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
    case "place_cell": {
      if (!op.cell) throw new ToolError("place_cell needs cell (a cell of the project) and at (µm, the lower-left corner).");
      const { layout: child, source } = ctx.childLayout(String(op.cell));
      const rot = Number(op.rot ?? 0);
      if (![0, 90, 180, 270].includes(rot)) throw new ToolError("place_cell: rot must be 0, 90, 180 or 270.");
      try {
        const nets = op.placementNets ? strMap(op.placementNets, "placementNets") : undefined;
        const id = op.id ? String(op.id) : undefined;
        const place = { ...(id ? { id } : {}), ...(nets ? { nets } : {}), rot: rot as 0 | 90 | 180 | 270, mirror: !!op.mirror, source };
        const at = ptArg(op.at ?? [op.xUm, op.yUm], "at");
        if (child.foundry?.macro) {
          // A macro's pins take the nets of the schematic's block of it (by port name), unless given, and
          // it is reached from outside its keep-out: a stub or strap from each pin to a terminal route_open joins.
          const h = placeMacro(L, child, at, ctx.circuit, place);
          return ok(h.layout, `Placed the hardened macro ${child.name} as ${h.id}, with access to ${h.access.length} pin${h.access.length === 1 ? "" : "s"} outside its keep-out (${h.access.map((x) => `${x.pin}→${x.net}`).join(", ")}). Run route_open, then check DRC and LVS.${h.notes.length ? " " + h.notes.join(" ") : ""}`, { id: h.id, access: h.access.map((x) => ({ pin: x.pin, net: x.net, atUm: [x.x / 1000, x.y / 1000], layer: x.layer })) });
        }
        const r = placeSubcell(L, child, at, place);
        const ref = r.layout.refs!.find((x) => x.id === r.id)!;
        return ok(r.layout, `Placed ${child.name} as ${r.id}. Its pins join the nets ${Object.entries(ref.nets ?? {}).map(([k, v]) => `${k}→${v}`).join(", ") || "of the same name"}: route to them, then check LVS.`, { id: r.id });
      } catch (e) {
        throw new ToolError(`place_cell: ${(e as Error).message}`);
      }
    }
    case "remove_placement": {
      const id = op.ref ?? op.id;
      if (!id) throw new ToolError("remove_placement needs ref (a placed sub-cell id).");
      try {
        return ok(removeRef(L, String(id)), `Removed ${id}.`);
      } catch (e) {
        throw new ToolError(`remove_placement: ${(e as Error).message}`);
      }
    }
    case "set_placement": {
      const id = op.ref ?? op.id;
      if (!id) throw new ToolError("set_placement needs ref, and newName and/or nets.");
      try {
        return ok(editRef(L, String(id), { ...(op.newName ? { id: String(op.newName) } : {}), ...(op.placementNets ? { nets: strMap(op.placementNets, "placementNets") } : {}) }), `Updated ${id}.`);
      } catch (e) {
        throw new ToolError(`set_placement: ${(e as Error).message}`);
      }
    }
    case "array_placement": {
      const id = op.ref ?? op.id;
      if (!id) throw new ToolError("array_placement needs ref, rows and cols.");
      try {
        const def = defaultRefPitch(L, String(id));
        const pitch = op.pitchUm !== undefined ? ptArg(op.pitchUm, "pitchUm") : def;
        const r = arrayRef(L, String(id), Number(op.rows ?? 1), Number(op.cols ?? 1), pitch.x, pitch.y, { ...(op.placementNets ? { nets: strMap(op.placementNets, "placementNets") } : {}), ...(op.namePattern ? { name: String(op.namePattern) } : {}) });
        return ok(r.layout, `Arrayed ${id} into ${Math.floor(Number(op.rows ?? 1))} x ${Math.floor(Number(op.cols ?? 1))} at a ${pitch.x / 1000} x ${pitch.y / 1000} µm pitch (${r.added.length} copies added). LVS counts every copy: the schematic needs as many instances.`, { added: r.added, pitchUm: [pitch.x / 1000, pitch.y / 1000] });
      } catch (e) {
        throw new ToolError(`array_placement: ${(e as Error).message}`);
      }
    }
    case "align": {
      const modes = ["left", "right", "top", "bottom", "hcenter", "vcenter"];
      if (!modes.includes(op.mode)) throw new ToolError(`align needs mode: one of ${modes.join(", ")}.`);
      try {
        return ok(alignItems(L, itemsArg(L, op.items, "align"), op.mode as AlignMode), `Aligned ${op.items.length} items (${op.mode}).`);
      } catch (e) {
        throw new ToolError(`align: ${(e as Error).message}`);
      }
    }
    case "distribute": {
      const axis = op.axis === "y" || op.axis === "vertical" ? "y" : "x";
      try {
        return ok(distributeItems(L, itemsArg(L, op.items, "distribute"), axis), `Spread ${op.items.length} items with equal gaps along ${axis}.`);
      } catch (e) {
        throw new ToolError(`distribute: ${(e as Error).message}`);
      }
    }
    case "move": {
      const t = devOrRef();
      const dx = umNm(op.dx ?? 0, "dx"), dy = umNm(op.dy ?? 0, "dy");
      return ok(t.kind === "device" ? moveLayoutInstance(L, t.id, dx, dy) : moveRef(L, t.id, dx, dy), `Moved ${t.id} by (${dx / 1000}, ${dy / 1000}) µm.`);
    }
    case "rotate": {
      const t = devOrRef();
      const turns = (Number(op.turns ?? 1) as 1 | 2 | 3) || 1;
      let next = L;
      if (t.kind === "device") next = rotateLayoutInstance(L, t.id, { turns });
      else for (let k = 0; k < turns; k++) next = rotateRef(next, t.id);
      return ok(next, `Turned ${t.id} by ${turns * 90}°.`);
    }
    case "flip": {
      const t = devOrRef();
      const axis = op.axis === "y" ? "y" : "x";
      return ok(t.kind === "device" ? flipLayoutInstance(L, t.id, axis) : flipRef(L, t.id, axis), `Mirrored ${t.id} about ${axis}.`);
    }
    case "assist_route": {
      if (!op.net) throw new ToolError("assist_route needs net.");
      const net = String(op.net);
      const allowed = Array.isArray(op.layers) ? op.layers.map((l: unknown, i: number) => layerArg(L, l, `layers[${i}]`)) : undefined;
      // Without widthUm, the net's own width rule (a net constraint's minWidthNm).
      const width = widthOf() ?? netWidthRules(ctx.constraints ?? L.layoutConstraints, L.rules).get(net);
      const tapers: { atUm: [number, number]; layer: string; end: string; fromWidthUm: number; toWidthUm: number }[] = [];
      const one = (cur: LayoutCell, from: { x: number; y: number }, to: { x: number; y: number }) => {
        // A wide wire tapers to the routing width where it cannot leave (or reach) a narrower terminal at full width.
        const r = assistRoute(cur, { net, from, to, startLayer: op.startLayer ? layerArg(cur, op.startLayer, "startLayer") : layerAt(cur, from, "MET1"), endLayer: op.endLayer ? layerArg(cur, op.endLayer, "endLayer") : layerAt(cur, to, "MET1"), ...(width ? { width, taper: op.taper !== false } : {}), ...(allowed ? { allowedLayers: allowed } : {}) });
        if (!r.ok) throw new ToolError(`assist_route ${net}: ${r.message}`);
        for (const t of r.tapers ?? []) tapers.push({ atUm: [t.at.x / 1000, t.at.y / 1000], layer: t.layer, end: t.end, fromWidthUm: t.fromWidthNm / 1000, toWidthUm: t.toWidthNm / 1000 });
        return { layout: applyRouteSegments(cur, r.segments), r };
      };
      const wide = width ? { widthUm: width / 1000, tapers } : {};
      if (op.fromUm !== undefined || op.toUm !== undefined) {
        const { layout, r } = one(L, ptArg(op.fromUm, "fromUm"), ptArg(op.toUm, "toUm"));
        return ok(layout, r.message, { lengthUm: r.lengthNm / 1000, vias: r.vias, layers: r.layers, ...wide, ...(r.detourNm !== undefined ? { detourUm: r.detourNm / 1000 } : {}) });
      }
      // No endpoints: route the net's open ratsnest connections, shortest first.
      let cur = L;
      let routed = 0, length = 0, detour = 0;
      for (let k = 0; k < 24; k++) {
        const open = computeRatsnest(cur).filter((x) => x.net === net).sort((a, b) => Math.abs(a.to.x - a.from.x) + Math.abs(a.to.y - a.from.y) - (Math.abs(b.to.x - b.from.x) + Math.abs(b.to.y - b.from.y)));
        if (!open.length) break;
        const { layout, r } = one(cur, open[0].from, open[0].to);
        cur = layout;
        routed++;
        length += r.lengthNm;
        detour += r.detourNm ?? 0;
      }
      if (!routed) throw new ToolError(`assist_route: ${net} has no open connections; give fromUm and toUm to route a new path.`);
      const tapered = tapers.length ? ` Tapered at ${tapers.map((t) => `(${t.atUm[0]}, ${t.atUm[1]}) µm (${t.fromWidthUm} to ${t.toWidthUm} µm)`).join(", ")}.` : "";
      const round = detour ? ` It goes round what blocks the direct way, ${detour / 1000} µm longer than the distance between its ends; place its ends so they face each other to shorten it.` : "";
      return ok(cur, `Routed ${routed} open connection${routed > 1 ? "s" : ""} of ${net} (${length / 1000} µm)${width ? ` at ${width / 1000} µm` : ""}.${tapered}${round}`, { connections: routed, lengthUm: length / 1000, ...wide, ...(detour ? { detourUm: detour / 1000 } : {}) });
    }
    case "route_open": {
      const allowed = Array.isArray(op.layers) ? op.layers.map((l: unknown, i: number) => layerArg(L, l, `layers[${i}]`)) : undefined;
      const nets = Array.isArray(op.nets) ? op.nets.map(String) : undefined;
      // Nets with a width rule are routed at that width, tapering at narrower terminals.
      const widths = Object.fromEntries(netWidthRules(ctx.constraints ?? L.layoutConstraints, L.rules));
      if (nets) {
        // A net the layout does not have is a mistake (a typo would otherwise pass as routed).
        const flat = flattenLayout(L);
        const known = new Set([...flat.shapes.map((x) => x.net), ...flat.terminals.map((x) => x.net), ...flat.pins.map((x) => x.net)].filter((x): x is string => !!x).map((x) => x.toLowerCase()));
        const unknown = nets.filter((x) => !known.has(x.toLowerCase()));
        if (unknown.length) throw new ToolError(`route_open: the layout has no net ${unknown.join(", ")}. Its nets: ${[...new Set(flat.shapes.map((x) => x.net).filter(Boolean))].slice(0, 12).join(", ")}.`);
      }
      const r = routeOpenNets(L, { ...(nets ? { nets } : {}), ...(allowed ? { layers: allowed } : {}), widths });
      if (!r.routed.length && !r.failed.length) {
        // Nothing open is the state route_open makes: not a failure that rolls a patch back.
        return ok(L, `Nothing to route: ${nets ? nets.join(", ") + " has" : "the layout has"} no open connections.`, { connections: 0, lengthUm: 0 });
      }
      const length = r.routed.reduce((a, x) => a + x.lengthNm, 0);
      const wideRoutes = r.routed.filter((x) => x.widthNm).map((x) => ({ net: x.net, widthUm: x.widthNm! / 1000, tapers: (x.tapers ?? []).map((t) => ({ atUm: [t.at.x / 1000, t.at.y / 1000], layer: t.layer, end: t.end, fromWidthUm: t.fromWidthNm / 1000, toWidthUm: t.toWidthNm / 1000 })) }));
      return ok(r.layout, `Routed ${r.routed.length} open connection${r.routed.length === 1 ? "" : "s"} (${length / 1000} µm)${wideRoutes.length ? `, ${wideRoutes.length} at a net's rule width` : ""}${r.failed.length ? `; ${r.failed.length} left open` : ""}.${r.notes.length ? ` ${r.notes.join(" ")}` : ""}`, { connections: r.routed.length, lengthUm: length / 1000, ...(wideRoutes.length ? { wide: wideRoutes } : {}), ...(r.notes.length ? { notes: r.notes } : {}), ...(r.failed.length ? { open: r.failed.map((f) => ({ net: f.net, fromUm: [f.from.x / 1000, f.from.y / 1000], toUm: [f.to.x / 1000, f.to.y / 1000], why: f.why })) } : {}) });
    }
    case "route_diff_pair": {
      if (!op.netA || !op.netB) throw new ToolError("route_diff_pair needs netA, netB, points and layer.");
      try {
        const r = routeDiffPair(L, { netA: String(op.netA), netB: String(op.netB), points: ptsArg(op.points, "points"), layer: layerArg(L, op.layer, "layer"), ...(widthOf() ? { width: widthOf() } : {}), ...(op.spacingUm !== undefined ? { spacing: umNm(op.spacingUm, "spacingUm") } : {}), ...(op.startLayer ? { startLayer: layerArg(L, op.startLayer, "startLayer") } : {}), ...(op.endLayer ? { endLayer: layerArg(L, op.endLayer, "endLayer") } : {}) });
        return ok(applyRouteSegments(L, r.segments), `Routed ${op.netA}/${op.netB} as a coupled pair: ${r.lengthA / 1000} / ${r.lengthB / 1000} µm, mismatch ${r.mismatchNm / 1000} µm, vias ${r.viasA}/${r.viasB}.`, { lengthUm: [r.lengthA / 1000, r.lengthB / 1000], mismatchUm: r.mismatchNm / 1000, pitchUm: r.pitch / 1000 });
      } catch (e) {
        throw new ToolError(`route_diff_pair: ${(e as Error).message}`);
      }
    }
    case "route_bus": {
      if (!Array.isArray(op.nets) || op.nets.length < 1) throw new ToolError("route_bus needs nets, points and layer.");
      try {
        const r = routeBus(L, { nets: op.nets.map(String), points: ptsArg(op.points, "points"), layer: layerArg(L, op.layer, "layer"), ...(widthOf() ? { width: widthOf() } : {}), ...(op.spacingUm !== undefined ? { spacing: umNm(op.spacingUm, "spacingUm") } : {}), ...(op.startLayer ? { startLayer: layerArg(L, op.startLayer, "startLayer") } : {}), ...(op.endLayer ? { endLayer: layerArg(L, op.endLayer, "endLayer") } : {}) });
        return ok(applyRouteSegments(L, r.segments), `Routed a ${op.nets.length}-bit bus at a ${r.pitch / 1000} µm pitch.`, { pitchUm: r.pitch / 1000 });
      } catch (e) {
        throw new ToolError(`route_bus: ${(e as Error).message}`);
      }
    }
    case "mirror_route": {
      if (!op.net) throw new ToolError("mirror_route needs net, layer and points (the route on one side; its mirror image goes on the partner net).");
      const net = String(op.net);
      const seg: RouteSegmentOptions = { net, layer: layerArg(L, op.layer, "layer"), points: ptsArg(op.points, "points"), ...(widthOf() ? { width: widthOf() } : {}), ...(op.startLayer ? { startLayer: layerArg(L, op.startLayer, "startLayer") } : {}), ...(op.endLayer ? { endLayer: layerArg(L, op.endLayer, "endLayer") } : {}) };
      const sym = (ctx.constraints ?? L.layoutConstraints ?? []).find((c): c is SymmetryConstraint => c.kind === "symmetry");
      let axis: { axis: "vertical" | "horizontal"; at: number };
      if (op.atUm !== undefined) axis = { axis: op.axis === "horizontal" ? "horizontal" : "vertical", at: umNm(op.atUm, "atUm") };
      else if (sym) axis = symmetryAxisOf(L, sym);
      else throw new ToolError("mirror_route needs atUm (and axis), or a symmetry constraint on the cell to take the axis from.");
      const withC = { ...L, layoutConstraints: ctx.constraints ?? L.layoutConstraints };
      const partner = op.partnerNet ? String(op.partnerNet) : partnerNetOf(withC, net) ?? (sym ? partnerNets(L, sym)[net] : undefined) ?? net;
      const mirrored = mirrorRouteSegments([seg], axis, { [net]: partner });
      return ok(applyRouteSegments(L, [seg, ...mirrored]), `Routed ${net} and its mirror image on ${partner} about the ${axis.axis} axis at ${axis.at / 1000} µm.`, { partnerNet: partner, axisUm: axis.at / 1000 });
    }
    case "shield_net": {
      if (!op.net || !op.shieldNet) throw new ToolError("shield_net needs net and shieldNet (usually ground).");
      try {
        const r = addShielding(L, { net: String(op.net), shieldNet: String(op.shieldNet), ...(op.layer ? { layer: layerArg(L, op.layer, "layer") } : {}), ...(widthOf() ? { width: widthOf() } : {}), ...(op.coaxial !== undefined ? { coaxial: !!op.coaxial } : {}) });
        return ok(r.layout, r.message, { rails: r.rails, ties: r.ties, dropped: r.dropped });
      } catch (e) {
        throw new ToolError(`shield_net: ${(e as Error).message}`);
      }
    }
    case "route": {
      if (!op.net) throw new ToolError("route needs net, layer and points (µm).");
      const layout = addRouteSegment(L, { net: String(op.net), layer: layerArg(L, op.layer, "layer", "MET2"), points: ptsArg(op.points, "points"), ...(widthOf() ? { width: widthOf() } : {}), ...(op.startLayer ? { startLayer: layerArg(L, op.startLayer, "startLayer") } : {}), ...(op.endLayer ? { endLayer: layerArg(L, op.endLayer, "endLayer") } : {}) });
      return ok(layout, `Routed ${op.net}.`);
    }
    case "delete_net_routes": {
      if (!op.net) throw new ToolError("delete_net_routes needs net.");
      const layout = deleteNetRoutes(L, String(op.net));
      return ok(layout, `Removed ${L.shapes.length - layout.shapes.length} routed shapes of ${op.net}.`);
    }
    case "add_rect": {
      const r = addRectangle(L, layerArg(L, op.layer, "layer"), boxArg(op.bboxUm, "bboxUm"), op.net ? { net: String(op.net) } : {});
      return ok(r.layout, `Added ${r.added.length} shape${r.added.length > 1 ? "s" : ""}.`, { added: r.added });
    }
    case "add_via": {
      const at = op.at !== undefined || (op.xUm === undefined && op.yUm === undefined) ? ptArg(op.at, "at") : ptArg([op.xUm, op.yUm], "xUm/yUm");
      const r = placeVia(L, at, layerArg(L, op.from, "from"), layerArg(L, op.to, "to"), op.net ? { net: String(op.net) } : {});
      return ok(r.layout, `Placed a via stack ${op.from} to ${op.to}.`, { added: r.added });
    }
    case "merge": {
      if (!Array.isArray(op.shapes)) throw new ToolError("merge needs shapes (ids).");
      const r = mergeShapes(L, op.shapes.map(String));
      return ok(r.layout, `Merged into ${r.merged} shape${r.merged === 1 ? "" : "s"}.`, { added: r.added });
    }
    case "chop": {
      if (!Array.isArray(op.shapes)) throw new ToolError("chop needs shapes (ids) and bboxUm.");
      const r = chopShapes(L, op.shapes.map(String), boxArg(op.bboxUm, "bboxUm"));
      return ok(r.layout, `Chopped ${r.chopped} shape${r.chopped === 1 ? "" : "s"}.`, { added: r.added });
    }
    case "add_pin": {
      if (!op.name) throw new ToolError("add_pin needs name, layer and bboxUm.");
      const b = boxArg(op.bboxUm, "bboxUm");
      return ok(addPin(L, { name: String(op.name), layer: layerArg(L, op.layer, "layer"), ...b, ...(op.net ? { net: String(op.net) } : {}) }), `Added pin ${op.name}.`);
    }
    case "update_pin":
    case "delete_pin": {
      const index = op.index !== undefined ? Number(op.index) : L.pins.findIndex((p) => p.name === op.name);
      if (!(index >= 0 && index < L.pins.length)) throw new ToolError(`${kind} needs index or the name of a pin: ${L.pins.map((p) => p.name).join(", ")}.`);
      if (kind === "delete_pin") return ok(deletePin(L, index), `Deleted pin ${L.pins[index].name}.`);
      const patch: Record<string, unknown> = {};
      if (op.newName) patch.name = String(op.newName);
      if (op.net) patch.net = String(op.net);
      if (op.layer) patch.layer = layerArg(L, op.layer, "layer");
      if (op.bboxUm) Object.assign(patch, boxArg(op.bboxUm, "bboxUm"));
      return ok(updatePin(L, index, patch), `Updated pin ${L.pins[index].name}.`);
    }
    case "add_label": {
      if (!op.text) throw new ToolError("add_label needs text, layer and at (µm).");
      const at = ptArg(op.at ?? [op.xUm, op.yUm], "at");
      return ok(addLabel(L, { text: String(op.text), layer: layerArg(L, op.layer, "layer"), x: at.x, y: at.y }), `Added label ${op.text}.`);
    }
    case "fix_drc": {
      const rules = Array.isArray(op.rules) ? (op.rules.map(String) as AutofixRule[]) : undefined;
      if (rules) for (const r of rules) if (!AUTOFIX_RULES.includes(r)) throw new ToolError(`fix_drc rules must be among ${AUTOFIX_RULES.join(", ")}.`);
      const foundry = Array.isArray(op.foundry) ? op.foundry.map((f: Record<string, any>, i: number) => ({ rule: String(f.rule ?? "?"), ...(f.layer ? { layer: String(f.layer).toUpperCase() } : {}), bbox: boxArg(f.bboxUm ?? f.atUm, `foundry[${i}].bboxUm (or atUm)`), ...(f.message ? { message: String(f.message) } : {}) })) : undefined;
      const r = autofixLayoutDrc(L, { circuit: ctx.circuit, env: ctx.env, ...(rules ? { rules } : {}), ...(foundry ? { foundry } : {}), ...(op.regionUm ? { region: boxArg(op.regionUm, "regionUm") } : {}) });
      return ok(r.layout, r.summary, { fixed: r.fixed, remaining: r.remaining, applied: r.applied.slice(0, 20).map((x) => ({ rule: x.rule, layer: x.layer, kind: x.kind, message: x.message, atUm: x.atUm, ...(x.foundry ? { foundry: x.foundry } : {}) })), skipped: r.skipped.slice(0, 20).map((x) => ({ rule: x.rule, layer: x.layer, atUm: x.atUm, reason: x.reason, fix: x.fix })) });
    }
    case "add_tap": {
      if (op.at === undefined && op.xUm === undefined) throw new ToolError("add_tap needs at (µm), and toUm for a row of taps.");
      const at = op.at !== undefined || (op.xUm === undefined && op.yUm === undefined) ? ptArg(op.at, "at") : ptArg([op.xUm, op.yUm], "xUm/yUm");
      const to = op.toUm !== undefined ? ptArg(op.toUm, "toUm") : undefined;
      if (op.kind !== undefined && op.kind !== "substrate" && op.kind !== "well") throw new ToolError('add_tap: kind must be "substrate" or "well" (or left out to follow from where the tap is).');
      try {
        const r = addTap(L, { at, ...(to ? { to } : {}), ...(op.kind ? { kind: op.kind } : {}), ...(op.net ? { net: String(op.net) } : {}) });
        return ok(r.layout, `Placed ${to ? "a row of" : "a"} ${r.kind === "well" ? "N-well" : "substrate"} tap${to ? "s" : ""} on ${r.net}${r.wellAdded ? " with an N-well around it" : ""}. It is not wired yet: route_open joins it to ${r.net}.`, { kind: r.kind, net: r.net, wellAdded: r.wellAdded, added: r.added });
      } catch (e) {
        throw new ToolError(`add_tap: ${(e as Error).message}`);
      }
    }
    case "add_body_taps": {
      const devices = Array.isArray(op.devices) ? op.devices.map(String) : undefined;
      for (const d of devices ?? []) if (!L.devices.some((x) => x.id.toLowerCase() === d.toLowerCase())) throw new ToolError(`add_body_taps: "${d}" is not a device. Devices: ${L.devices.map((x) => x.id).join(", ") || "none"}.`);
      const r = addBodyTaps(L, devices ? { devices } : {});
      if (!r.placed.length && !r.skipped.length) throw new ToolError("add_body_taps: every transistor already has a tie within the tap distance; nothing to add.");
      if (!r.placed.length) throw new ToolError(`add_body_taps: no tap could be placed. ${r.skipped.map((x) => x.why).join(" ")}`);
      return ok(r.layout, `Placed ${r.placed.length} body tap${r.placed.length === 1 ? "" : "s"}${r.skipped.length ? `; ${r.skipped.length} device${r.skipped.length === 1 ? "" : "s"} left without one` : ""}. They are not wired yet: route_open joins them to their nets.`, {
        placed: r.placed.map((x) => ({ device: x.device, kind: x.kind, net: x.net, atUm: [x.at.x / 1000, x.at.y / 1000], wellAdded: x.wellAdded })),
        ...(r.skipped.length ? { skipped: r.skipped } : {}),
      });
    }
    default:
      throw new ToolError(`Unknown op "${kind}". Ops: update_from_schematic, regenerate_device, abut, place_cell, remove_placement, set_placement, array_placement, align, distribute, move, rotate, flip, assist_route, route_open, route_diff_pair, route_bus, mirror_route, shield_net, route, delete_net_routes, add_rect, add_via, merge, chop, add_pin, update_pin, delete_pin, add_label, fix_drc, add_tap, add_body_taps.`);
  }
}

// ---------- layout variants ----------

async function variantMetrics(name: string, project: Project, cellName: string, layout: LayoutCell, a: Record<string, any>, op: Parameters<typeof deviceCurrentsOf>[0], signal?: AbortSignal): Promise<LayoutVariantMetrics> {
  const pdk = pdkOf(project.pdk.id);
  const cell = cellArg(project, cellName);
  const env: Env = { pdk, project };
  const circuit = layoutCircuit(cell, env).circuit;
  const v = verifySummary(circuit, layout, { pdk }, cell.layoutConstraints ?? layout.layoutConstraints);
  const cons = cell.layoutConstraints ?? layout.layoutConstraints ?? [];
  const bad = new Set(v.findings.filter((x) => x.severity === "error").map((x) => x.constraint));
  const m: LayoutVariantMetrics = {
    name,
    areaUm2: Number((((layout.bbox.x2 - layout.bbox.x1) / 1000) * ((layout.bbox.y2 - layout.bbox.y1) / 1000)).toPrecision(5)),
    drc: v.drc.length,
    lvsClean: v.lvs.clean,
    lvsVerdict: v.lvs.verdict,
    constraintsPassing: cons.filter((c) => !bad.has(c.id)).length,
    constraintsTotal: cons.length,
    unrouted: v.rats.length,
  };
  let pex;
  if (a.pex ?? true) {
    pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: pexPortsOf(circuit, layout), mode: a.pexMode ?? "distributed" });
    m.totalC_F = sig(pex.stats.totalC) as number;
    m.totalR_ohm = sig(pex.stats.totalR) as number;
    m.couplingC_F = sig(pex.stats.totalCouplingC) as number;
  }
  const currents = deviceCurrentsOf(op, a.deviceCurrents);
  if (a.checkEmIr && Object.keys(currents).length) {
    try {
      const em = emCheck(circuit, layout, { pdk }, { deviceCurrents: currents });
      m.worstIrUse = sig(Math.max(0, ...em.ir.nets.map((n) => (n.limit > 0 ? n.worstDrop / n.limit : 0))), 3) as number;
      m.worstEmUse = sig(em.worst?.utilization ?? 0, 3) as number;
    } catch {}
  }
  // A cell with no specs of its own is judged by the bench that places it, with this layout in it.
  const bench = a.simulate && pex ? specBenchOf(project, cell).bench : undefined;
  if (bench) {
    const vals = (await benchSpecsWithLayout(project, pdk, cell, layout, bench, { signal, pex: a.pexMode ?? "distributed" })).values;
    m.specs = Object.fromEntries(Object.entries(vals).map(([k, x]) => [k, sig(x) as number | null]));
    m.specsFrom = bench.name;
    m.specsPassing = bench.specs!.measurements.filter((s) => {
      const x = vals[s.name];
      return x !== null && x !== undefined && (s.min === undefined || x >= s.min) && (s.max === undefined || x <= s.max);
    }).length;
  } else if (a.simulate && pex && cell.specs?.measurements.length) {
    const engine = cell.sim.engine ?? "ngspice";
    const plan = planRuns(cell, env, { corner: project.corner, engine, transform: (c) => backAnnotate(c, pex) });
    const plots: PlotData[] = [];
    for (const planned of plan.runs) {
      if (signal?.aborted) throw new ToolError("Request cancelled.");
      const r = await runPlannedHeadless(planned, pdk, engine);
      plots.push(...r.plots.map((p) => (planned.run ? { ...p, run: planned.run } : p)));
    }
    const vals = measureByName(cell, env, plots).values;
    m.specs = Object.fromEntries(Object.entries(vals).map(([k, x]) => [k, sig(x) as number | null]));
    m.specsPassing = cell.specs.measurements.filter((s) => {
      const x = vals[s.name];
      return x !== null && x !== undefined && (s.min === undefined || x >= s.min) && (s.max === undefined || x <= s.max);
    }).length;
  }
  return m;
}

// ---------- tools ----------

export const copilotTools: ToolDef[] = [
  defTool("get_layout_constraints", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    return { json: { cell: cell.name, ...constraintsReport(circuit, cell.layoutConstraints ?? [], rt.layout ?? cell.layout, t.pdk) } };
  }),
  defTool("set_layout_constraints", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const action = String(a.action ?? "add");
    let list: LayoutConstraint[] = [...(cell.layoutConstraints ?? [])];
    const given: Record<string, any>[] = Array.isArray(a.constraints) ? a.constraints : [];
    switch (action) {
      case "add":
      case "update":
        if (!given.length) throw new ToolError(`${action} needs constraints.`);
        given.forEach((o, i) => {
          if (action === "update") {
            if (!o.id) throw new ToolError(`update: constraints[${i}] needs the id of the constraint to change. Constraints: ${list.map((c) => c.id).join(", ") || "(none)"}.`);
            const cur = list.find((c) => c.id === o.id);
            if (!cur) throw new ToolError(`update: no constraint "${o.id}". Constraints: ${list.map((c) => c.id).join(", ") || "(none)"}.`);
            list = upsertConstraint(list, parseConstraint({ ...cur, ...(cur.kind === "net" && cur.minWidthNm !== undefined && o.minWidthUm === undefined ? { minWidthUm: cur.minWidthNm / 1000 } : {}), ...o }, list, i));
          } else list = upsertConstraint(list, parseConstraint(o, list, i));
        });
        break;
      case "replace":
        list = [];
        given.forEach((o, i) => (list = upsertConstraint(list, parseConstraint(o, list, i))));
        break;
      case "remove": {
        const ids: string[] = Array.isArray(a.ids) ? a.ids.map(String) : [];
        if (!ids.length) throw new ToolError("remove needs ids.");
        for (const id of ids) {
          if (!list.some((c) => c.id === id)) throw new ToolError(`remove: no constraint "${id}". Constraints: ${list.map((c) => c.id).join(", ") || "(none)"}.`);
          list = removeConstraint(list, id);
        }
        break;
      }
      case "clear":
        list = [];
        break;
      default:
        throw new ToolError("action must be add, update, replace, remove or clear.");
    }
    const problems = validateConstraints(list, circuit).filter((p) => p.severity === "error");
    if (problems.length && !a.force) throw new ToolError(`The constraints do not fit the schematic: ${problems.map((p) => `${p.message} ${p.fix}`).join(" ")} Nothing was changed (force=true stores them anyway).`);
    const next: Cell = list.length ? { ...cell, layoutConstraints: list } : (({ layoutConstraints: _drop, ...rest }) => rest as Cell)(cell);
    t.save(replaceCell(t.project, next));
    const rt = runtimeOf(server, t.key(cell.name));
    const layout = rt.layout ?? cell.layout;
    if (rt.layout) rt.layout = { ...rt.layout, layoutConstraints: list };
    presence(server, cell, [], "constraints");
    return { json: { cell: cell.name, action, saved: true, ...constraintsReport(circuit, list, layout, t.pdk), hint: "Saved on the cell. generate_and_verify_layout draws matched groups as modgens (the symmetric floorplan, the default with a vertical symmetry constraint, mirrors its pairs); patch_layout update_from_schematic or regenerate_device apply them to an existing layout in place." } };
  }),
  defTool("patch_layout", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    if (!Array.isArray(a.ops) || !a.ops.length) throw new ToolError("ops must be a non-empty list of layout operations.");
    const circuit = layoutCircuit(cell, t.env).circuit;
    const env = { pdk: t.pdk };
    const rt = runtimeOf(server, t.key(cell.name));
    const start = workingLayout(server, t, cell);
    const atomic = a.atomic ?? true;
    const childLayout = (name: string): { layout: LayoutCell; source: string } => {
      // A hardened macro of the project (macros/<name>/) is placed as its abstract: outline, keep-out, pins.
      const macro = macroCellsOf(server, t.pdk)[name];
      if (macro) return { layout: macro, source: t.project.cells.find((c) => c.name === name)?.id ?? name };
      const child = cellArg(t.project, name);
      if (child === cell) throw new ToolError(`place_cell: ${cell.name} cannot be placed inside itself. Pick another cell.`);
      const known = runtimeOf(server, t.key(child.name)).layout ?? child.layout;
      if (known) return { layout: known, source: child.id };
      try {
        return { layout: generateLayoutFromCell(layoutCircuit(child, t.env).circuit, { pdk: t.pdk }, child.layoutConstraints?.length ? { layoutConstraints: child.layoutConstraints } : {}), source: child.id };
      } catch (e) {
        throw new ToolError(`place_cell: ${child.name} has no layout and none could be generated: ${(e as Error).message}`);
      }
    };
    const ctx: PatchCtx = { circuit, env, cell, constraints: cell.layoutConstraints, genArgs: a, childLayout };
    const before = verifySummary(circuit, start, env, cell.layoutConstraints);
    const results: OpResult[] = [];
    let L = start;
    let failed: { index: number; error: string } | null = null;
    for (let i = 0; i < a.ops.length; i++) {
      const op = a.ops[i];
      try {
        const r = applyOpChecked(L, op ?? {}, ctx);
        L = r.layout;
        results.push(r.result);
      } catch (e) {
        const msg = (e as Error).message;
        results.push({ op: String(op?.op ?? "?"), ok: false, message: msg });
        if (atomic) {
          failed = { index: i, error: msg };
          break;
        }
      }
    }
    const after = failed ? before : verifySummary(circuit, L, env, ctx.constraints);
    const counts = (v: typeof before) => ({ drc: v.drc.length, lvsClean: v.lvs.clean, lvsVerdict: v.lvs.verdict, lvsIssues: lvsScore(v.lvs), unrouted: v.rats.length, constraintErrors: v.constraintErrors });
    const regressions: string[] = [];
    if (!failed) {
      if (lvsScore(after.lvs) > lvsScore(before.lvs) && !a.allowLvsRegression) regressions.push(`LVS got worse (${before.lvs.verdict}, ${lvsScore(before.lvs)} issues → ${after.lvs.verdict}, ${lvsScore(after.lvs)}): ${after.lvs.summary}`);
      if (after.drc.length > before.drc.length && !a.allowDrcIncrease) regressions.push(`DRC violations rose from ${before.drc.length} to ${after.drc.length}: ${after.drc.slice(0, 4).map((v) => `${v.rule} ${v.layer}: ${v.message}`).join("; ")}`);
    }
    const rolledBack = !!failed || (atomic && regressions.length > 0);
    const base = { cell: cell.name, atomic, ops: results, before: counts(before) };
    if (rolledBack) {
      return {
        json: {
          ...base,
          ok: false,
          committed: false,
          rolledBack: true,
          ...(failed ? { failedOp: failed.index, error: failed.error } : {}),
          ...(regressions.length ? { regressions, after: counts(after), drcAfter: after.drc.slice(0, 8).map((v) => ({ rule: v.rule, layer: v.layer, message: v.message, fix: v.fix, atUm: umBox(v.bbox) })) } : {}),
          fix: failed ? `Op ${failed.index} (${results[failed.index]?.op}) failed; nothing was changed. Correct it and send the whole patch again.` : "Nothing was changed. Fix the ops (or add fix_drc at the end), or pass allowDrcIncrease / allowLvsRegression to keep an intermediate state on purpose.",
        },
      };
    }
    rt.layout = ctx.constraints?.length ? { ...L, layoutConstraints: ctx.constraints } : L;
    const constraintsChanged = JSON.stringify(ctx.constraints ?? []) !== JSON.stringify(cell.layoutConstraints ?? []);
    if (a.save || constraintsChanged) {
      const next: Cell = { ...cell, ...(ctx.constraints?.length ? { layoutConstraints: ctx.constraints } : {}), ...(a.save ? { layout: rt.layout } : {}) };
      t.save(replaceCell(t.project, next));
    }
    presence(server, cell, [], "layout");
    const byNet: Record<string, number> = {};
    for (const r of after.rats) byNet[r.net] = (byNet[r.net] ?? 0) + 1;
    return {
      json: {
        ...base,
        ok: results.every((r) => r.ok) && !regressions.length,
        committed: true,
        rolledBack: false,
        ...(regressions.length ? { regressions } : {}),
        after: counts(after),
        drc: { violations: after.drc.length, first: after.drc.slice(0, 6).map((v) => ({ rule: v.rule, layer: v.layer, message: v.message, fix: v.fix, atUm: umBox(v.bbox) })) },
        lvs: { clean: after.lvs.clean, verdict: after.lvs.verdict, summary: after.lvs.summary },
        unrouted: { connections: after.rats.length, byNet },
        constraints: after.findings.slice(0, 10).map((f) => ({ constraint: f.constraint, severity: f.severity, message: f.message, fix: f.fix })),
        saved: !!a.save,
        ...(constraintsChanged ? { constraintsSaved: ctx.constraints ?? [] } : {}),
        bboxUm: umBox(L.bbox),
        note: a.save ? "Stored as the cell's layout (in a live session with review mode on, it waits for the reviewer)." : "The patched layout is this server's session layout (render_view_svg, inspect_layout_digest, export_design use it); pass save=true to store it in the project.",
      },
    };
  }),
  defTool("inspect_layout_digest", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const L = workingLayout(server, t, cell);
    const drc = runDrc(L);
    const ex = extractLayout(L);
    const pexMode = a.pex === "lumped" || a.pex === "distributed" ? a.pex : a.pex === true ? "lumped" : undefined;
    const currents = a.emIr ? deviceCurrentsOf(rt.op, a.deviceCurrents) : {};
    const digest = describeLayoutDigest(circuit, L, { pdk: t.pdk }, { drc, extraction: ex, ...(cell.layoutConstraints ? { constraints: cell.layoutConstraints } : {}), ...(pexMode ? { pex: pexMode } : {}), ...(a.includeLde !== undefined ? { includeLde: !!a.includeLde } : {}), ...(Object.keys(currents).length ? { deviceCurrents: currents } : {}), ...(a.topN ? { topN: Number(a.topN) } : {}) });
    const out: Record<string, unknown> = { ...digest };
    if (a.emIr && !Object.keys(currents).length) out.emIrNote = "No device currents: run run_sim with op=true first (or pass deviceCurrents in A by device).";
    const wantsCrop = a.violationIndex !== undefined || a.net || a.device || a.bboxUm;
    let svg: string | undefined;
    if (a.render || wantsCrop) {
      let focus: Box | null = null;
      if (a.violationIndex !== undefined) {
        const v = drc[Number(a.violationIndex)];
        if (!v) throw new ToolError(`violationIndex must be 0..${drc.length - 1} (the cell has ${drc.length} DRC violations).`);
        focus = digestFocus(L, { violation: v });
        out.focus = { violation: { index: Number(a.violationIndex), rule: v.rule, layer: v.layer, message: v.message, fix: v.fix, atUm: umBox(v.bbox) } };
      } else if (a.bboxUm) {
        focus = boxArg(a.bboxUm, "bboxUm");
        out.focus = { boxUm: umBox(focus) };
      } else if (wantsCrop) {
        focus = digestFocus(L, { ...(a.net ? { net: String(a.net) } : {}), ...(a.device ? { device: String(a.device) } : {}) }, ex);
        if (!focus) throw new ToolError(`Nothing to focus on: ${a.net ? `net ${a.net} has no shapes` : a.device ? `no device or sub-cell ${a.device}` : "empty box"}.`);
        out.focus = { ...(a.net ? { net: a.net } : {}), ...(a.device ? { device: a.device } : {}), boxUm: umBox(focus) };
      }
      const width = a.width !== undefined ? num(a.width, "width") : 640;
      svg = renderLayoutSvg(L, { drc, theme: a.theme, width, ...(focus ? { focusBox: focus, marginUm: a.marginUm !== undefined ? num(a.marginUm, "marginUm") : Math.max(1, ((focus.x2 - focus.x1 + focus.y2 - focus.y1) / 2000) * 0.6) } : {}), ...(a.net ? { highlightNets: [String(a.net)] } : {}), ...(a.ratsnest ? { ratsnest: computeRatsnest(L, ex) } : {}) });
      out.svgBytes = svg.length;
    }
    const as = a.as ?? "image";
    return {
      json: out,
      ...(svg ? (as === "text" ? { text: svg } : { images: [{ data: Buffer.from(svg).toString("base64"), mimeType: "image/svg+xml" }] }) : {}),
    };
  }),
  defTool("layout_experiment", async (server, a, signal) => {
    const em = server.experiments;
    const action = String(a.action ?? "");
    const live = server.store.read();
    // A session layout older than a saved one changed outside the session is not forked or compared.
    target(server, {});
    const cellName = cellArg(live, a.cell).name;
    switch (action) {
      case "fork": {
        if (!a.name) throw new ToolError("fork needs a name.");
        const src = a.from ? em.get(a.from).project : live;
        const e = em.fork(a.name, src, a.note, a.from ?? "live");
        const ecell = cellArg(e.project, cellName);
        const env: Env = { pdk: pdkOf(e.project.pdk.id), project: e.project };
        const circuit = layoutCircuit(ecell, env).circuit;
        // Start from the source's working layout, or generate one with the options asked for.
        const srcRt = server.runtime.get(`${a.from ?? "live"}:${cellName}`);
        const regenerate = a.floorplan !== undefined || a.matchPairs !== undefined || a.guardRings !== undefined || a.addDummies !== undefined || a.pinEdges !== undefined || a.regenerate;
        const generated = regenerate || !(srcRt?.layout ?? ecell.layout);
        const genOpts = generateOptionsFromArgs(circuit, ecell, a);
        const layout = generated ? generateLayoutFromCell(circuit, { pdk: env.pdk }, genOpts) : (srcRt?.layout ?? ecell.layout)!;
        em.update(e.name, replaceCell(e.project, { ...ecell, layout }));
        runtimeOf(server, `${e.name}:${cellName}`).layout = layout;
        if (srcRt?.op) runtimeOf(server, `${e.name}:${cellName}`).op = srcRt.op;
        const drc = runDrc(layout);
        const lvs = runLvs(circuit, layout, { pdk: env.pdk });
        return { json: { forked: e.name, parent: e.parent, cell: cellName, generated: !!regenerate, floorplan: generated ? floorplanOf(genOpts) : "as the source", layout: { widthUm: (layout.bbox.x2 - layout.bbox.x1) / 1000, heightUm: (layout.bbox.y2 - layout.bbox.y1) / 1000, devices: layout.devices.length }, drc: drc.length, lvs: lvs.verdict, hint: `Edit it with patch_layout experiment:"${e.name}", then layout_experiment compare and promote.` } };
      }
      case "compare": {
        const names: string[] = Array.isArray(a.names) && a.names.length ? a.names.map(String) : em.list().map((x) => x.name);
        if (!names.length) throw new ToolError("No layout experiments: fork one first.");
        const variants: LayoutVariantMetrics[] = [];
        const liveRt = server.runtime.get(`live:${cellName}`);
        const liveCell = cellArg(live, cellName);
        const liveLayout = liveRt?.layout ?? liveCell.layout;
        if (liveLayout && a.includeLive !== false) variants.push(await variantMetrics("live", live, cellName, liveLayout, a, liveRt?.op, signal));
        for (const n of names) {
          const e = em.get(n);
          const rt = server.runtime.get(`${n}:${cellName}`);
          const layout = rt?.layout ?? cellArg(e.project, cellName).layout;
          if (!layout) throw new ToolError(`Experiment ${n} has no layout of ${cellName}: fork it with a floorplan or run generate_and_verify_layout experiment:"${n}".`);
          variants.push(await variantMetrics(n, e.project, cellName, layout, a, rt?.op ?? liveRt?.op, signal));
        }
        const ranking = rankLayoutVariants(variants);
        // simulate asked, and nothing to judge the layouts by: say why instead of ranking without it.
        const simNote = a.simulate && !variants.some((v) => v.specs) ? (a.pex === false ? "simulate needs the extraction: leave pex on." : (specBenchOf(live, liveCell).none ?? "No variant could be measured: run generate_and_verify_layout with simulate on one to see why.")) : undefined;
        return { json: { cell: cellName, ...ranking, ...(simNote ? { simulateNote: simNote } : {}), hint: ranking.winner && ranking.winner !== "live" ? `Promote it with layout_experiment action=promote name=${ranking.winner}.` : "The live layout is best; drop the experiments." } };
      }
      case "promote": {
        if (!a.name) throw new ToolError("promote needs a name.");
        const e = em.get(a.name);
        const rt = server.runtime.get(`${a.name}:${cellName}`);
        const ecell = cellArg(e.project, cellName);
        const layout = rt?.layout ?? ecell.layout;
        if (!layout) throw new ToolError(`Experiment ${a.name} has no layout of ${cellName}.`);
        const liveCell = cellArg(live, cellName);
        // Only the layout and its constraints move over: the live schematic stays as it is.
        const next: Cell = { ...liveCell, layout, ...(ecell.layoutConstraints?.length ? { layoutConstraints: ecell.layoutConstraints } : {}) };
        const written = replaceCell(live, next);
        server.store.write(written);
        // The session's own save, not a change from outside it (dropStaleLayouts).
        for (const c of written.cells) (server.savedLayouts ??= new Map()).set(`live:${c.name}`, { id: c.id, layout: c.layout });
        runtimeOf(server, `live:${cellName}`).layout = layout;
        const env: Env = { pdk: pdkOf(live.pdk.id), project: live };
        const lvs = runLvs(layoutCircuit(liveCell, env).circuit, layout, { pdk: env.pdk });
        return { json: { promoted: a.name, cell: cellName, saved: true, store: server.store.kind, lvs: { clean: lvs.clean, verdict: lvs.verdict, summary: lvs.summary }, note: lvs.clean ? "The experiment's layout is now the live cell's layout." : "Promoted, but LVS against the live schematic is not clean (the schematics differ): run patch_layout update_from_schematic." } };
      }
      case "list":
        return { json: { experiments: em.list().map((x) => ({ ...x, layout: !!(server.runtime.get(`${x.name}:${cellName}`)?.layout ?? cellArg(em.get(x.name).project, cellName).layout) })) } };
      case "drop":
        if (!a.name) throw new ToolError("drop needs a name.");
        for (const k of [...server.runtime.keys()]) if (k.startsWith(`${a.name}:`)) server.runtime.delete(k);
        for (const k of [...(server.savedLayouts?.keys() ?? [])]) if (k.startsWith(`${a.name}:`)) server.savedLayouts!.delete(k);
        return { json: { dropped: em.drop(a.name) } };
      default:
        throw new ToolError("action must be fork, compare, promote, list or drop.");
    }
  }),
];

