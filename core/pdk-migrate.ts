// Moving a project from one PDK to another, checking a user-supplied PDK package, and
// ready-made package templates for processes that are not bundled.
//
// Pure: works on the saved document shape (core/model/types.ts) and runs anywhere.

import { formatVersion, migratePdkData, NewerFormatError, PDK_FORMAT } from "./model/project-format.ts";
import type { Cell, Measurement, Part, Project, SimSettings, SpecSettings, Volt, Wave } from "./model/types.ts";
import { clampParam } from "./gmid.ts";
import { hasSchematic } from "./model/cell-views.ts";
import { viewFor } from "./model/view-config.ts";
import type { DeviceKind, Pdk, PdkDevice, PdkParam, PinRole } from "./pdk.ts";

// ---------- migration ----------

export interface MigrateOptions {
  /** Scale fixed source voltages by the ratio of the two default supplies. Default true. */
  scaleVoltages?: boolean;
  /** When a minimum-length device moves to a different minimum length, scale W with L. Default true. */
  preserveAspectRatio?: boolean;
}

export interface MigrationEntry {
  /** Cell name. */
  cell: string;
  /** Part name (M1, V1, ...) or "project". */
  part: string;
  kind: "device" | "supply" | "source" | "corner" | "analysis" | "spec" | "layout" | "view" | "library" | "macro";
  from: string;
  to: string;
  /** What changed, in plain language, e.g. "L 0.15 → 0.13 µm". */
  changes: string[];
  severity: "info" | "warning" | "error";
}

export interface MigrationResult {
  project: Project;
  report: MigrationEntry[];
  warnings: string[];
}

/** "core" for a device on the default supply, otherwise "io" (any higher-voltage domain). */
function domainOf(pdk: Pdk, supply: string): "core" | "io" {
  return supply === pdk.defaultSupply ? "core" : "io";
}

/** Maps a supply key of one PDK to the matching supply of another: default to default, others by nearest voltage. */
export function mapSupply(from: Pdk, to: Pdk, key: string | undefined): string {
  const k = !key || key === "default" ? from.defaultSupply : key;
  if (k === from.defaultSupply) return to.defaultSupply;
  const v = from.supplies[k]?.nominal;
  if (v === undefined) return to.defaultSupply;
  // The nearest nominal voltage; on a tie prefer a non-default domain (an I/O device stays an I/O device).
  const keys = [...Object.keys(to.supplies).filter((s) => s !== to.defaultSupply), to.defaultSupply];
  return keys.reduce((a, b) => (Math.abs(to.supplies[b].nominal - v) < Math.abs(to.supplies[a].nominal - v) - 1e-9 ? b : a));
}

const tokens = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t && !/^\d+$/.test(t)));

/** A capacitor whose value is tuned by a bias (a MOS varactor): drawn as one, or named one. */
function isVaractor(pdk: Pdk, d: PdkDevice): boolean {
  if (d.kind !== "capacitor") return false;
  const lay = pdk.layout?.devices?.[d.id];
  return !!(lay?.mosVaractor || lay?.varactorPair) || /varactor|varicap/i.test(`${d.id} ${d.label}`);
}

/** The device of `to` that best stands in for `dev` of `from`: same kind, same supply domain, similar flavour. */
export function matchDevice(from: Pdk, to: Pdk, dev: PdkDevice): PdkDevice | null {
  const same = to.devices.filter((d) => d.kind === dev.kind);
  if (!same.length) return null;
  const target = mapSupply(from, to, dev.supply);
  if (from.defaultDevices[dev.kind] === dev.id && to.defaultDevices[dev.kind]) {
    const d = to.devices.find((x) => x.id === to.defaultDevices[dev.kind]);
    if (d) return d;
  }
  const words = tokens(`${dev.id} ${dev.label}`);
  const score = (d: PdkDevice) => {
    let s = 0;
    if (d.supply === target) s += 10;
    if (to.defaultDevices[d.kind] === d.id) s += 3;
    for (const t of tokens(`${d.id} ${d.label}`)) if (words.has(t)) s += 1;
    // Flavours that change behaviour a lot must agree.
    for (const flavour of ["lvt", "hvt", "nvt", "mim", "var", "poly", "nwell", "high", "pw", "nd", "pd"]) {
      if (words.has(flavour) !== tokens(`${d.id} ${d.label}`).has(flavour)) s -= 0.5;
    }
    if (d.op) s += 0.25;
    // A varactor is tuned by its bias and a fixed capacitor is not: neither stands in for the other,
    // whatever its supply (SKY130's core varactor is IHP's 3.3 V one, not its MIM capacitor).
    if (isVaractor(from, dev) !== isVaractor(to, d)) s -= 20;
    return s;
  };
  return same.reduce((a, b) => (score(b) > score(a) ? b : a));
}

const PARAM_ALIASES: Record<string, string[]> = { nf: ["ng", "nf", "fingers"], ng: ["nf", "ng", "fingers"], m: ["m", "mult"], w: ["w"], l: ["l"] };

const fmtUm = (v: number) => `${Number(v.toPrecision(4))}`;

/** Extracts sheet resistance (ohm/sq) for a PDK resistor from explicit fields, label/description, or layer parasitics. */
export function deviceSheetRes(pdk: Pdk, dev: PdkDevice): number | undefined {
  if (dev.kind !== "resistor") return undefined;
  const explicit = (dev as PdkDevice & { sheetRes?: number }).sheetRes;
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const text = `${dev.label} ${dev.description}`;
  const m = /(\d+(?:\.\d+)?)\s*(k)?\s*(?:ohm|Ω)\s*(?:\/|\s*per\s*)\s*(?:sq|square)/i.exec(text);
  if (m) return Number(m[1]) * (m[2] ? 1000 : 1);
  const layers = pdk.layout?.parasitics?.layers;
  if (layers) {
    const low = `${dev.id} ${dev.label}`.toLowerCase();
    if (low.includes("poly") && layers.POLY?.sheetRes) return layers.POLY.sheetRes;
    if ((low.includes("diff") || low.includes("nplus") || low.includes("pplus")) && layers.DIFF?.sheetRes) return layers.DIFF.sheetRes;
  }
  return undefined;
}

/** Extracts area capacitance (fF/um^2) for a PDK capacitor from explicit fields, label/description, or layer parasitics. */
export function deviceAreaCap(pdk: Pdk, dev: PdkDevice): number | undefined {
  if (dev.kind !== "capacitor") return undefined;
  const explicit = (dev as PdkDevice & { areaCap?: number }).areaCap;
  if (typeof explicit === "number" && explicit > 0) return explicit;
  const text = `${dev.label} ${dev.description}`;
  const m = /(\d+(?:\.\d+)?)\s*(fF|pF|aF)\s*(?:\/|\s*per\s*)\s*(?:um2|µm2|um\^2|square micron)/i.exec(text);
  if (m) {
    const unit = m[2].toLowerCase();
    const scale = unit === "pf" ? 1000 : unit === "af" ? 0.001 : 1;
    return Number(m[1]) * scale;
  }
  const polyCap = pdk.layout?.parasitics?.layers?.POLY?.areaCap;
  if (polyCap && !/mim/i.test(`${dev.id} ${dev.label}`)) return polyCap / 1000;
  return undefined;
}

