// Schematic cell -> PDK-agnostic circuit for the netlister, including:
// - hierarchical blocks (schematic, behavioral Verilog, and extracted/PEX SPICE views)
// - design variables (.param), parameter expressions, and parameterized block instances
// - buses (DATA[7:0], A[3:0],B[1:0], 4*VDD) and iterated instances (Xbuf<3:0>, M1<3:0>)
// - explicit power/ground block pins vs. global supplies
// - external SPICE .subckt library instances and hierarchical probe nets

import { expandBusExpr, parseIteratedName, sliceBusForInstance, spiceNetName } from "../bus.ts";
import { evalExpr } from "../expr.ts";
import { snapToParamStep } from "../device-offer.ts";
import { trnoiseFromDensity } from "../pole-zero.ts";
import type {
  BlockInstance,
  Circuit,
  InductorCoupling,
  DeviceInstance,
  Instance,
  PassiveInstance,
  PortInstance,
  SourceInstance,
  Subcircuit,
  Value,
} from "../netlist.ts";
import { evalParamExpr, parseSpiceSubckts, resolveDesignVars } from "../subckt.ts";
import { compileVerilogSubckt, parseVerilog } from "../verilog.ts";
import { toAnalyses } from "./analyses.ts";
import { connectivity, type Connectivity } from "./connectivity.ts";
import { dbmToPeakVoltage } from "../rf.ts";
import { sparamPorts, sparamSubckt } from "./sparam.ts";
import { resolveBlockView } from "./cell-views.ts";
import { cellPorts, DEFAULT_VERILOG, PASSIVE_DEFAULT, sparamLayout, supplyNetName, type Env } from "./symbols.ts";
import { isControlled, isElectrical, isSource, type Cell, type Part, type Volt } from "./types.ts";

const value = (v: Volt): Value => v;

/** Evaluates merged design variables for a cell (project params -> cell params -> optional overrides). */
export function cellDesignVars(
  cell: Cell,
  env: Env,
  overrides?: Record<string, string>,
): { values: Record<string, number>; errors: Record<string, string> } {
  const merged: Record<string, string> = {
    ...(env.project.params ?? {}),
    ...(cell.params ?? {}),
    ...(overrides ?? {}),
  };
  return resolveDesignVars(merged, evalExpr);
}

/**
 * Where a design variable is read in `cell` and the cells it places: device parameter and value
 * expressions, block parameters, other variables' expressions, source fields and the analysis
 * and spec settings ("M1.w", "var lp", "sim"). Empty when nothing reads it, so tuning it would
 * change nothing.
 */
export function designVarReferences(cell: Cell, env: Env, name: string): string[] {
  const re = new RegExp(`(^|[^A-Za-z0-9_.])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9_]|$)`, "i");
  const hits: string[] = [];
  let cells: Cell[];
  try {
    cells = [cell, ...usedCells(cell, env)];
  } catch {
    cells = [cell];
  }
  const vars = { ...(env.project.params ?? {}), ...Object.assign({}, ...cells.map((c) => c.params ?? {})) } as Record<string, string>;
  for (const [k, v] of Object.entries(vars)) if (k.toLowerCase() !== name.toLowerCase() && re.test(String(v))) hits.push(`var ${k}`);
  const skip = new Set(["id", "name", "kind", "device", "net", "label", "text", "file", "supply", "dir", "x", "y", "rot", "mirror"]);
  const scan = (o: unknown, where: string, key = ""): boolean => {
    if (typeof o === "string") return !skip.has(key) && re.test(o);
    if (Array.isArray(o)) return o.some((x) => scan(x, where, key));
    if (o && typeof o === "object") return Object.entries(o).some(([k, v]) => scan(v, where, k));
    return false;
  };
  for (const c of cells) {
    for (const p of c.parts) {
      for (const [k, e] of Object.entries(p.paramExprs ?? {})) if (re.test(e)) hits.push(`${p.name}.${k}`);
      if (p.valueExpr && re.test(p.valueExpr)) hits.push(`${p.name}.value`);
      if (p.dcExpr && re.test(p.dcExpr)) hits.push(`${p.name}.dc`);
      for (const [k, e] of Object.entries(p.blockParams ?? {})) if (re.test(String(e))) hits.push(`${p.name}.${k}`);
      const { paramExprs: _a, valueExpr: _b, blockParams: _c, params: _d, dcExpr: _e, ...rest } = p as Part & Record<string, unknown>;
      if (scan(rest, p.name)) hits.push(p.name);
    }
    if (c === cell && (scan(c.sim, "sim") || scan(c.specs, "specs"))) hits.push(scan(c.sim, "sim") ? "sim" : "specs");
  }
  return [...new Set(hits)];
}

/** The cell's own voltage source between `net` and ground, if it has one (its instance id). */
function ownSupplySource(instances: readonly Circuit["instances"][number][], net: string): string | undefined {
  const n = net.toLowerCase();
  const hit = instances.find((i) => "source" in i && i.source === "voltage" && !i.id.startsWith("supply_") && ((i.conn.p?.toLowerCase() === n && i.conn.n === "0") || (i.conn.n?.toLowerCase() === n && i.conn.p === "0")));
  return hit?.id;
}