/** Parameters for the new device from the old one's, clamped to what the new PDK allows. */
function migrateParams(
  fromDev: PdkDevice,
  toDev: PdkDevice,
  params: Record<string, number> | undefined,
  preserveAspect: boolean,
  fromPdk?: Pdk,
  toPdk?: Pdk,
): { params: Record<string, number>; changes: string[]; warnings: string[] } {
  const old = (name: string): number | undefined => {
    for (const alias of PARAM_ALIASES[name] ?? [name]) {
      const v = params?.[alias] ?? fromDev.params[alias]?.default;
      if (v !== undefined && fromDev.params[alias]) return v;
    }
    return undefined;
  };
  const out: Record<string, number> = {};
  const changes: string[] = [];
  const warnings: string[] = [];
  const minL = (d: PdkDevice) => (d.params.l?.choices?.length ? Math.min(...d.params.l.choices) : d.params.l?.min);
  const oldL = old("l");
  const oldW = old("w");
  const oldM = old("m") ?? 1;

  // Passive scaling: preserve R (via sheetRes) and C (via areaCap) across PDKs.
  const fromRsh = fromPdk && toPdk ? deviceSheetRes(fromPdk, fromDev) : undefined;
  const toRsh = fromPdk && toPdk ? deviceSheetRes(toPdk, toDev) : undefined;
  const fromCap = fromPdk && toPdk ? deviceAreaCap(fromPdk, fromDev) : undefined;
  const toCap = fromPdk && toPdk ? deviceAreaCap(toPdk, toDev) : undefined;
  let passiveScaled = false;

  if (toDev.kind === "resistor" && fromRsh && toRsh && oldW !== undefined && oldL !== undefined && toDev.params.w && toDev.params.l) {
    passiveScaled = true;
    for (const [name, def] of Object.entries(toDev.params)) {
      if (name === "w" || name === "l") continue;
      const v = old(name);
      out[name] = v === undefined ? def.default : clampParam(def, v);
    }
    const wClamped = clampParam(toDev.params.w, oldW);
    const rTarget = fromRsh * (oldL / (oldW * oldM));
    const mOut = out.m ?? oldM;
    const wantedL = (rTarget * wClamped * mOut) / toRsh;
    let lClamped = clampParam(toDev.params.l, wantedL);
    let wFinal = wClamped;
    // If L hit min/max, try adjusting W (within limits) to keep R close to target.
    if (Math.abs(lClamped - wantedL) / Math.max(wantedL, 1e-12) > 0.05) {
      const wantedW = (toRsh * lClamped) / (rTarget * mOut);
      const wAlt = clampParam(toDev.params.w, wantedW);
      const rAlt = toRsh * (lClamped / (wAlt * mOut));
      const rCur = toRsh * (lClamped / (wClamped * mOut));
      if (Math.abs(rAlt - rTarget) < Math.abs(rCur - rTarget)) wFinal = wAlt;
    }
    out.w = wFinal;
    out.l = lClamped;
    const rFinal = toRsh * (lClamped / (wFinal * mOut));
    if (wFinal !== oldW) changes.push(`W ${fmtUm(oldW)} → ${fmtUm(wFinal)} µm`);
    if (lClamped !== oldL) changes.push(`L ${fmtUm(oldL)} → ${fmtUm(lClamped)} µm (scaled for ${fromRsh} → ${toRsh} Ω/sq)`);
    if (Math.abs(rFinal - rTarget) / Math.max(rTarget, 1e-12) > 0.05) {
      warnings.push(`Resistance scaled to ~${fmtUm(rFinal)} Ω (target ${fmtUm(rTarget)} Ω after ${fromRsh} → ${toRsh} Ω/sq limits)`);
    }
  } else if (toDev.kind === "capacitor" && fromCap && toCap && oldW !== undefined && oldL !== undefined && toDev.params.w && toDev.params.l) {
    passiveScaled = true;
    for (const [name, def] of Object.entries(toDev.params)) {
      if (name === "w" || name === "l") continue;
      const v = old(name);
      out[name] = v === undefined ? def.default : clampParam(def, v);
    }
    const cTarget = fromCap * oldW * oldL * oldM;
    const scale = Math.sqrt(fromCap / toCap);
    let wOut = clampParam(toDev.params.w, oldW * scale);
    let lOut = clampParam(toDev.params.l, (cTarget / (toCap * wOut * (out.m ?? oldM))));
    if (toDev.params.m) {
      const cSingle = toCap * wOut * lOut;
      if (cTarget > cSingle * (out.m ?? 1) * 1.05) {
        const extraM = Math.max(1, Math.round(cTarget / cSingle));
        out.m = clampParam(toDev.params.m, extraM);
        lOut = clampParam(toDev.params.l, cTarget / (toCap * wOut * out.m));
      }
    }
    out.w = wOut;
    out.l = lOut;
    const cFinal = toCap * wOut * lOut * (out.m ?? oldM);
    if (wOut !== oldW) changes.push(`W ${fmtUm(oldW)} → ${fmtUm(wOut)} µm (scaled for ${fromCap} → ${toCap} fF/µm²)`);
    if (lOut !== oldL) changes.push(`L ${fmtUm(oldL)} → ${fmtUm(lOut)} µm`);
    if (Math.abs(cFinal - cTarget) / Math.max(cTarget, 1e-12) > 0.05) {
      warnings.push(`Capacitance scaled to ~${fmtUm(cFinal)} fF (target ${fmtUm(cTarget)} fF after ${fromCap} → ${toCap} fF/µm² limits)`);
    }
  }

  if (!passiveScaled) {
    let lScale = 1;
    if (toDev.params.l && oldL !== undefined) {
      const fromMin = minL(fromDev);
      const toMin = minL(toDev);
      // A minimum-length device stays minimum length; longer ones keep their length.
      const wanted = fromMin !== undefined && toMin !== undefined && oldL <= fromMin * 1.0001 ? toMin : oldL;
      const l = clampParam(toDev.params.l, wanted);
      out.l = l;
      lScale = l / oldL;
      if (l !== oldL) changes.push(`L ${fmtUm(oldL)} → ${fmtUm(l)} µm`);
    }
    for (const [name, def] of Object.entries(toDev.params)) {
      if (name === "l") continue;
      let v = old(name);
      if (v === undefined) {
        out[name] = def.default;
        continue;
      }
      if (name === "w" && preserveAspect && lScale !== 1 && (toDev.kind === "nmos" || toDev.kind === "pmos")) v = v * lScale;
      out[name] = clampParam(def, v);
    }
    // Width beyond the new maximum: spread over the multiplier.
    const wDef = toDev.params.w;
    if (wDef && oldW !== undefined) {
      const target = preserveAspect && (toDev.kind === "nmos" || toDev.kind === "pmos") ? oldW * lScale : oldW;
      const wmax = wDef.choices?.length ? Math.max(...wDef.choices) : wDef.max;
      if (wmax !== undefined && target > wmax * 1.0001 && toDev.params.m) {
        const extra = Math.ceil(target / wmax);
        out.w = clampParam(wDef, target / extra);
        out.m = clampParam(toDev.params.m, (out.m ?? 1) * extra);
        changes.push(`W ${fmtUm(oldW)} µm → ${fmtUm(out.w)} µm × ${out.m} (above the ${wmax} µm maximum)`);
      } else if (out.w !== undefined && Math.abs(out.w - oldW) > 1e-9) {
        changes.push(`W ${fmtUm(oldW)} → ${fmtUm(out.w)} µm`);
      }
      const realised = (out.w ?? 0) * (out.m ?? 1);
      if (Math.abs(realised - target) / target > 0.05) warnings.push(`W could only be set to ${fmtUm(realised)} µm (wanted ${fmtUm(target)} µm)`);
    }
  }
  for (const name of ["nf", "ng", "m"]) {
    const v = old(name);
    if (v !== undefined && out[name] !== undefined && out[name] !== v && !changes.some((c) => c.includes("×"))) changes.push(`${toDev.params[name].label} ${v} → ${out[name]}`);
  }
  for (const name of Object.keys(fromDev.params)) {
    const used = Object.values(PARAM_ALIASES).some((a) => a.includes(name)) || toDev.params[name];
    if (!used && params?.[name] !== undefined) warnings.push(`${fromDev.params[name].label} (${name}) has no counterpart and was dropped`);
  }
  return { params: out, changes, warnings };
}

/** Rewrites a voltage: a supply reference follows the supply map, a number is scaled. */
function migrateVolt(v: Volt, from: Pdk, to: Pdk, scale: number): Volt {
  if (typeof v === "number") return Number((v * scale).toPrecision(6));
  return v.supply === "default" ? v : { supply: mapSupply(from, to, v.supply) };
}

function migrateWave(w: Wave, from: Pdk, to: Pdk, scale: number): Wave {
  switch (w.type) {
    case "dc":
      return { ...w, v: migrateVolt(w.v, from, to, scale) };
    case "pulse":
      return { ...w, v1: migrateVolt(w.v1, from, to, scale), v2: migrateVolt(w.v2, from, to, scale) };
    case "sine":
      return { ...w, offset: migrateVolt(w.offset, from, to, scale), amplitude: Number((w.amplitude * scale).toPrecision(6)) };
    case "pwl":
      return { ...w, points: w.points.map(([t, v]) => [t, Number((v * scale).toPrecision(6))] as [number, number]) };
  }
}

const sameWave = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Corner of the target PDK that plays the same role (typical, fast, slow, skewed). */
export function mapCorner(from: Pdk, to: Pdk, corner: string): string | null {
  const toCorners = to.simulator.ngspice.corners;
  if (toCorners[corner]) return corner;
  if (corner === from.simulator.ngspice.defaultCorner) return to.simulator.ngspice.defaultCorner;
  const label = from.simulator.ngspice.corners[corner]?.label.toLowerCase();
  const byLabel = Object.entries(toCorners).find(([, c]) => c.label.toLowerCase() === label);
  return byLabel ? byLabel[0] : null;
}

/** Source names that point at a supply ("supply_<key>") follow the supply map. */
function mapSupplySource(from: Pdk, to: Pdk, name: string | undefined): string | undefined {
  if (!name?.startsWith("supply_")) return name;
  return `supply_${mapSupply(from, to, name.slice(7))}`;
}

/**
 * The supply a cell runs on: the one its supply symbols (and its blocks', at any depth) name when
 * they all name one, else the default. Its fixed voltages follow that supply to its counterpart, so a
 * bandgap on IHP's 3.3 V I/O supply keeps its levels on GF180MCU's 3.3 V core supply.
 */
export function cellSupply(cell: Cell, cells: readonly Cell[], pdk: Pdk): string {
  const keys = new Set<string>();
  const seen = new Set<string>();
  const visit = (c: Cell) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    for (const p of c.parts) {
      if (p.kind === "vdd") keys.add(!p.supply || p.supply === "default" ? pdk.defaultSupply : p.supply);
      else if (p.kind === "block") {
        const child = cells.find((x) => x.id === p.cell);
        if (child) visit(child);
      }
    }
  };
  visit(cell);
  const [only] = keys;
  return keys.size === 1 && pdk.supplies[only] ? only : pdk.defaultSupply;
}

/** The ratio fixed voltages of a cell on supply `key` are scaled by: its supply's counterpart over it. */
function supplyRatio(from: Pdk, to: Pdk, key: string): number {
  return to.supplies[mapSupply(from, to, key)].nominal / from.supplies[key].nominal;
}

function migrateCell(cell: Cell, cells: readonly Cell[], from: Pdk, to: Pdk, opts: Required<MigrateOptions>, report: MigrationEntry[], warnings: string[]): Cell {
  const scale = opts.scaleVoltages ? supplyRatio(from, to, cellSupply(cell, cells, from)) : 1;
  const sources = new Set(cell.parts.filter((p) => p.kind === "vsource").map((p) => p.name));
  // Every source by name, case-blind: a signal that names one reads its current, not a node.
  const named = new Set(cell.parts.filter((p) => p.kind === "vsource" || p.kind === "isource" || p.kind === "port").map((p) => p.name.toLowerCase()));
  const parts = cell.parts.map((part): Part => {
    if (part.kind === "device") {
      const fromDev = from.devices.find((d) => d.id === part.device);
      if (!fromDev) {
        // Already a device of the target (or unknown): keep it if the target has it.
        const ok = to.devices.some((d) => d.id === part.device);
        report.push({ cell: cell.name, part: part.name, kind: "device", from: part.device ?? "?", to: ok ? part.device! : "?", changes: [], severity: ok ? "info" : "error" });
        if (!ok) warnings.push(`${cell.name}/${part.name}: device "${part.device}" is not in ${from.manifest.name}; it was left as it is.`);
        return part;
      }
      const toDev = matchDevice(from, to, fromDev);
      if (!toDev) {
        report.push({ cell: cell.name, part: part.name, kind: "device", from: fromDev.id, to: "—", changes: [`${to.manifest.name} has no ${fromDev.kind}`], severity: "error" });
        warnings.push(`${cell.name}/${part.name}: ${to.manifest.name} has no ${fromDev.kind}; replace ${part.name} by hand.`);
        return part;
      }
      const m = migrateParams(fromDev, toDev, part.params, opts.preserveAspectRatio, from, to);
      const exprs = part.paramExprs && Object.keys(part.paramExprs).length ? part.paramExprs : undefined;
      if (exprs) m.warnings.push(`parameter expressions (${Object.keys(exprs).join(", ")}) were kept; check they fit ${toDev.label}`);
      if (toDev.supply !== mapSupply(from, to, fromDev.supply)) m.warnings.push(`no ${domainOf(from, fromDev.supply)} ${fromDev.kind} in ${to.manifest.name}; ${toDev.label} is used`);
      report.push({
        cell: cell.name,
        part: part.name,
        kind: "device",
        from: fromDev.id,
        to: toDev.id,
        changes: [...m.changes, ...m.warnings],
        severity: m.warnings.length ? "warning" : "info",
      });
      for (const w of m.warnings) warnings.push(`${cell.name}/${part.name}: ${w}`);
      return { ...part, device: toDev.id, params: m.params, ...(exprs ? { paramExprs: exprs } : {}) };
    }
    if (part.kind === "vdd") {
      const key = !part.supply || part.supply === "default" ? from.defaultSupply : part.supply;
      const next = mapSupply(from, to, key);
      report.push({
        cell: cell.name,
        part: part.name || "VDD",
        kind: "supply",
        from: `${key} (${from.supplies[key]?.nominal ?? "?"} V)`,
        to: `${next} (${to.supplies[next].nominal} V)`,
        changes: [],
        severity: "info",
      });
      return { ...part, supply: next };
    }
    if ((part.kind === "vsource" || part.kind === "isource" || part.kind === "port") && part.wave) {
      // Currents are not voltages: only voltage sources and ports are scaled.
      const s = part.kind === "isource" ? 1 : scale;
      // A DC level written as an expression ("vcm") keeps it: its variables set the level, not the drawn number.
      if (part.dcExpr?.trim() && part.wave.type === "dc") {
        if (s !== 1) {
          const note = `the DC expression "${part.dcExpr}" was kept; scale its variables for ${to.manifest.name} (levels × ${Number(s.toPrecision(4))})`;
          report.push({ cell: cell.name, part: part.name, kind: "source", from: part.dcExpr, to: part.dcExpr, changes: [note], severity: "warning" });
          warnings.push(`${cell.name}/${part.name}: ${note}`);
        }
        return part;
      }
      const wave = migrateWave(part.wave, from, to, s);
      if (!sameWave(wave, part.wave)) {
        report.push({ cell: cell.name, part: part.name, kind: "source", from: JSON.stringify(part.wave), to: JSON.stringify(wave), changes: [`levels × ${Number(s.toPrecision(4))}`], severity: "info" });
      }
      return { ...part, wave };
    }
    if (part.kind === "opamp" || part.kind === "verilog") {
      const next: Part = { ...part };
      if (part.vhigh !== undefined) next.vhigh = migrateVolt(part.vhigh, from, to, scale);
      if (part.vlow !== undefined) next.vlow = migrateVolt(part.vlow, from, to, scale);
      if (part.vdd !== undefined) next.vdd = migrateVolt(part.vdd, from, to, scale);
      return next;
    }
    return part;
  });

  // Each testbench's analyses (which name sources or step voltages) and specs: the one being worked on
  // (`cell.sim`, `cell.specs`) and every other one the cell keeps (`cell.testbenches`).
  const several = (cell.testbenches?.length ?? 0) > 1;
  const bench = (simIn: SimSettings, specsIn: SpecSettings | undefined, tb: string | undefined): { sim: SimSettings; specs: SpecSettings | undefined } => {
    const where = several && tb ? `${cell.name} [${tb}]` : cell.name;
    const sim = { ...simIn };
    const scaleRange = <T extends { source: string; start: number; stop: number; step: number }>(r: T): T => {
      const isVolt = sources.has(r.source) || r.source.startsWith("supply_");
      const s = isVolt ? scale : 1;
      return { ...r, source: mapSupplySource(from, to, r.source)!, start: Number((r.start * s).toPrecision(6)), stop: Number((r.stop * s).toPrecision(6)), step: Number((r.step * s).toPrecision(6)) };
    };
    if (sim.dc) {
      sim.dc = { ...scaleRange(sim.dc), ...(sim.dc.second ? { second: scaleRange(sim.dc.second) } : {}) };
      if (scale !== 1) report.push({ cell: where, part: "DC sweep", kind: "analysis", from: `${simIn.dc!.start}..${simIn.dc!.stop}`, to: `${sim.dc.start}..${sim.dc.stop}`, changes: [], severity: "info" });
    }
    if (sim.ac) sim.ac = { ...sim.ac, input: mapSupplySource(from, to, sim.ac.input)! };
    if (sim.noise) sim.noise = { ...sim.noise, input: mapSupplySource(from, to, sim.noise.input)! };
    if (sim.ic) sim.ic = sim.ic.map((x) => ({ ...x, value: Number((x.value * scale).toPrecision(6)) }));
    if (sim.nodeset) sim.nodeset = sim.nodeset.map((x) => ({ ...x, value: Number((x.value * scale).toPrecision(6)) }));
    if (sim.temperature !== undefined) {
      const t = to.simulator.ngspice.temperature;
      const clamped = Math.min(t.max, Math.max(t.min, sim.temperature));
      if (clamped !== sim.temperature) warnings.push(`${where}: temperature ${sim.temperature} °C is outside ${to.manifest.name}'s range; set to ${clamped} °C.`);
      sim.temperature = clamped;
    }
    if (sim.sweep?.target.startsWith("supply_")) sim.sweep = { ...sim.sweep, target: mapSupplySource(from, to, sim.sweep.target)! };

    let specs = specsIn;
    if (specs) {
      // A DC sweep of a voltage source was scaled above: its x axis (a crossing's value, a value's point,
      // a window) is in volts and moves with it.
      const dcVolt = !!simIn.dc && (sources.has(simIn.dc.source) || simIn.dc.source.startsWith("supply_"));
      const measurements = specs.measurements.map((m): Measurement => {
        const next: Measurement = { ...m, signal: mapSupplySource(from, to, m.signal), reference: mapSupplySource(from, to, m.reference) };
        // An expression spec given in volts (a threshold read off another spec, a hysteresis) is a level too.
        const yVolt = voltageOfNet(m, named) || (m.kind === "expr" && m.unit?.trim() === "V"), xVolt = m.analysis === "dc" && dcVolt;
        // A crossing's voltage is its level (its limits are a time or the swept value); any other kind's, its limits.
        const cross = m.kind === "cross";
        const kept = cross ? m.at !== undefined : m.min !== undefined || m.max !== undefined || m.target !== undefined;
        // A swing on a net (a slew rate, a tone's amplitude) may follow the supply or be a requirement of
        // its own: kept, and flagged to review.
        if (scale !== 1 && kept && SWING_KINDS.has(m.kind) && (netSignal(m, named) || !!m.signal?.trim().startsWith("=")))
          report.push({ cell: where, part: m.name, kind: "spec", from: "limits", to: "kept", changes: [`a swing's limits are kept: review them against the ${Number(scale.toPrecision(4))}× supply`], severity: "warning" });
        else if (scale !== 1 && !yVolt && kept && (m.kind === "expr" || (LEVEL_KINDS.has(m.kind) && m.signal?.trim().startsWith("="))))
          report.push({ cell: where, part: m.name, kind: "spec", from: cross ? "level" : "limits", to: "kept", changes: [`an expression's ${cross ? "crossing level is" : "limits are"} kept${m.kind === "expr" ? " (give it unit V to scale them as a voltage)" : ""}: review ${cross ? "it" : "them"} against the ${Number(scale.toPrecision(4))}× supply`], severity: "warning" });
        if (scale === 1 || (!yVolt && !xVolt)) return next;
        const sc = (v: number | undefined) => (v === undefined ? undefined : Number((v * scale).toPrecision(6)));
        // A crossing's value is where it crosses (a time, or the swept value) and its level is the signal's;
        // a value's point is on the x axis and its limits the signal's; a level kind's limits the signal's.
        const point = m.kind === "value";
        const limits = cross ? xVolt : yVolt, at = cross ? yVolt : point ? xVolt : false;
        const was: string[] = [], now: string[] = [];
        const move = (k: "min" | "max" | "target" | "at" | "from" | "to", label: string = k) => {
          if (m[k] === undefined) return;
          next[k] = sc(m[k]);
          was.push(`${label} ${m[k]}`);
          now.push(`${label} ${next[k]}`);
        };
        if (limits) for (const k of ["min", "max", "target"] as const) move(k);
        if (at) move("at", cross ? "level" : "at");
        if (xVolt) for (const k of ["from", "to"] as const) move(k);
        if (was.length) report.push({ cell: where, part: m.name, kind: "spec", from: `${was.join(", ")} V`, to: `${now.join(", ")} V`, changes: [`voltage limits × ${Number(scale.toPrecision(4))}, as the sources; review a limit that should not follow the supply (an offset, a rating)`], severity: "info" });
        return next;
      });
      const corners = specs.matrix.corners?.map((c) => mapCorner(from, to, c)).filter((c): c is string => !!c);
      const tRange = to.simulator.ngspice.temperature;
      const temperatures = specs.matrix.temperatures?.map((t) => Math.min(tRange.max, Math.max(tRange.min, t)));
      if (specs.matrix.corners && corners && corners.length !== specs.matrix.corners.length) {
        report.push({ cell: where, part: "specs", kind: "spec", from: specs.matrix.corners.join(", "), to: corners.join(", ") || "(all)", changes: ["corners without a counterpart were dropped"], severity: "warning" });
      }
      specs = {
        measurements,
        matrix: {
          ...specs.matrix,
          ...(corners ? { corners: corners.length ? [...new Set(corners)] : undefined } : {}),
          ...(temperatures ? { temperatures: [...new Set(temperatures)] } : {}),
          ...(specs.matrix.mc && !to.simulator.ngspice.monteCarlo ? { mc: 0 } : {}),
        },
      };
    }
    return { sim, specs };
  };
  // The testbench being worked on (`activeTestbench` in the app; "default" when the cell names none).
  const active = cell.testbench ?? "default";
  const { sim, specs } = bench(cell.sim, cell.specs, active);
  const testbenches = cell.testbenches?.map((t) => {
    const b = t.name === active ? { sim, specs } : bench(t.sim, t.specs, t.name);
    const { specs: _s, ...rest } = t;
    return { ...rest, sim: b.sim, ...(b.specs ? { specs: b.specs } : {}) };
  });
  const { layout: staleLayout, drcWaivers, ...restCell } = cell as Cell & { layout?: unknown };
  // An extraction of that layout goes with it (a cell with a schematic falls back to it; every choice
  // of it is dropped in `migrateProjectPdk`); any other SPICE view stays, flagged when it names the
  // old package's models.
  const views = cell.views?.filter((v) => {
    if (v.kind === "extracted" && v.layoutHash && staleLayout && hasSchematic(cell)) {
      report.push({ cell: cell.name, part: v.name, kind: "view", from: "extracted view", to: "(removed)", changes: [`taken from the ${from.manifest.name} layout: lay the cell out on ${to.manifest.name} and extract it again`], severity: "warning" });
      return false;
    }
    const old = v.kind === "behavioral" ? [] : oldModels(v.code, from, to);
    if (old.length) report.push({ cell: cell.name, part: v.name, kind: "view", from: old.join(", "), to: "(kept)", changes: [`names ${from.manifest.name} models: replace them with ${to.manifest.name}'s, or make the view again`], severity: "warning" });
    return true;
  });
  // Waivers name the old package's rules and findings: they go, with or without the layout.
  if (drcWaivers?.length)
    report.push({ cell: cell.name, part: "DRC waivers", kind: "layout", from: `${drcWaivers.length}`, to: "(removed)", changes: [`they waived findings of ${from.manifest.name}'s rules: waive again on the new layout where it still applies`], severity: "warning" });
  if (staleLayout) {
    report.push({
      cell: cell.name,
      part: "layout",
      kind: "layout",
      from: `${from.id} layout`,
      to: "(cleared)",
      changes: ["Stale layout from the previous PDK was cleared; regenerate the layout on the target PDK."],
      severity: "warning",
    });
    warnings.push(`${cell.name}: stale layout from ${from.manifest.name} was cleared because mask layers and design rules differ; regenerate the layout on ${to.manifest.name}.`);
  }
  const { views: _v, ...kept } = restCell;
  return { ...kept, parts, sim, ...(specs ? { specs } : {}), ...(testbenches ? { testbenches } : {}), ...(views?.length ? { views } : {}) };
}