/** Cells used (directly or indirectly) by `cell`, deepest first. Throws on a loop. */
export function usedCells(cell: Cell, env: Env, trail: string[] = []): Cell[] {
  if (trail.includes(cell.id)) throw new Error(`Block "${cell.name}" contains itself.`);
  const out: Cell[] = [];
  for (const part of cell.parts) {
    if (part.kind !== "block") continue;
    const child = env.project.cells.find((c) => c.id === part.cell);
    if (!child) throw new Error(`${part.name} refers to a block that no longer exists.`);
    // Alternate views (behavioral / extracted) do not recurse into schematic children; a cell
    // without a schematic netlists its default view.
    const view = resolveBlockView(child, part.view);
    if (!view) {
      for (const c of [...usedCells(child, env, [...trail, cell.id]), child]) if (!out.includes(c)) out.push(c);
    } else if (!out.includes(child)) {
      out.push(child);
    }
  }
  return out;
}

/** The subcircuit a cell becomes when another cell places it as a block (`cell_<name>`). */
export const baseSubcktName = (cell: Pick<Cell, "name">) => `cell_${cell.name.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`;

/** Expands a cell's port list (including bus pins like `d[3:0]`) into scalar SPICE port names. */
function expandedCellPorts(cell: Cell): { portName: string; bits: string[]; spicePorts: string[] }[] {
  return cellPorts(cell).map((p) => {
    const bits = expandBusExpr(p.name);
    const list = bits.length ? bits : [p.name];
    return { portName: p.name, bits: list, spicePorts: list.map(spiceNetName) };
  });
}

/** A cell's pins as the netlist's net names: buses expanded, names as `spiceNetName` writes them (`d[1:0]` → `d_1`, `d_0`). */
export function cellSpicePorts(cell: Cell): string[] {
  return [...new Set(expandedCellPorts(cell).flatMap((p) => p.spicePorts))];
}

interface BuildCtx {
  env: Env;
  subcircuits: Subcircuit[];
  subcktByKey: Map<string, string>;
  rawSubckts: string[];
  rawAdded: Set<string>;
  supplies: Set<string>;
}

/** Resolves a part's device params by applying paramExprs over the active design variable table. */
function resolveDeviceParams(part: Part, vars: Record<string, number>, env: Env): Record<string, number> | undefined {
  const dev = env.pdk.devices.find((d) => d.id === part.device);
  // Sizes go to the simulator on the package's step (the manufacturing grid the layout is drawn
  // on), so the netlist, the tapeout netlist and the drawn layout agree.
  const onStep = (o: Record<string, number> | undefined) => {
    if (!o || !dev) return o;
    let out: Record<string, number> | undefined;
    for (const [k, v] of Object.entries(o)) {
      const s = snapToParamStep(dev.params[k], v);
      if (s !== v) (out ??= { ...o })[k] = s;
    }
    return out ?? o;
  };
  const exprs = part.paramExprs;
  if (!exprs || Object.keys(exprs).length === 0) return onStep(part.params);
  const out: Record<string, number> = { ...(part.params ?? {}) };
  for (const [k, expr] of Object.entries(exprs)) {
    const trimmed = expr.trim();
    if (!trimmed) continue;
    try {
      const v = evalParamExpr(trimmed, vars, evalExpr);
      if (!Number.isFinite(v)) throw new Error("result is not finite");
      out[k] = v;
    } catch (e) {
      throw new Error(`${part.name}.${k} expression "${trimmed}": ${(e as Error).message}`);
    }
  }
  // Ensure any default params stay intact
  if (dev) {
    for (const [k, def] of Object.entries(dev.params)) {
      if (!(k in out) && part.params?.[k] !== undefined) out[k] = part.params[k];
      void def;
    }
  }
  return onStep(out);
}

/** Registers global supplies used inside a cell, skipping supplies overridden by explicit power pins or localSupply. */
function collectCellSupplies(cell: Cell, env: Env, supplies: Set<string>) {
  const explicitPowerNames = new Set(
    cell.parts.filter((p) => p.kind === "pin" && p.dir === "power" && p.name).map((p) => p.name.toLowerCase()),
  );
  for (const p of cell.parts) {
    if (p.kind !== "vdd" || p.localSupply) continue;
    const key = !p.supply || p.supply === "default" ? env.pdk.defaultSupply : p.supply;
    const netName = supplyNetName(key, env.pdk).toLowerCase();
    if (!explicitPowerNames.has(netName)) supplies.add(key);
  }
}