/**
 * The cells with no choice left of a view migration removed: a block's `view`, and each view
 * configuration's entry (the cell's and every testbench's) whose cell, by `cell:<id>` or by the
 * block `inst:<name>` places, chose a removed view and now has nothing for that choice. A view's id
 * is the cell's own (two cells may each have an "extracted"), so each choice is read against its cell.
 */
function withoutRemovedViews(before: readonly Cell[], after: Cell[]): Cell[] {
  const was = new Map(before.map((c) => [c.id, c])), now = new Map(after.map((c) => [c.id, c]));
  const removed = new Map(before.map((c) => [c.id, new Set((c.views ?? []).filter((v) => !now.get(c.id)?.views?.some((w) => w.id === v.id)).map((v) => v.id))]));
  if (![...removed.values()].some((s) => s.size)) return after;
  const lost = (cellId: string | undefined, choice: string) => {
    const old = cellId ? was.get(cellId) : undefined, cur = cellId ? now.get(cellId) : undefined;
    if (!old || !cur) return false;
    const v = viewFor(old, choice);
    return v !== null && v !== "schematic" && removed.get(cellId!)!.has(v.id) && viewFor(cur, choice) === null;
  };
  return after.map((c) => {
    const placed = (name: string) => c.parts.find((p) => p.kind === "block" && p.name === name)?.cell;
    const clean = (vc: Record<string, string> | undefined) => {
      if (!vc) return vc;
      const kept = Object.entries(vc).filter(([k, v]) => !lost(k.startsWith("cell:") ? k.slice(5) : k.startsWith("inst:") ? placed(k.slice(5)) : undefined, v));
      return kept.length === Object.keys(vc).length ? vc : Object.fromEntries(kept);
    };
    const parts = c.parts.map((p) => (p.kind === "block" && p.view && p.cell && removed.get(p.cell)?.has(p.view) ? ((({ view: _v, ...rest }) => rest)(p) as Part) : p));
    const viewConfig = clean(c.viewConfig);
    const testbenches = c.testbenches?.map((t) => { const vc = clean(t.viewConfig); return vc === t.viewConfig ? t : { ...t, viewConfig: vc }; });
    const same = viewConfig === c.viewConfig && parts.every((p, i) => p === c.parts[i]) && (testbenches ?? []).every((t, i) => t === c.testbenches![i]);
    return same ? c : { ...c, parts, ...(c.viewConfig ? { viewConfig } : {}), ...(testbenches ? { testbenches } : {}) };
  });
}

/** The model names a device template writes (the tokens that are neither the instance, a pin, nor a parameter). */
function modelNames(pdk: Pdk): Set<string> {
  const out = new Set<string>();
  for (const d of pdk.devices) for (const t of d.spice.split(/\s+/).slice(1)) if (t && !/[{}=()]/.test(t)) out.add(t.toLowerCase());
  return out;
}

/** The models of `from` (that `to` lacks) a SPICE text's elements name: a view or library written for the old package. */
function oldModels(text: string, from: Pdk, to: Pdk): string[] {
  const mine = modelNames(to);
  const theirs = [...modelNames(from)].filter((m) => !mine.has(m));
  const found = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!/^[a-z]/i.test(t)) continue; // a comment, a continuation, a dot command
    for (const w of t.split(/\s+/).slice(1)) if (theirs.includes(w.toLowerCase())) found.add(w);
  }
  return [...found].sort();
}

/**
 * Moves a whole project to another PDK: every device to its closest counterpart (same
 * kind and supply domain), sizes clamped to the new limits (W scaled with L for
 * minimum-length transistors), supplies remapped and fixed voltages scaled by the
 * ratio of the core supplies.
 */
/** Kinds whose value (and limits) is the signal's own level, in volts when the signal is a node. */
const LEVEL_KINDS = new Set(["min", "max", "pkpk", "mean", "rms", "value", "op", "cross"]);
/** Kinds in volts (or per second, or dBV) on a node that are not its level: kept and flagged on migration. */
const SWING_KINDS = new Set(["slew", "hb_fund", "hb_iip3_v"]);

/**
 * A measurement of a node's voltage: a level kind on a net (not a current `i(…)` or `@dev[i]`, a source
 * by its name, a supply's, or an '=' expression, whose offsets and ratios need not follow the supply).
 */
function voltageOfNet(m: Measurement, named: Set<string>): boolean {
  return LEVEL_KINDS.has(m.kind) && netSignal(m, named);
}

/** The signal is a node's voltage (not an '=' expression, a device's `@r1[i]` or a source's `i(…)` current, nor a source or supply by name). */
function netSignal(m: Measurement, named: Set<string>): boolean {
  const sig = m.signal?.trim().toLowerCase();
  return !!sig && !sig.startsWith("=") && !sig.startsWith("@") && !/^i\(/.test(sig) && !named.has(sig) && !sig.startsWith("supply");
}

/**
 * What migration does with each field of a cell and of a project. Typed over every key, so a field
 * added to either fails the typecheck until it is decided here; test/project-field-matrix.test.ts
 * holds each to what it says.
 */
export const MIGRATED_CELL_FIELDS: Record<keyof Cell, "kept" | "migrated" | "cleared" | "checked"> = {
  id: "kept",
  name: "kept",
  parts: "migrated", // devices matched, supplies mapped, sources scaled; a block's choice of a removed view dropped
  wires: "kept",
  sim: "migrated", // supplies, sweeps, .ic and .nodeset, the temperature
  specs: "migrated", // voltage limits scaled, corners mapped
  params: "kept", // a variable in volts is the user's (a source's DC expression is flagged)
  symbol: "kept",
  views: "checked", // an extraction of the old layout removed; a SPICE view naming old models flagged
  testbench: "kept",
  testbenches: "migrated", // each as the one being worked on
  viewConfig: "migrated", // a choice of a removed view dropped
  layout: "cleared",
  layoutConstraints: "kept",
  drcWaivers: "cleared", // with the layout they waived findings of
};
export const MIGRATED_PROJECT_FIELDS: Record<keyof Project, "kept" | "migrated" | "cleared" | "checked"> = {
  format: "kept",
  name: "kept",
  pdk: "migrated",
  corner: "migrated",
  annotate: "kept",
  params: "kept",
  libraries: "checked", // flagged when they name old models
  cells: "migrated",
  comments: "kept",
  digital: "kept", // RTL and constraints are the package's to map
  macros: "checked", // flagged: harden again with the new standard cells
  pins: "kept", // the app and tool versions still hold; the PDK's is the new package's (pdk)
};

export function migrateProjectPdk(project: Project, fromPdk: Pdk, toPdk: Pdk, opts: MigrateOptions = {}): MigrationResult {
  const o: Required<MigrateOptions> = { scaleVoltages: opts.scaleVoltages ?? true, preserveAspectRatio: opts.preserveAspectRatio ?? true };
  const report: MigrationEntry[] = [];
  const warnings: string[] = [];
  if (project.pdk.id !== fromPdk.id) warnings.push(`The project says it uses "${project.pdk.id}", not "${fromPdk.id}".`);
  // A block or a view configuration that chose a view migration removed (an extraction of the old
  // layout) falls back to the cell's schematic.
  const cells = withoutRemovedViews(project.cells, project.cells.map((c) => migrateCell(c, project.cells, fromPdk, toPdk, o, report, warnings)));
  for (const lib of project.libraries ?? []) {
    const old = oldModels(lib.raw, fromPdk, toPdk);
    if (old.length) report.push({ cell: "", part: lib.name, kind: "library", from: old.join(", "), to: "(kept)", changes: [`names ${fromPdk.manifest.name} models: import the subcircuit again for ${toPdk.manifest.name}`], severity: "warning" });
  }
  for (const name of Object.keys(project.macros ?? {}))
    report.push({ cell: "", part: name, kind: "macro", from: fromPdk.id, to: "(kept)", changes: [`hardened with ${fromPdk.manifest.name}'s standard cells: harden it again on ${toPdk.manifest.name} before placing it`], severity: "warning" });
  const corner = mapCorner(fromPdk, toPdk, project.corner) ?? toPdk.simulator.ngspice.defaultCorner;
  report.push({ cell: "", part: "project", kind: "corner", from: project.corner, to: corner, changes: [], severity: "info" });
  if (o.scaleVoltages) {
    // One line per supply the cells run on whose voltage changes: what their fixed voltages were scaled by.
    const keys = [...new Set(project.cells.map((c) => cellSupply(c, project.cells, fromPdk)))];
    for (const k of keys) {
      const vf = fromPdk.supplies[k].nominal;
      const next = mapSupply(fromPdk, toPdk, k);
      const vt = toPdk.supplies[next].nominal;
      if (vf !== vt) warnings.push(`Fixed voltages were scaled by ${Number((vt / vf).toPrecision(4))} (${vf} V → ${vt} V ${next} supply). Review bias voltages before simulating.`);
    }
  }
  return { project: { ...project, pdk: { id: toPdk.id, version: toPdk.version }, corner, cells }, report, warnings };
}

// ---------- validating a custom PDK package ----------

const KINDS: DeviceKind[] = ["nmos", "pmos", "resistor", "capacitor", "inductor", "diode", "npn", "pnp"];
const ROLES: PinRole[] = ["drain", "gate", "source", "bulk", "plus", "minus", "anode", "cathode", "collector", "base", "emitter", "substrate", "centretap"];
const REQUIRED_ROLES: Record<DeviceKind, PinRole[]> = {
  nmos: ["drain", "gate", "source", "bulk"],
  pmos: ["drain", "gate", "source", "bulk"],
  resistor: ["plus", "minus"],
  capacitor: ["plus", "minus"],
  inductor: ["plus", "minus"],
  diode: ["anode", "cathode"],
  npn: ["collector", "base", "emitter"],
  pnp: ["collector", "base", "emitter"],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function checkSizePairs(where: string, sp: unknown, params: Record<string, unknown>, errors: string[]) {
  const shape = `${where}: { "params": ["w", "l"], "pairs": [[w, l], ...], "reason": "why only these" }`;
  if (!isObj(sp) || !Array.isArray(sp.params) || sp.params.length !== 2 || !sp.params.every(isStr) || !Array.isArray(sp.pairs) || !sp.pairs.length) return void errors.push(shape);
  if (sp.reason !== undefined && !isStr(sp.reason)) errors.push(`${where}.reason: text`);
  const names = sp.params as string[];
  const [a, b] = names;
  const defs = [params[a], params[b]].map((d) => (isObj(d) ? d : null));
  names.forEach((name, i) => !defs[i] && errors.push(`${where}.params: the device has no parameter "${name}"`));
  for (const pair of sp.pairs as unknown[]) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(isNum)) return void errors.push(`${where}.pairs: each pair is two numbers, e.g. [1, 0.5]`);
    pair.forEach((v, i) => {
      const choices = defs[i]?.choices;
      if (Array.isArray(choices) && !choices.includes(v)) errors.push(`${where}.pairs: ${names[i]} ${v} in [${pair.join(", ")}] is not one of its choices`);
    });
  }
  const da = defs[0]?.default, db = defs[1]?.default;
  if (isNum(da) && isNum(db) && !(sp.pairs as number[][]).some((p) => Array.isArray(p) && p[0] === da && p[1] === db)) errors.push(`${where}: the defaults ${a} ${da} and ${b} ${db} are not one of the pairs`);
}

function checkParam(where: string, p: unknown, errors: string[]) {
  if (!isObj(p)) return void errors.push(`${where}: must be an object`);
  if (!isStr(p.label)) errors.push(`${where}.label: text required`);
  if (typeof p.unit !== "string") errors.push(`${where}.unit: text required (may be empty)`);
  if (!isNum(p.default)) return void errors.push(`${where}.default: number required`);
  for (const k of ["min", "max", "step"] as const) if (p[k] !== undefined && !isNum(p[k])) errors.push(`${where}.${k}: must be a number`);
  if (isNum(p.min) && isNum(p.max) && p.min > p.max) errors.push(`${where}: min ${p.min} is above max ${p.max}`);
  if (isNum(p.min) && p.default < p.min) errors.push(`${where}: default ${p.default} is below min ${p.min}`);
  if (isNum(p.max) && p.default > p.max) errors.push(`${where}: default ${p.default} is above max ${p.max}`);
  if (isNum(p.step) && p.step <= 0) errors.push(`${where}.step: must be above zero`);
  if (p.integer !== undefined && typeof p.integer !== "boolean") errors.push(`${where}.integer: must be true or false`);
  if (p.choices !== undefined) {
    if (!Array.isArray(p.choices) || !p.choices.length || !p.choices.every(isNum)) errors.push(`${where}.choices: a non-empty list of numbers`);
    else if (!p.choices.includes(p.default)) errors.push(`${where}: default ${p.default} is not one of the choices`);
  }
  if (p.withheld !== undefined) {
    const w = p.withheld;
    if (!isObj(w) || !Array.isArray(w.values) || !w.values.length || !w.values.every(isNum) || !isStr(w.reason)) errors.push(`${where}.withheld: { "values": [numbers], "reason": "why they are not offered" }`);
    else if (Array.isArray(p.choices) && w.values.some((v) => (p.choices as unknown[]).includes(v))) errors.push(`${where}.withheld: a value cannot be both offered (choices) and withheld`);
  }
}

/**
 * Checks a third-party pdk.json against the package format (core/pdk.ts) so it can be
 * loaded safely: required fields, consistent references between devices, supplies,
 * corners and model sets, valid SPICE templates. Optional lists are filled in.
 */