/** Ensures a child block variant (schematic + params, or behavioral/extracted view) is registered and returns its subckt name. */
function ensureBlockSubckt(
  child: Cell,
  viewId: string | undefined,
  paramOverrides: Record<string, string> | undefined,
  parentVars: Record<string, number>,
  ctx: BuildCtx,
  trail: string[],
): { subcktName: string; spicePortOrder: string[] } {
  const { env } = ctx;
  const ports = expandedCellPorts(child);
  const defaultSpicePorts = ports.flatMap((p) => p.spicePorts);

  // Alternate view (behavioral Verilog or extracted/SPICE .subckt); a cell without a schematic
  // (behavioural- or SPICE-only) uses its default view rather than an empty subcircuit.
  const view = resolveBlockView(child, viewId);
  if (view) {
    const key = `view:${child.id}:${view.id}`;
    if (view.kind === "behavioral") {
      const name = `${baseSubcktName(child)}_${view.id.replace(/[^a-z0-9_]+/gi, "_")}`.toLowerCase();
      if (!ctx.rawAdded.has(key)) {
        ctx.rawAdded.add(key);
        const parsed = parseVerilog(view.code);
        const vdd = env.pdk.supplies[env.pdk.defaultSupply].nominal;
        const lines = compileVerilogSubckt(parsed, name, vdd);
        ctx.rawSubckts.push(lines.join("\n"));
      }
      const parsed = parseVerilog(view.code);
      return { subcktName: name, spicePortOrder: parsed.ports.map((p) => spiceNetName(p.name)) };
    }
    // Extracted / PEX / custom SPICE view
    const parsedList = parseSpiceSubckts(view.code);
    if (parsedList.length === 0) throw new Error(`View "${view.name}" on "${child.name}" has no .subckt definition.`);
    const chosen = (view.subckt ? parsedList.find((s) => s.name.toLowerCase() === view.subckt!.toLowerCase()) : null) ?? parsedList[0];
    if (!ctx.rawAdded.has(key)) {
      ctx.rawAdded.add(key);
      ctx.rawSubckts.push(view.code.trim());
    }
    // Ports named as the netlister names the cell's pins (`d[0]` and an extraction's `d_0_` as `d_0`).
    const spicePortOrder = chosen.ports.map((p) => spiceNetName(p));
    const clash = chosen.ports.find((p, i) => spicePortOrder.indexOf(spicePortOrder[i]) !== i);
    if (clash) throw new Error(`View "${view.name}" on "${child.name}": ports ${chosen.ports.filter((q) => spiceNetName(q) === spiceNetName(clash)).join(" and ")} are one net name in the netlist. Rename one of them in the view's .subckt line.`);
    // A supply the netlist uses as a node of its own and not as a port is the global rail (an
    // extraction keeps the schematic's VDD symbols as the global net), so it needs its source.
    const nodes = new Set(view.code.split("\n").filter((l) => !/^\s*[.*]/.test(l)).flatMap((l) => l.toLowerCase().split(/\s+/)));
    for (const supply of Object.keys(env.pdk.supplies)) {
      const net = supplyNetName(supply, env.pdk).toLowerCase();
      if (!spicePortOrder.includes(net) && nodes.has(net)) ctx.supplies.add(supply);
    }
    return { subcktName: chosen.name, spicePortOrder };
  }

  // Schematic view: resolve parameters (project -> child defaults -> evaluated parent overrides)
  const resolvedOverrides: Record<string, string> = {};
  if (paramOverrides) {
    for (const [k, expr] of Object.entries(paramOverrides)) {
      const trimmed = expr.trim();
      if (!trimmed) continue;
      try {
        const v = evalParamExpr(trimmed, parentVars, evalExpr);
        resolvedOverrides[k] = Number.isFinite(v) ? String(v) : trimmed;
      } catch {
        resolvedOverrides[k] = trimmed;
      }
    }
  }
  const paramSig = Object.keys(resolvedOverrides)
    .sort()
    .map((k) => `${k}=${resolvedOverrides[k]}`)
    .join(",");
  const cacheKey = `sch:${child.id}:${paramSig}`;
  const existing = ctx.subcktByKey.get(cacheKey);
  if (existing) return { subcktName: existing, spicePortOrder: defaultSpicePorts };

  if (trail.includes(child.id)) throw new Error(`Block "${child.name}" contains itself.`);
  const suffix = paramSig ? `_p${ctx.subcktByKey.size + 1}` : "";
  const name = `${baseSubcktName(child)}${suffix}`;
  ctx.subcktByKey.set(cacheKey, name);

  const childConn = connectivity(child, env);
  const { values: childVars, errors } = cellDesignVars(child, env, resolvedOverrides);
  const firstErr = Object.values(errors)[0];
  if (firstErr) throw new Error(`${child.name}: ${firstErr}`);
  collectCellSupplies(child, env, ctx.supplies);

  const childInstances = buildInstances(child, childConn, childVars, false, ctx, [...trail, child.id]) as Subcircuit["instances"];
  const childCouplings = cellCouplings(child);
  const childOffChip = cellScope(child).offChip;
  ctx.subcircuits.push({
    name,
    ports: defaultSpicePorts,
    instances: childInstances,
    ...(childCouplings.length ? { couplings: childCouplings } : {}),
    ...(childOffChip?.length ? { offChip: childOffChip } : {}),
  });
  return { subcktName: name, spicePortOrder: defaultSpicePorts };
}