export function validateCustomPdk(raw: unknown): { ok: true; pdk: Pdk } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  let data: unknown = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return { ok: false, errors: [`Not valid JSON: ${(e as Error).message}`] };
    }
  }
  if (!isObj(data)) return { ok: false, errors: ["A PDK package must be a JSON object."] };
  // An older package format is brought up to date first; a newer one is refused with the version it needs.
  let d: Record<string, unknown>;
  try {
    d = migratePdkData(data);
  } catch (e) {
    if (e instanceof NewerFormatError) return { ok: false, errors: [e.message] };
    throw e;
  }
  if (!isStr(d.format) || formatVersion(d.format, "pdk") === null) errors.push(`format: must be "${PDK_FORMAT}"`);
  if (!isStr(d.id) || !/^[a-z0-9][a-z0-9._-]*$/.test(d.id)) errors.push("id: lower-case letters, digits, '.', '_' or '-', starting with a letter or digit");
  if (!isStr(d.version)) errors.push("version: text required");

  const m = d.manifest;
  if (!isObj(m)) errors.push("manifest: object required");
  else {
    for (const k of ["name", "foundry", "node", "licence", "upstream", "summary"]) if (!isStr(m[k])) errors.push(`manifest.${k}: text required`);
    if (!Array.isArray(m.goodFor) || !m.goodFor.every((x) => typeof x === "string")) errors.push("manifest.goodFor: list of text required");
    if (m.logo !== undefined && (typeof m.logo !== "string" || !/^<svg[\s>]/.test(m.logo.trim()) || m.logo.length > 16384)) errors.push("manifest.logo: an SVG document as text (starting with <svg), at most 16 KB");
    if (m.intents !== undefined && (!Array.isArray(m.intents) || !m.intents.every((x) => ["learning", "tapeout", "analog"].includes(x as string)))) errors.push(`manifest.intents: only "learning", "tapeout", "analog"`);
    if (!isObj(m.tapeout) || typeof m.tapeout.possible !== "boolean" || typeof m.tapeout.note !== "string" || !Array.isArray(m.tapeout.shuttles)) errors.push("manifest.tapeout: { possible, note, shuttles } required");
  }

  const supplies = isObj(d.supplies) ? d.supplies : null;
  if (!supplies || !Object.keys(supplies).length) errors.push("supplies: at least one supply required");
  else {
    for (const [k, s] of Object.entries(supplies)) {
      if (!isObj(s) || !isStr(s.label) || !isNum(s.nominal) || !isNum(s.max)) {
        errors.push(`supplies.${k}: { label, nominal, max } required`);
        continue;
      }
      if (!(s.nominal > 0)) errors.push(`supplies.${k}.nominal: must be above zero`);
      if (s.max < s.nominal) errors.push(`supplies.${k}: max ${s.max} V is below nominal ${s.nominal} V`);
      if (s.min !== undefined && (!isNum(s.min) || s.min > s.nominal)) errors.push(`supplies.${k}.min: a number not above nominal`);
    }
    if (!isStr(d.defaultSupply) || !(d.defaultSupply in supplies)) errors.push("defaultSupply: must name one of the supplies");
  }

  const ng = isObj(d.simulator) && isObj(d.simulator.ngspice) ? d.simulator.ngspice : null;
  const modelSets = ng && isObj(ng.modelSets) ? ng.modelSets : {};
  let cornerIds: string[] = [];
  if (!ng) errors.push("simulator.ngspice: object required");
  else {
    if (ng.minVersion !== undefined && !isNum(ng.minVersion)) errors.push("simulator.ngspice.minVersion: number");
    if (ng.init !== undefined && (!Array.isArray(ng.init) || !ng.init.every((x) => typeof x === "string"))) errors.push("simulator.ngspice.init: list of text");
    if (ng.plugins !== undefined) {
      if (!Array.isArray(ng.plugins)) errors.push("simulator.ngspice.plugins: list");
      else
        ng.plugins.forEach((p, i) => {
          if (!isObj(p) || !isStr(p.id) || p.kind !== "osdi" || !isStr(p.source) || !Array.isArray(p.compilerArgs)) errors.push(`simulator.ngspice.plugins[${i}]: { id, kind: "osdi", source, compilerArgs } required`);
          else if (p.source.includes("..")) errors.push(`simulator.ngspice.plugins[${i}].source: must stay inside the package`);
        });
    }
    if (!isObj(ng.corners) || !Object.keys(ng.corners).length) errors.push("simulator.ngspice.corners: at least one corner required");
    else {
      cornerIds = Object.keys(ng.corners);
      for (const [k, c] of Object.entries(ng.corners)) {
        if (!isObj(c) || !isStr(c.label) || !Array.isArray(c.lines) || !c.lines.every((x) => typeof x === "string")) errors.push(`simulator.ngspice.corners.${k}: { label, lines } required`);
        else for (const l of c.lines as string[]) if (/^\s*\.(control|shell|system)\b|^\s*!/i.test(l)) errors.push(`simulator.ngspice.corners.${k}: "${l}" runs commands and is not allowed`);
      }
    }
    if (!isStr(ng.defaultCorner) || !cornerIds.includes(ng.defaultCorner)) errors.push("simulator.ngspice.defaultCorner: must name one of the corners");
    const t = ng.temperature;
    if (!isObj(t) || !isNum(t.default) || !isNum(t.min) || !isNum(t.max) || t.min > t.default || t.default > t.max) errors.push("simulator.ngspice.temperature: { default, min, max } with min ≤ default ≤ max");
    for (const [k, set] of Object.entries(modelSets)) {
      if (!isObj(set)) {
        errors.push(`simulator.ngspice.modelSets.${k}: object required`);
        continue;
      }
      for (const r of (set.requires as unknown[]) ?? []) if (typeof r !== "string" || !(r in modelSets)) errors.push(`simulator.ngspice.modelSets.${k}.requires: "${String(r)}" is not a model set`);
      if (isObj(set.corners)) for (const c of Object.keys(set.corners)) if (!cornerIds.includes(c)) errors.push(`simulator.ngspice.modelSets.${k}.corners: "${c}" is not a corner`);
    }
    // Statistical model lines: per mode for the base models and for each model set.
    const statProblems = (at: string, v: unknown): void => {
      if (!isObj(v)) return void errors.push(`${at}: { lines?, corners?, replace? } required`);
      const lineList = (x: unknown, where: string) => {
        if (!Array.isArray(x) || !x.every(isStr)) return void errors.push(`${where}: list of lines required`);
        for (const l of x as string[]) if (/^\s*\.(control|shell|system)\b|^\s*!/i.test(l)) errors.push(`${where}: "${l}" runs commands and is not allowed`);
      };
      if (v.lines !== undefined) lineList(v.lines, `${at}.lines`);
      if (v.corners !== undefined) {
        if (!isObj(v.corners)) errors.push(`${at}.corners: { <corner>: [lines] } required`);
        else for (const [c, ls] of Object.entries(v.corners)) {
          if (!cornerIds.includes(c)) errors.push(`${at}.corners: "${c}" is not a corner`);
          lineList(ls, `${at}.corners.${c}`);
        }
      }
      if (v.replace !== undefined && (!Array.isArray(v.replace) || !(v.replace as unknown[]).every((r) => Array.isArray(r) && r.length === 2 && r.every(isStr)))) errors.push(`${at}.replace: [[from, to], ...] required`);
    };
    const MODES = ["both", "mismatch", "process"];
    for (const [k, set] of Object.entries(modelSets)) {
      if (!isObj(set) || set.monteCarlo === undefined) continue;
      if (!isObj(set.monteCarlo)) errors.push(`simulator.ngspice.modelSets.${k}.monteCarlo: { both?, mismatch?, process? } required`);
      else for (const [m, v] of Object.entries(set.monteCarlo)) {
        if (!MODES.includes(m)) errors.push(`simulator.ngspice.modelSets.${k}.monteCarlo: "${m}" is not a Monte Carlo mode (both, mismatch, process)`);
        else statProblems(`simulator.ngspice.modelSets.${k}.monteCarlo.${m}`, v);
      }
    }
    if (ng.monteCarlo !== undefined && (!isObj(ng.monteCarlo) || !isStr(ng.monteCarlo.varies))) errors.push("simulator.ngspice.monteCarlo: { varies, lines?, replace?, modes? }");
    else if (isObj(ng.monteCarlo)) {
      const mc = ng.monteCarlo;
      if (mc.lines !== undefined || mc.replace !== undefined) statProblems("simulator.ngspice.monteCarlo", { lines: mc.lines, replace: mc.replace });
      if (mc.modes !== undefined) {
        if (!isObj(mc.modes) || !Object.keys(mc.modes).length) errors.push("simulator.ngspice.monteCarlo.modes: { both?, mismatch?, process? } with at least one mode");
        else for (const [m, v] of Object.entries(mc.modes)) {
          const at = `simulator.ngspice.monteCarlo.modes.${m}`;
          if (!MODES.includes(m)) errors.push(`simulator.ngspice.monteCarlo.modes: "${m}" is not a Monte Carlo mode (both, mismatch, process)`);
          else if (!isObj(v) || !isStr(v.varies)) errors.push(`${at}: { varies, lines?, corners?, replace?, deviceParams? } required`);
          else {
            statProblems(at, v);
            if (v.deviceParams !== undefined && (!isObj(v.deviceParams) || !Object.values(v.deviceParams).every(isStr))) errors.push(`${at}.deviceParams: { <device id>: "text" } required`);
            if (v.note !== undefined && !isStr(v.note)) errors.push(`${at}.note: text required`);
          }
        }
      }
      if (mc.defaultMode !== undefined && !(isStr(mc.defaultMode) && isObj(mc.modes) && mc.defaultMode in mc.modes)) errors.push("simulator.ngspice.monteCarlo.defaultMode: name one of the package's modes");
    }
    if (ng.mismatch !== undefined && (!isObj(ng.mismatch) || !Array.isArray(ng.mismatch.replace) || !(ng.mismatch.replace as unknown[]).every((r) => Array.isArray(r) && r.length === 2 && r.every(isStr)))) errors.push("simulator.ngspice.mismatch: { replace: [[from, to], ...] }");
  }

  const ids = new Set<string>();
  if (!Array.isArray(d.devices) || !d.devices.length) errors.push("devices: at least one device required");
  else
    d.devices.forEach((dev, i) => {
      const at = `devices[${i}]${isObj(dev) && isStr(dev.id) ? ` (${dev.id})` : ""}`;
      if (!isObj(dev)) return void errors.push(`${at}: object required`);
      if (!isStr(dev.id)) errors.push(`${at}.id: text required`);
      else if (ids.has(dev.id)) errors.push(`${at}.id: "${dev.id}" is used twice`);
      else ids.add(dev.id);
      if (!KINDS.includes(dev.kind as DeviceKind)) return void errors.push(`${at}.kind: one of ${KINDS.join(", ")}`);
      if (!isStr(dev.label)) errors.push(`${at}.label: text required`);
      if (typeof dev.description !== "string") errors.push(`${at}.description: text required`);
      if (!supplies || !isStr(dev.supply) || !(dev.supply in supplies)) errors.push(`${at}.supply: must name one of the supplies`);
      const pins = Array.isArray(dev.pins) ? dev.pins : [];
      if (!pins.length) errors.push(`${at}.pins: list required`);
      const names = new Set<string>();
      const roles = new Set<string>();
      for (const p of pins) {
        if (!isObj(p) || !isStr(p.name) || !ROLES.includes(p.role as PinRole)) {
          errors.push(`${at}.pins: each pin needs a name and a role (${ROLES.join(", ")})`);
          continue;
        }
        if (names.has(p.name)) errors.push(`${at}.pins: "${p.name}" is used twice`);
        names.add(p.name);
        roles.add(p.role as string);
      }
      for (const r of REQUIRED_ROLES[dev.kind as DeviceKind]) if (!roles.has(r)) errors.push(`${at}.pins: a ${dev.kind} needs a "${r}" pin`);
      if (!isObj(dev.params)) errors.push(`${at}.params: object required (may be empty)`);
      else for (const [k, p] of Object.entries(dev.params)) checkParam(`${at}.params.${k}`, p, errors);
      if (dev.sizePairs !== undefined) checkSizePairs(`${at}.sizePairs`, dev.sizePairs, isObj(dev.params) ? dev.params : {}, errors);
      if (!isStr(dev.spice)) errors.push(`${at}.spice: template required`);
      else {
        if (!dev.spice.includes("{name}")) errors.push(`${at}.spice: must contain {name}`);
        for (const mm of dev.spice.matchAll(/\{pin\.([^}]+)\}/g)) if (!names.has(mm[1])) errors.push(`${at}.spice: {pin.${mm[1]}} is not one of the pins`);
        for (const n of names) if (!dev.spice.includes(`{pin.${n}}`)) errors.push(`${at}.spice: pin "${n}" is never connected ({pin.${n}} missing)`);
        if (/\n/.test(dev.spice)) errors.push(`${at}.spice: must be one line`);
      }
      if (!isObj(dev.ratings)) errors.push(`${at}.ratings: object required`);
      else {
        const mos = dev.kind === "nmos" || dev.kind === "pmos";
        if (mos && (!isNum(dev.ratings.vgsMax) || !isNum(dev.ratings.vdsMax))) errors.push(`${at}.ratings: a transistor needs vgsMax and vdsMax`);
        if (!mos && dev.kind !== "npn" && dev.kind !== "pnp" && dev.ratings.vMax !== undefined && !isNum(dev.ratings.vMax)) errors.push(`${at}.ratings.vMax: number`);
      }
      if (dev.models !== undefined) {
        if (!Array.isArray(dev.models)) errors.push(`${at}.models: list of model set names`);
        else for (const s of dev.models) if (typeof s !== "string" || !(s in modelSets)) errors.push(`${at}.models: "${String(s)}" is not a model set`);
      }
      if (dev.op !== undefined && (!isObj(dev.op) || !isObj(dev.op.values))) errors.push(`${at}.op: { values } required`);
    });

  if (!isObj(d.defaultDevices)) errors.push("defaultDevices: object required");
  else {
    for (const [k, v] of Object.entries(d.defaultDevices)) if (typeof v !== "string" || !ids.has(v)) errors.push(`defaultDevices.${k}: "${String(v)}" is not a device`);
    const devs = Array.isArray(d.devices) ? (d.devices as Record<string, unknown>[]) : [];
    for (const k of ["nmos", "pmos"]) if (devs.some((x) => isObj(x) && x.kind === k) && !(k in d.defaultDevices)) errors.push(`defaultDevices.${k}: required when the package has a ${k}`);
  }
  if (d.rules !== undefined) {
    if (!isObj(d.rules) || !isObj(d.rules.bulk)) errors.push("rules: { bulk } required");
    else for (const [k, r] of Object.entries(d.rules.bulk)) if (!isObj(r) || (r.mustConnectTo !== "ground" && r.mustConnectTo !== "supply") || !isStr(r.fix)) errors.push(`rules.bulk.${k}: { mustConnectTo: "ground" | "supply", fix }`);
  }
  if (d.sources !== undefined) {
    if (!Array.isArray(d.sources)) errors.push("sources: list");
    else
      d.sources.forEach((s, i) => {
        if (!isObj(s) || (s.type !== "tar.zst" && s.type !== "files") || !isStr(s.dest)) return void errors.push(`sources[${i}]: { type: "tar.zst" | "files", dest } required`);
        const url = (s.url ?? s.baseUrl) as unknown;
        if (!isStr(url) || !/^https:\/\//.test(url)) errors.push(`sources[${i}]: an https:// url or baseUrl is required`);
        if ((s.dest as string).includes("..")) errors.push(`sources[${i}].dest: must stay inside the package`);
        if (s.type === "files" && (!Array.isArray(s.files) || !s.files.length)) errors.push(`sources[${i}].files: list required`);
      });
  }
  if (errors.length) return { ok: false, errors };

  // Fill in the optional lists so the rest of the app can rely on them.
  const pdk = structuredClone(d) as unknown as Pdk;
  pdk.simulator.ngspice.init ??= [];
  pdk.simulator.ngspice.plugins ??= [];
  pdk.simulator.ngspice.minVersion ??= 44;
  pdk.rules ??= {
    bulk: {
      nmos: { mustConnectTo: "ground", fix: "Connect the bulk (B) pin of this NMOS to ground." },
      pmos: { mustConnectTo: "supply", fix: "Connect the bulk (B) pin of this PMOS to the supply (VDD)." },
    },
  };
  pdk.sources ??= [];
  return { ok: true, pdk };
}

// ---------- package templates ----------

const BULK_RULES: Pdk["rules"] = {
  bulk: {
    nmos: { mustConnectTo: "ground", fix: "Connect the bulk (B) pin of this NMOS to ground." },
    pmos: { mustConnectTo: "supply", fix: "Connect the bulk (B) pin of this PMOS to the supply (VDD)." },
  },
};

const MOS_PINS: PdkDevice["pins"] = [
  { name: "d", role: "drain" },
  { name: "g", role: "gate" },
  { name: "s", role: "source" },
  { name: "b", role: "bulk" },
];

const p = (label: string, unit: string, def: number, min: number, max: number, step: number, integer = false): PdkParam => ({ label, unit, default: def, min, max, step, ...(integer ? { integer: true } : {}) });

const MOS_OP = (element: string, id = "id"): PdkDevice["op"] => ({
  element,
  values: { id, vgs: "vgs", vds: "vds", vth: "vth", vov: "vgs - vth", gm: "gm", gds: "gds", gm_id: `gm / ${id}` },
});

function corners(labels: Record<string, string>, line: (id: string) => string[]): Pdk["simulator"]["ngspice"]["corners"] {
  return Object.fromEntries(Object.entries(labels).map(([id, label]) => [id, { label, lines: line(id) }]));
}

const FIVE_CORNERS = { tt: "Typical", ff: "Fast", ss: "Slow", sf: "Slow NMOS, fast PMOS", fs: "Fast NMOS, slow PMOS" };