function buildInstances(
  cell: Cell,
  conn: Connectivity,
  vars: Record<string, number>,
  withSources: boolean,
  ctx: BuildCtx,
  trail: string[],
): Instance[] {
  const { env } = ctx;
  const rawNetOf = (partId: string, pin: string) => conn.byPin.get(`${partId}.${pin}`)?.name ?? `nc_${partId}_${pin}`;
  const scalarNetOf = (partId: string, pin: string) => spiceNetName(rawNetOf(partId, pin));
  const out: Instance[] = [];

  for (const part of cell.parts) {
    const iter = parseIteratedName(part.name);
    const instId = (k: number) => (iter.count === 1 ? part.name : `${iter.base}_${iter.indices[k]}`);

    if (part.kind === "device") {
      const dev = env.pdk.devices.find((d) => d.id === part.device);
      if (!dev) throw new Error(`${part.name} uses a device that ${env.pdk.manifest.name} does not have.`);
      const params = resolveDeviceParams(part, vars, env);
      const pinSlices: Record<string, string[]> = {};
      for (const pin of dev.pins) {
        pinSlices[pin.name] = sliceBusForInstance(rawNetOf(part.id, pin.name), iter.count, 1, `${part.name}.${pin.name}`).map(spiceNetName);
      }
      for (let k = 0; k < iter.count; k++) {
        const inst: DeviceInstance = { id: instId(k), device: dev.id, conn: {}, params };
        for (const pin of dev.pins) inst.conn[pin.name] = pinSlices[pin.name][k];
        out.push(inst);
      }
    } else if (isSource(part.kind) && withSources) {
      const w = part.wave ?? { type: "dc", v: 0 };
      // A DC level written as a design-variable expression ("vcm"): evaluated like a passive's value.
      let dcLevel: Value | undefined;
      if (w.type === "dc" && part.dcExpr?.trim()) {
        try {
          dcLevel = evalParamExpr(part.dcExpr, vars, evalExpr);
        } catch (e) {
          throw new Error(`${part.name} DC expression "${part.dcExpr}": ${(e as Error).message}`);
        }
      }
      const pNets = sliceBusForInstance(rawNetOf(part.id, "p"), iter.count, 1, `${part.name}.p`).map(spiceNetName);
      const nNets = sliceBusForInstance(rawNetOf(part.id, "n"), iter.count, 1, `${part.name}.n`).map(spiceNetName);
      for (let k = 0; k < iter.count; k++) {
        const inst: SourceInstance = { id: instId(k), source: part.kind === "isource" ? "current" : "voltage", conn: { p: pNets[k], n: nNets[k] } };
        if (w.type === "dc") inst.dc = dcLevel ?? value(w.v);
        else if (w.type === "pulse") inst.pulse = { v1: value(w.v1), v2: value(w.v2), delay: w.delay, rise: w.rise, fall: w.fall, width: w.width, period: w.period };
        else if (w.type === "sine") inst.sine = { offset: value(w.offset), amplitude: w.amplitude, freq: w.freq, delay: w.delay, damping: w.damping, phase: w.phase };
        else inst.pwl = w.points;
        if (part.ac && part.ac.mag !== 0) inst.ac = { mag: part.ac.mag, phase: part.ac.phase };
        out.push(inst);
      }
    } else if (part.kind === "res" || part.kind === "cap" || part.kind === "ind") {
      let val = part.value ?? PASSIVE_DEFAULT[part.kind];
      if (part.valueExpr?.trim()) {
        try {
          val = evalParamExpr(part.valueExpr, vars, evalExpr);
        } catch (e) {
          throw new Error(`${part.name} value expression "${part.valueExpr}": ${(e as Error).message}`);
        }
      }
      const pNets = sliceBusForInstance(rawNetOf(part.id, "p"), iter.count, 1, `${part.name}.p`).map(spiceNetName);
      const nNets = sliceBusForInstance(rawNetOf(part.id, "n"), iter.count, 1, `${part.name}.n`).map(spiceNetName);
      for (let k = 0; k < iter.count; k++) {
        const inst: PassiveInstance = {
          id: instId(k),
          passive: part.kind === "res" ? "r" : part.kind === "cap" ? "c" : "l",
          conn: { p: pNets[k], n: nNets[k] },
          value: val,
        };
        out.push(inst);
      }
    } else if (isControlled(part.kind)) {
      out.push({
        id: part.name,
        controlled: part.kind as "vcvs" | "vccs" | "ccvs" | "cccs",
        conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n"), cp: scalarNetOf(part.id, "cp"), cn: scalarNetOf(part.id, "cn") },
        gain: part.gain ?? 1,
      });
    } else if (part.kind === "bsource") {
      out.push({
        id: part.name,
        behavioral: part.behavKind ?? "voltage",
        conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n") },
        expr: part.expr ?? "0",
      });
    } else if (part.kind === "vswitch") {
      out.push({
        id: part.name,
        switch: true,
        conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n"), cp: scalarNetOf(part.id, "cp"), cn: scalarNetOf(part.id, "cn") },
        vt: part.vt ?? 0.9,
        vh: part.vh ?? 0.05,
        ron: part.ron ?? 10,
        roff: part.roff ?? 1e9,
      });
    } else if (part.kind === "iprobe") {
      out.push({ id: part.name, probe: true, conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n") } });
    } else if (part.kind === "port" && withSources) {
      const w = part.wave ?? { type: "dc", v: 0 };
      const inst: PortInstance = {
        id: part.name,
        port: part.portNum ?? 1,
        z0: part.z0 ?? 50,
        conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n") },
      };
      if (part.gamma) {
        // A load-pull / source-pull impedance given as a reflection against z0: Z = z0 (1 + Γ) / (1 − Γ).
        const { mag, angleDeg } = part.gamma;
        if (!(mag >= 0 && mag < 1)) throw new Error(`${part.name}: the port's |Γ| must be from 0 to just below 1.`);
        const gr = mag * Math.cos((angleDeg * Math.PI) / 180);
        const gi = mag * Math.sin((angleDeg * Math.PI) / 180);
        const d = (1 - gr) ** 2 + gi * gi;
        inst.z0 = (inst.z0 * (1 - gr * gr - gi * gi)) / d;
        inst.x0 = ((part.z0 ?? 50) * 2 * gi) / d;
      } else if (part.x0) inst.x0 = part.x0;
      if (inst.x0) inst.xFreq = part.freq;
      if (part.powerDbm !== undefined) {
        // RF power: a sine of the open-circuit voltage that delivers powerDbm into a matched Z0, riding on the DC bias.
        const bias = w.type === "dc" ? value(w.v) : 0;
        inst.dc = bias;
        inst.sine = { offset: bias, amplitude: dbmToPeakVoltage(part.powerDbm, inst.z0), freq: part.freq ?? 0, delay: 0, damping: 0, phase: part.phase ?? 0 };
        if (part.power2Dbm !== undefined) inst.tone2 = { amplitude: dbmToPeakVoltage(part.power2Dbm, inst.z0), freq: part.freq2 ?? 0, phase: 0 };
      } else if (w.type === "dc") inst.dc = value(w.v);
      else if (w.type === "pulse") inst.pulse = { v1: value(w.v1), v2: value(w.v2), delay: w.delay, rise: w.rise, fall: w.fall, width: w.width, period: w.period };
      else if (w.type === "sine") inst.sine = { offset: value(w.offset), amplitude: w.amplitude, freq: w.freq, delay: w.delay, damping: w.damping, phase: w.phase };
      else inst.pwl = w.points;
      if (part.ac && part.ac.mag !== 0) inst.ac = { mag: part.ac.mag, phase: part.ac.phase };
      out.push(inst);
    } else if (part.kind === "sparam") {
      const model = sparamSubckt(part);
      const key = `sparam:${model.subcktName}`;
      if (!ctx.rawAdded.has(key)) {
        ctx.rawAdded.add(key);
        ctx.rawSubckts.push(`* Touchstone ${part.touchstoneName ?? "S-parameter block"} (${sparamPorts(part)} ports)\n${model.subckt.trim()}`);
      }
      const nets = sparamLayout(part).pins.map((p) => scalarNetOf(part.id, p.name));
      out.push({ id: part.name, block: model.subcktName, nets, touchstone: part.touchstoneName ?? "" });
    } else if (part.kind === "opamp") {
      out.push({
        id: part.name,
        opamp: true,
        conn: { inp: scalarNetOf(part.id, "inp"), inn: scalarNetOf(part.id, "inn"), out: scalarNetOf(part.id, "out") },
        gain: part.gain ?? 1e5,
        gbw: part.gbw ?? 100e6,
        ...(part.vhigh !== undefined ? { vhigh: value(part.vhigh) } : {}),
        ...(part.vlow !== undefined ? { vlow: value(part.vlow) } : {}),
      });
    } else if (part.kind === "tline") {
      out.push({
        id: part.name,
        tline: true,
        conn: { p1: scalarNetOf(part.id, "p1"), n1: scalarNetOf(part.id, "n1"), p2: scalarNetOf(part.id, "p2"), n2: scalarNetOf(part.id, "n2") },
        z0: part.z0 ?? 50,
        td: part.td ?? 1e-9,
      });
    } else if (part.kind === "balun") {
      out.push({
        id: part.name,
        balun: true,
        conn: { p: scalarNetOf(part.id, "p"), n: scalarNetOf(part.id, "n"), dp: scalarNetOf(part.id, "dp"), dn: scalarNetOf(part.id, "dn") },
        ratio: part.ratio ?? 1,
      });
    } else if (part.kind === "verilog") {
      const code = part.verilog ?? DEFAULT_VERILOG;
      const parsed = parseVerilog(code);
      const vconn: Record<string, string> = {};
      for (const p of parsed.ports) vconn[p.name] = scalarNetOf(part.id, p.name);
      out.push({
        id: part.name,
        verilog: code,
        conn: vconn,
        vdd: part.vdd !== undefined ? value(part.vdd) : { supply: "default" },
      });
    } else if (part.kind === "extsubckt") {
      const lib = env.project.libraries?.find((l) => l.id === part.subcktId);
      if (!lib) throw new Error(`${part.name} refers to an external subcircuit that is no longer in the project library.`);
      const key = `lib:${lib.id}`;
      if (!ctx.rawAdded.has(key)) {
        ctx.rawAdded.add(key);
        ctx.rawSubckts.push(lib.raw.trim());
      }
      const pinSlices: string[][] = lib.ports.map((port) =>
        sliceBusForInstance(rawNetOf(part.id, port), iter.count, 1, `${part.name}.${port}`).map(spiceNetName),
      );
      const resolvedParams: Record<string, number | string> = {};
      for (const [k, expr] of Object.entries(part.blockParams ?? {})) {
        if (!expr.trim()) continue;
        try {
          const v = evalParamExpr(expr, vars, evalExpr);
          resolvedParams[k] = Number.isFinite(v) ? v : expr;
        } catch {
          resolvedParams[k] = expr;
        }
      }
      for (let k = 0; k < iter.count; k++) {
        out.push({
          id: instId(k),
          block: lib.name,
          nets: pinSlices.map((s) => s[k]),
          ...(Object.keys(resolvedParams).length ? { params: resolvedParams } : {}),
        });
      }
    } else if (part.kind === "block") {
      const child = env.project.cells.find((c) => c.id === part.cell);
      if (!child) throw new Error(`${part.name} refers to a block that no longer exists.`);
      const { subcktName, spicePortOrder } = ensureBlockSubckt(child, part.view, part.blockParams, vars, ctx, trail);
      const ports = expandedCellPorts(child);
      // Map each cell port (possibly a bus) into scalar slices per iteration.
      const bySpicePort = new Map<string, string[]>();
      for (const p of ports) {
        const sliced = sliceBusForInstance(rawNetOf(part.id, p.portName), iter.count, p.spicePorts.length, `${part.name}.${p.portName}`).map(spiceNetName);
        for (let b = 0; b < p.spicePorts.length; b++) {
          const perIter: string[] = [];
          for (let k = 0; k < iter.count; k++) perIter.push(sliced[k * p.spicePorts.length + b]);
          bySpicePort.set(p.spicePorts[b], perIter);
        }
      }
      // For alternate views (behavioral / extracted), match port order by name when possible, else positional.
      const defaultOrder = ports.flatMap((p) => p.spicePorts);
      const named = spicePortOrder.every((sp) => bySpicePort.has(sp));
      // A view with every pin of the cell and more ports (an extraction brings out its supplies and
      // the internal nets its own test bench probed) is matched by name too: a supply port goes to
      // the supply's net, ground to ground, and an internal net to a node of this instance alone.
      const superset = !named && defaultOrder.every((sp) => spicePortOrder.includes(sp));
      // In pin order only when no port is named after a pin: a view that names some pins and not
      // others would be wired wrongly by position.
      const positional = !named && !superset && spicePortOrder.length === defaultOrder.length && !spicePortOrder.some((sp) => bySpicePort.has(sp));
      if (!named && !superset && !positional) {
        const missing = defaultOrder.filter((sp) => !spicePortOrder.includes(sp));
        throw new Error(`${part.name}: the ${part.view ?? "default"} view of "${child.name}" has ${spicePortOrder.length} ports (${spicePortOrder.join(" ")}) and no port named ${missing.join(", ")}. Name its ports after the cell's pins, or pick another view for ${part.name}.`);
      }
      // A power pin of this cell named as a supply is this cell's own rail, not the global one.
      const ownPower = new Set(cell.parts.filter((p) => p.kind === "pin" && p.dir === "power" && p.name).map((p) => spiceNetName(p.name)));
      const extraNet = (sp: string, k: number): string => {
        // Ground and the substrate (Magic's VSUBS, a standard cell's VNB) go to ground; a supply
        // port by another name (a standard cell's VPWR) to the default supply.
        if (/^(0|gnd|vss|vgnd|vnb|vsubs|sub|substrate|agnd|dgnd|vssa|vssd)$/.test(sp)) return "0";
        const supply = Object.keys(env.pdk.supplies).find((key) => supplyNetName(key, env.pdk).toLowerCase() === sp) ?? (/^(vdd|vcc|vpwr|vpb|avdd|dvdd|vdda|vddd|vccd)$/.test(sp) ? env.pdk.defaultSupply : undefined);
        if (supply) {
          const rail = supplyNetName(supply, env.pdk).toLowerCase();
          if (!ownPower.has(rail)) ctx.supplies.add(supply);
          return rail;
        }
        return spiceNetName(`${instId(k)}_${sp}`);
      };
      for (let k = 0; k < iter.count; k++) {
        const nets = named || superset
          ? spicePortOrder.map((sp) => bySpicePort.get(sp)?.[k] ?? extraNet(sp, k))
          : spicePortOrder.map((_, idx) => bySpicePort.get(defaultOrder[idx])?.[k] ?? "0");
        const inst: BlockInstance = { id: instId(k), block: subcktName, nets };
        out.push(inst);
      }
    }
  }
  return out;
}

/** Mutual inductances (`mutual` parts) of a cell as K-element couplings between its inductors. */
export function cellCouplings(cell: Cell): InductorCoupling[] {
  return cell.parts
    .filter((p) => p.kind === "mutual")
    .map((p) => ({ id: p.name, l1: (p.l1 ?? "").trim(), l2: (p.l2 ?? "").trim(), k: p.k ?? 0.7 }));
}

/**
 * The cell's ports and its parts marked off-chip, for telling chip parts from the testbench
 * (core/chip-parts.ts). Only the schematic's own pins count: a pinless schematic's fallback
 * ports (its layout's pins) would make every part on a pinned net a "load on the cell's ports".
 */
function cellScope(cell: Cell): Pick<Circuit, "ports" | "offChip"> {
  const pinNames = new Set(cell.parts.filter((p) => p.kind === "pin" && p.name).map((p) => p.name));
  const ports = expandedCellPorts(cell).filter((p) => pinNames.has(p.portName)).flatMap((p) => p.spicePorts);
  const offChip = cell.parts.filter((p) => p.offChip && isElectrical(p.kind)).map((p) => p.name);
  return { ...(ports.length ? { ports } : {}), ...(offChip.length ? { offChip } : {}) };
}

/**
 * The circuit a layout is drawn from and checked against (generation, LVS, extraction, sign-off):
 * every block on its schematic, whatever view a part names for simulation (an extracted or
 * behavioural view has no devices to lay out or compare); a cell with no schematic, such as a
 * hardened macro, keeps its default view.
 */
export function layoutCircuit(cell: Cell, env: Env): { circuit: Circuit; conn: Connectivity } {
  const strip = (c: Cell): Cell => (c.parts.some((p) => p.kind === "block" && p.view) ? { ...c, parts: c.parts.map((p) => (p.kind === "block" && p.view ? (({ view: _v, ...rest }) => rest)(p) : p)) } : c);
  if (!env.project.cells.some((c) => c.parts.some((p) => p.kind === "block" && p.view)) && cell === strip(cell)) return toCircuit(cell, env);
  const top = strip(cell);
  return toCircuit(top, { ...env, project: { ...env.project, cells: env.project.cells.map((c) => (c.id === cell.id ? top : strip(c))) } });
}

export function toCircuit(cell: Cell, env: Env): { circuit: Circuit; conn: Connectivity } {
  const conn = connectivity(cell, env);
  const { values: topVars, errors } = cellDesignVars(cell, env);
  const firstErr = Object.values(errors)[0];
  if (firstErr) throw new Error(firstErr);

  const ctx: BuildCtx = {
    env,
    subcircuits: [],
    subcktByKey: new Map(),
    rawSubckts: [],
    rawAdded: new Set(),
    supplies: new Set(),
  };
  collectCellSupplies(cell, env, ctx.supplies);
  const top = buildInstances(cell, conn, topVars, true, ctx, [cell.id]);

  // Every global supply used at any depth gets one automatic DC source, unless the cell already
  // drives that net from ground with its own voltage source (two would be a loop ngspice cannot
  // solve; the checks say which one is used).
  const ownSupplies = new Set<string>();
  for (const key of ctx.supplies) {
    const own = ownSupplySource(top, supplyNetName(key, env.pdk));
    if (own) ownSupplies.add(own);
    if (own) continue;
    top.push({ id: `supply_${key}`, source: "voltage", conn: { p: supplyNetName(key, env.pdk), n: "0" }, dc: { supply: key } });
  }

  const { analyses, options, acInput } = toAnalyses(cell.sim);
  const tn = cell.sim.tranNoise?.on && cell.sim.tran ? cell.sim.tranNoise : null;
  const ramp = cell.sim.tran && cell.sim.rampSupplies && cell.sim.rampSupplies > 0 ? cell.sim.rampSupplies : 0;
  const stimulated = top.map((i) => {
    // An RF port chosen as the AC or noise input gets the unit stimulus too.
    if ("port" in i) return acInput && i.id === acInput && !i.ac ? { ...i, ac: { mag: 1, phase: 0 } } : i;
    if (!("source" in i)) return i;
    // ngspice's pole-zero analysis shorts an input source that has no AC value; give it one.
    const pzIn = cell.sim.pz?.on ? cell.sim.pz.input.toLowerCase() : null;
    const drivesPz = pzIn !== null && i.source === "voltage" && (i.conn.p.toLowerCase() === pzIn || i.conn.n.toLowerCase() === pzIn);
    let out = ((acInput && i.id === acInput) || drivesPz) && !i.ac ? { ...i, ac: { mag: 1, phase: 0 } } : i;
    // Transient noise rides on the chosen DC source (see core/pole-zero.ts for the conversion).
    if (tn && i.id === tn.source && tn.density >= 0 && tn.fmax > 0) out = { ...out, trnoise: trnoiseFromDensity(tn.density, tn.fmax) };
    // A power-up starts from 0 V everywhere: every DC source (the supplies, a cell's own supply
    // source, bias and load voltages and currents) rises over the ramp, so no junction is biased
    // by a source that is up before the supply. Waveform sources keep their own shape. Transient
    // noise rides on a steady source only: a supply carrying it (the automatic one or the cell's
    // own) is refused at the netlist (it has to ramp), any other keeps its level.
    if (ramp && !out.pulse && !out.sine && !out.pwl && (!out.trnoise || out.id.startsWith("supply_") || ownSupplies.has(out.id))) out = { ...out, ramp };
    return out;
  });

  // Phase noise (sim.pnoise) adds its noise sources when the run is planned (planRuns,
  // core/device-noise.ts), so layout, LVS and checks see the drawn circuit only.

  const couplings = cellCouplings(cell);

  // Emit clean numeric top-level .param declarations (deduplicated to lower-case keys).
  const paramMap: Record<string, number> = {};
  for (const k of Object.keys({ ...(env.project.params ?? {}), ...(cell.params ?? {}) })) {
    if (k in topVars) paramMap[k] = topVars[k];
  }

  return {
    conn,
    circuit: {
      format: "latchworks.circuit/0",
      name: cell.name,
      ground: "0",
      globals: [...ctx.supplies].map((k) => supplyNetName(k, env.pdk)),
      ...(Object.keys(paramMap).length ? { params: paramMap } : {}),
      subcircuits: ctx.subcircuits,
      ...(ctx.rawSubckts.length ? { rawSubckts: ctx.rawSubckts } : {}),
      instances: stimulated,
      analyses,
      ...cellScope(cell),
      ...(options ? { options } : {}),
      ...(cell.sim.ic?.length ? { ic: cell.sim.ic.filter((x) => x.net).map((x) => ({ net: spiceNetName(x.net), value: x.value })) } : {}),
      ...(cell.sim.nodeset?.length ? { nodeset: cell.sim.nodeset.filter((x) => x.net).map((x) => ({ net: spiceNetName(x.net), value: x.value })) } : {}),
      ...(cell.sim.probeNets?.length ? { probeNets: cell.sim.probeNets } : {}),
      ...(couplings.length ? { couplings } : {}),
    },
  };
}

/**
 * The sources the test benches that place `cell` drive its pins with, as if inside it: each
 * source of a bench (a cell placing it with no pins of its own) on a net that reaches one of the
 * cell's pins, renamed to that pin (`clockFrequencyOf` reads a chip's clock from them).
 */
export function benchSources(cell: Cell, env: Env): SourceInstance[] {
  const out: SourceInstance[] = [];
  for (const bench of env.project.cells) {
    if (bench.id === cell.id || bench.parts.some((p) => p.kind === "pin")) continue;
    // The bench's placements of this cell, by instance name (an iterated one, `X[0:1]`, as `X_0`, `X_1`).
    const ids = new Set(
      bench.parts
        .filter((p) => p.kind === "block" && p.cell === cell.id)
        .flatMap((p) => {
          const it = parseIteratedName(p.name);
          return it.count === 1 ? [p.name] : it.indices.map((i) => `${it.base}_${i}`);
        }),
    );
    if (!ids.size) continue;
    let circuit: Circuit;
    try {
      circuit = toCircuit(bench, env).circuit;
    } catch {
      continue;
    }
    for (const inst of circuit.instances) {
      if (!("block" in inst) || !ids.has(inst.id)) continue;
      // The block's ports: its schematic's subcircuit, else the view's own .subckt line.
      const ports = circuit.subcircuits?.find((sc) => sc.name === inst.block)?.ports ?? (circuit.rawSubckts ?? []).flatMap((t) => parseSpiceSubckts(t)).find((p) => p.name.toLowerCase() === inst.block.toLowerCase())?.ports.map(spiceNetName);
      if (!ports) continue;
      const pinOf = new Map<string, string>();
      inst.nets.forEach((n, i) => {
        if (ports[i] !== undefined && !pinOf.has(n)) pinOf.set(n, ports[i]);
      });
      const ground = circuit.ground ?? "0";
      const at = (n: string) => (n === ground ? "0" : pinOf.get(n) ?? `${bench.name}/${n}`);
      for (const src of circuit.instances) if ("source" in src && src.source && (pinOf.has(src.conn.p) || pinOf.has(src.conn.n))) out.push({ ...(src as SourceInstance), id: `${bench.name}/${src.id}`, conn: { p: at(src.conn.p), n: at(src.conn.n) } });
    }
  }
  return out;
}