const IHP_SG13CMOS5L: Pdk = {
  format: "latchworks.pdk/0",
  id: "ihp-sg13cmos5l",
  version: "0.1.0-template",
  manifest: {
    name: "IHP SG13CMOS5L",
    foundry: "IHP Microelectronics",
    node: "130 nm CMOS (5 metal)",
    licence: "Apache-2.0 (transistor models: PSP 103 under the NXP / CEA-Leti licence)",
    upstream: "https://github.com/IHP-GmbH/IHP-Open-PDK",
    summary: "The CMOS-only, five-metal variant of IHP's 130 nm process: the SG13G2 transistors without the bipolar module. Template package: check the model URLs against the upstream release before use.",
    goodFor: ["Low-cost CMOS tape-outs", "Low-voltage (1.2 V) analog and logic", "Teaching with a real open process"],
    intents: ["tapeout", "analog"],
    tapeout: { possible: true, note: "Through IHP's open MPW shuttles when the CMOS-only flavour is offered.", shuttles: [{ name: "IHP Open-Silicon MPW", url: "https://dk.ihp-microelectronics.com/OpenSourceRequest.php" }] },
  },
  supplies: { core: { label: "1.2 V core", nominal: 1.2, max: 1.32 }, io: { label: "3.3 V I/O", nominal: 3.3, max: 3.6 } },
  defaultSupply: "core",
  defaultDevices: { nmos: "sg13_lv_nmos", pmos: "sg13_lv_pmos" },
  devices: [
    { id: "sg13_lv_nmos", kind: "nmos", label: "NMOS 1.2 V", description: "Low-voltage 1.2 V n-channel transistor.", supply: "core", pins: MOS_PINS, params: { w: p("Width", "um", 0.5, 0.15, 10, 0.01), l: p("Length", "um", 0.13, 0.13, 10, 0.01), ng: p("Fingers", "", 1, 1, 64, 1, true), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sg13_lv_nmos w={w}u l={l}u ng={ng} m={m}", ratings: { vgsMax: 1.32, vdsMax: 1.32 }, op: MOS_OP("n.{x}.nsg13_lv_nmos", "ids") },
    { id: "sg13_lv_pmos", kind: "pmos", label: "PMOS 1.2 V", description: "Low-voltage 1.2 V p-channel transistor.", supply: "core", pins: MOS_PINS, params: { w: p("Width", "um", 1, 0.15, 10, 0.01), l: p("Length", "um", 0.13, 0.13, 10, 0.01), ng: p("Fingers", "", 1, 1, 64, 1, true), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sg13_lv_pmos w={w}u l={l}u ng={ng} m={m}", ratings: { vgsMax: 1.32, vdsMax: 1.32 }, op: MOS_OP("n.{x}.nsg13_lv_pmos", "ids") },
    { id: "sg13_hv_nmos", kind: "nmos", label: "NMOS 3.3 V", description: "Thick-oxide 3.3 V n-channel transistor.", supply: "io", pins: MOS_PINS, params: { w: p("Width", "um", 1, 0.3, 10, 0.01), l: p("Length", "um", 0.45, 0.45, 10, 0.01), ng: p("Gates", "", 1, 1, 64, 1, true), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sg13_hv_nmos w={w}u l={l}u ng={ng} m={m}", ratings: { vgsMax: 3.6, vdsMax: 3.6 }, models: ["moshv"], op: MOS_OP("n.{x}.nsg13_hv_nmos", "ids") },
    { id: "sg13_hv_pmos", kind: "pmos", label: "PMOS 3.3 V", description: "Thick-oxide 3.3 V p-channel transistor.", supply: "io", pins: MOS_PINS, params: { w: p("Width", "um", 2, 0.3, 10, 0.01), l: p("Length", "um", 0.4, 0.4, 10, 0.01), ng: p("Gates", "", 1, 1, 64, 1, true), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sg13_hv_pmos w={w}u l={l}u ng={ng} m={m}", ratings: { vgsMax: 3.6, vdsMax: 3.6 }, models: ["moshv"], op: MOS_OP("n.{x}.nsg13_hv_pmos", "ids") },
    { id: "rppd", kind: "resistor", label: "Poly resistor 260 Ω/sq", description: "P+ poly resistor.", supply: "core", pins: [{ name: "p", role: "plus" }, { name: "n", role: "minus" }, { name: "b", role: "substrate" }], params: { w: p("Width", "um", 0.5, 0.5, 100, 0.01), l: p("Length", "um", 5, 0.5, 2000, 0.01), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.p} {pin.n} {pin.b} rppd w={w}e-6 l={l}e-6 m={m}", ratings: { vMax: 3.6 }, models: ["res"], display: "{w}/{l}" },
    { id: "cap_cmim", kind: "capacitor", label: "MIM capacitor 1.5 fF/um2", description: "Metal-insulator-metal capacitor.", supply: "core", pins: [{ name: "p", role: "plus" }, { name: "n", role: "minus" }], params: { w: p("Width", "um", 7, 1.14, 1000, 0.01), l: p("Length", "um", 7, 1.14, 1000, 0.01), m: p("Multiplier", "", 1, 1, 1000, 1, true) }, spice: "X{name} {pin.p} {pin.n} cap_cmim w={w}u l={l}u m={m}", ratings: { vMax: 3.6 }, models: ["cap"], display: "{w}x{l}" },
  ],
  simulator: {
    ngspice: {
      minVersion: 44,
      init: [],
      plugins: [{ id: "psp103", kind: "osdi", source: "verilog-a/psp103/psp103.va", compilerArgs: ["-D__NGSPICE__", "--target_cpu", "generic"] }],
      corners: corners(FIVE_CORNERS, (c) => [`.lib "{models}/cornerMOSlv.lib" mos_${c}`]),
      modelSets: {
        moshv: { corners: Object.fromEntries(Object.keys(FIVE_CORNERS).map((c) => [c, [`.lib "{models}/cornerMOShv.lib" mos_${c}`]])) },
        res: { corners: Object.fromEntries(Object.keys(FIVE_CORNERS).map((c) => [c, [`.lib "{models}/cornerRES.lib" res_${c === "ff" ? "bcs" : c === "ss" ? "wcs" : "typ"}`]])) },
        cap: { corners: Object.fromEntries(Object.keys(FIVE_CORNERS).map((c) => [c, [`.lib "{models}/cornerCAP.lib" cap_${c === "ff" ? "bcs" : c === "ss" ? "wcs" : "typ"}`]])) },
      },
      defaultCorner: "tt",
      temperature: { default: 27, min: -40, max: 125 },
      monteCarlo: { varies: "process, around the typical process (the corner is not used)", lines: ['.lib "{models}/cornerMOSlv.lib" mos_tt_stat'] },
    },
  },
  rules: BULK_RULES,
  sources: [
    {
      type: "files",
      baseUrl: "https://raw.githubusercontent.com/IHP-GmbH/IHP-Open-PDK/main/ihp-sg13cmos5l/libs.tech/ngspice/models/",
      files: ["cornerMOSlv.lib", "cornerMOShv.lib", "cornerRES.lib", "cornerCAP.lib"],
      dest: "models",
    },
  ],
};

const ASAP7: Pdk = {
  format: "latchworks.pdk/0",
  id: "asap7",
  version: "1.7.0-template",
  manifest: {
    name: "ASAP7 (teaching)",
    foundry: "Arizona State University / ARM (predictive)",
    node: "7 nm FinFET (predictive)",
    licence: "BSD-3-Clause",
    upstream: "https://github.com/The-OpenROAD-Project/asap7",
    summary: "A predictive 7 nm FinFET process for teaching and research: realistic FinFET behaviour (quantised width in fins) with BSIM-CMG models. It cannot be manufactured. Template package: place the BSIM-CMG model cards in the models folder.",
    goodFor: ["Learning FinFET design", "Comparing planar and FinFET sizing", "Research on advanced-node circuits"],
    intents: ["learning"],
    tapeout: { possible: false, note: "No. ASAP7 is a predictive process that no foundry makes.", shuttles: [] },
  },
  supplies: { core: { label: "0.7 V core", nominal: 0.7, max: 0.77 } },
  defaultSupply: "core",
  defaultDevices: { nmos: "nmos_rvt", pmos: "pmos_rvt" },
  devices: (["rvt", "lvt", "slvt"] as const).flatMap((vt) =>
    (["nmos", "pmos"] as const).map(
      (kind): PdkDevice => ({
        id: `${kind}_${vt}`,
        kind,
        label: `${kind.toUpperCase()} ${vt.toUpperCase()} FinFET`,
        description: `${vt === "rvt" ? "Regular" : vt === "lvt" ? "Low" : "Super-low"} threshold ${kind === "nmos" ? "n" : "p"}-channel FinFET; width comes in whole fins.`,
        supply: "core",
        pins: MOS_PINS,
        // Width is quantised: W = nfin × 27 nm effective; "w" mirrors it for sizing tools.
        params: { w: { label: "Width", unit: "um", default: 0.054, choices: [0.027, 0.054, 0.081, 0.108, 0.135, 0.162, 0.216, 0.27, 0.54, 1.08] }, l: { label: "Length", unit: "um", default: 0.007, choices: [0.007] }, m: p("Multiplier", "", 1, 1, 1000, 1, true) },
        spice: `N{name} {pin.d} {pin.g} {pin.s} {pin.b} ${kind}_${vt} l={l}u nfin={floor(w/0.027+0.5)} m={m}`,
        ratings: { vgsMax: 0.77, vdsMax: 0.77 },
        display: "{w}/{l}",
        op: MOS_OP(`{element}`, "ids"),
      }),
    ),
  ),
  simulator: {
    ngspice: {
      minVersion: 44,
      init: [],
      plugins: [{ id: "bsimcmg", kind: "osdi", source: "verilog-a/bsimcmg/bsimcmg.va", compilerArgs: ["-D__NGSPICE__", "--target_cpu", "generic"] }],
      corners: corners({ tt: "Typical", ff: "Fast", ss: "Slow" }, (c) => [`.include "{models}/7nm_${c.toUpperCase()}.pm"`]),
      defaultCorner: "tt",
      temperature: { default: 25, min: -40, max: 125 },
    },
  },
  rules: BULK_RULES,
  sources: [{ type: "files", baseUrl: "https://raw.githubusercontent.com/The-OpenROAD-Project/asap7/master/asap7PDK_r1p7/models/hspice/", files: ["7nm_TT.pm", "7nm_FF.pm", "7nm_SS.pm"], dest: "models" }],
};

const FREEPDK45: Pdk = {
  format: "latchworks.pdk/0",
  id: "freepdk45",
  version: "1.4.0-template",
  manifest: {
    name: "FreePDK45 (teaching)",
    foundry: "NC State University (predictive)",
    node: "45 nm CMOS (predictive)",
    licence: "Apache-2.0",
    upstream: "https://eda.ncsu.edu/freepdk/freepdk45/",
    summary: "The classic 45 nm teaching process from NC State, with predictive BSIM4 models. Ideal for coursework and comparing results with textbooks; it cannot be manufactured. Template package: place the NCSU model cards in the models folder.",
    goodFor: ["Coursework and textbook exercises", "Digital and analog teaching", "Quick what-if studies"],
    intents: ["learning"],
    tapeout: { possible: false, note: "No. FreePDK45 is a predictive process that no foundry makes.", shuttles: [] },
  },
  supplies: { core: { label: "1.1 V core", nominal: 1.1, max: 1.2 } },
  defaultSupply: "core",
  defaultDevices: { nmos: "nmos_vtg", pmos: "pmos_vtg" },
  devices: [
    ...(["vtg", "vtl", "vth"] as const).flatMap((vt) =>
      (["nmos", "pmos"] as const).map(
        (kind): PdkDevice => ({
          id: `${kind}_${vt}`,
          kind,
          label: `${kind.toUpperCase()} ${vt === "vtg" ? "standard" : vt === "vtl" ? "low" : "high"} VT`,
          description: `${vt === "vtg" ? "Standard" : vt === "vtl" ? "Low" : "High"} threshold ${kind === "nmos" ? "n" : "p"}-channel transistor (BSIM4).`,
          supply: "core",
          pins: MOS_PINS,
          params: { w: p("Width", "um", kind === "nmos" ? 0.09 : 0.18, 0.09, 100, 0.005), l: p("Length", "um", 0.05, 0.05, 10, 0.005), m: p("Multiplier", "", 1, 1, 1000, 1, true) },
          spice: `M{name} {pin.d} {pin.g} {pin.s} {pin.b} ${kind.toUpperCase()}_${vt.toUpperCase()} W={w}u L={l}u m={m}`,
          ratings: { vgsMax: 1.2, vdsMax: 1.2 },
          op: MOS_OP("{element}"),
        }),
      ),
    ),
  ],
  simulator: {
    ngspice: {
      minVersion: 40,
      init: ["set ngbehavior=hsa"],
      plugins: [],
      corners: corners({ tt: "Typical", ff: "Fast", ss: "Slow" }, (c) => {
        const dir = c === "tt" ? "models_nom" : `models_${c}`;
        return ["VTG", "VTL", "VTH"].flatMap((vt) => [`.include "{models}/${dir}/NMOS_${vt}.inc"`, `.include "{models}/${dir}/PMOS_${vt}.inc"`]);
      }),
      defaultCorner: "tt",
      temperature: { default: 27, min: -40, max: 125 },
    },
  },
  rules: BULK_RULES,
  sources: [],
};

/** Package templates for processes that are not bundled, ready to export as pdk.json. */
export const COMMUNITY_PDK_PRESETS: Record<string, Pdk> = {
  [IHP_SG13CMOS5L.id]: IHP_SG13CMOS5L,
  [ASAP7.id]: ASAP7,
  [FREEPDK45.id]: FREEPDK45,
};

/** A preset as the text of a pdk.json file. */
export function presetJson(id: string): string {
  const pdk = COMMUNITY_PDK_PRESETS[id];
  if (!pdk) throw new Error(`No PDK template called "${id}".`);
  return JSON.stringify(pdk, null, 2) + "\n";
}
