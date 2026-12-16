// MCP tools for simulation and verification: running a simulation and the spec matrix, gm/ID
// sizing, the optimizer, sensitivity and noise analysis, and the analog lint.

import { parseQuantity, patchProject, resolveDevice, tunablePartKeys, type PatchOp } from "../core/agent-ops.ts";
import { lintInputFromPlots, runAnalogLint } from "../core/analog-lint.ts";
import { sizeFromGmidNgspice, inversionRegion } from "../core/gmid.ts";
import { optimizeCircuit, worstCaseMetrics, type OptObjective, type OptParam, type OptSpecConstraint } from "../core/optimizer.ts";
import { analyzeDeviceNoise, buildTornadoRows, runSensitivity } from "../core/sensitivity.ts";
import { enabledAnalyses } from "../core/model/analyses.ts";
import { designVarReferences, toCircuit } from "../core/model/circuit.ts";
import { chipScope } from "../core/chip-parts.ts";
import type { PdkParam } from "../core/pdk.ts";
import { passiveSizeProblem, passiveText, passiveValue } from "../core/passive-size.ts";
import { atSupply, supplyVolts, contextOf, finishRun, keepsSweepPlots, measureAll, passes, pendingRun, measurementNote, planMatrix, summarise, sweepWideSpecs, SWEEP_WIDE_KINDS, unitOf, type RunResult } from "../app/src/model/specs.ts";
import { cellPorts, type Env } from "../core/model/symbols.ts";
import { activeTestbench, listTestbenches, switchTestbench } from "../app/src/model/testbenches.ts";
import type { Cell, Measurement, Part, Project, SupplyLevel } from "../core/model/types.ts";
import type { PlotData } from "../app/src/bridge.ts";
import type { LayoutCell } from "../core/layout.ts";
import type { SimulatorEngine } from "../core/simulators.ts";
import { simulationVersions } from "../core/versions-node.ts";
import { postLayout, runPlannedHeadless, type PexKind, type PostLayout } from "./cli.ts";
import { magicPexUnavailableReason } from "../core/signoff.ts";
import { loadPullOfPlots, loadPullSummary, phaseNoiseSummary } from "../app/src/model/rf-results.ts";
import { pinsNote, type ToolDef, defTool, ToolError, sig, num, optNum, target, cellArg, runtimeOf, replaceCell, presence, projectFolderOf, simulateCell, withDeviceOp, measureByName, quickFigures, signalStats, opTable, customMeasure } from "./mcp-core.ts";

/** Spec kinds read over every run of a power sweep at once, not run by run. */
const SWEEP_WIDE = SWEEP_WIDE_KINDS;
/** At most this many runs are listed one by one in run_sim's reply. */
const PER_RUN_MAX = 25;

/** The plots of each run of a sweep or Monte Carlo, in order, with the run's label. */
export function runGroups(plots: PlotData[]): { label: string; plots: PlotData[] }[] {
  const groups = new Map<number, { label: string; plots: PlotData[] }>();
  for (const p of plots) {
    // A run's label already names both values of a two-level sweep.
    const run = (p as PlotData & { run?: { index: number; label: string } }).run;
    const i = run?.index ?? -1;
    if (!groups.has(i)) groups.set(i, { label: run?.label ?? "", plots: [] });
    groups.get(i)!.plots.push(p);
  }
  return [...groups.values()];
}

/** Each measurement's worst value over the runs (furthest outside, or least inside, its limits) and the run it came from. A measurement without limits has no worst: it keeps the first run's value (`perRun` has the others). */
export function worstOfRuns(ms: Measurement[], runs: { label: string; meas: ReturnType<typeof measureByName> }[]) {
  const values: Record<string, number | null> = {};
  const why: Record<string, string> = {};
  const worstRun: Record<string, string> = {};
  const notes: Record<string, string> = {};
  const score = (m: Measurement, v: number) => (m.min === undefined && m.max === undefined ? 0 : Math.max(m.min === undefined ? -Infinity : m.min - v, m.max === undefined ? -Infinity : v - m.max));
  for (const m of ms) {
    let best: { v: number | null; label: string; s: number; note?: string } | null = null;
    for (const r of runs) {
      const v = r.meas.values[m.name] ?? null;
      const s = v === null ? Infinity : score(m, v);
      if (!best || s > best.s) best = { v, label: r.label, s, note: r.meas.notes?.[m.name] };
      if (v === null && r.meas.why[m.name] && !why[m.name]) why[m.name] = `${r.label}: ${r.meas.why[m.name]}`;
    }
    values[m.name] = best?.v ?? null;
    // The worst run's caveat, else the first run's that has one: a value without limits keeps the
    // first run's, and another run's may answer a later edge (`perRun` shows its value).
    const noted = best?.note ? { label: best.label, note: best.note } : runs.map((r) => ({ label: r.label, note: r.meas.notes?.[m.name] })).find((r) => r.note);
    if (noted?.note) notes[m.name] = noted.label ? `${noted.label}: ${noted.note}` : noted.note;
    if (best && (m.min !== undefined || m.max !== undefined || best.v === null)) worstRun[m.name] = best.label;
  }
  return { values, why, notes, worstRun };
}

function specRows(cell: Cell, runs: RunResult[]) {
  const ms = cell.specs!.measurements;
  const s = summarise(ms, runs);
  const limited = ms.filter((m) => m.min !== undefined || m.max !== undefined);
  const ok = runs.filter((r) => r.status === "ok" && limited.every((m) => !(m.id in r.values) || passes(m, r.values[m.id] ?? null))).length;
  const rows = s.rows.map((row) => {
    const m = ms.find((x) => x.id === row.id)!;
    return { name: m.name, unit: unitOf(m), min: sig(row.min), typ: sig(row.typ), max: sig(row.max), limits: { min: m.min, max: m.max }, status: row.status, passed: row.passed, failed: row.failed, worst: row.worst ? (row.worst.value === null ? `${row.worst.label} (no value: ${row.worst.why ?? "the measurement could not be read from this run"})` : `${row.worst.label} (${sig(row.worst.value)})`) : null, cpk: sig(row.cpk, 3), ...(row.note ? { note: `${row.note.label}: ${row.note.text}` } : {}) };
  });
  return { verdict: s.verdict, tone: s.tone, yieldPct: runs.length ? sig((100 * ok) / runs.length, 4) : 0, rows };
}

/**
 * The part a target names and the cell that holds it: "M1.w" in the cell itself, "XA/CC.w" in the
 * cell its block XA places (and so in every use of that cell), at any depth. A string says why not.
 */
function partOfTarget(project: Project, cell: Cell, targetName: string): { owner: Cell; part: Part; key: string } | string {
  const dot = targetName.lastIndexOf(".");
  const path = targetName.slice(0, dot).split("/");
  let owner = cell;
  for (const step of path.slice(0, -1)) {
    const block = owner.parts.find((x) => x.kind === "block" && x.name.toLowerCase() === step.toLowerCase());
    const child = block?.kind === "block" ? project.cells.find((c) => c.id === block.cell) : undefined;
    if (!child) return `${owner.name} has no block "${step}"${owner.parts.some((x) => x.kind === "block") ? ` (it has ${owner.parts.filter((x) => x.kind === "block").map((x) => x.name).join(", ")})` : ""}.`;
    owner = child;
  }
  const name = path[path.length - 1];
  const part = owner.parts.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (!part) return `${owner.name} has no part "${name}" (it has ${owner.parts.filter((x) => x.kind === "device" || x.kind === "res" || x.kind === "cap" || x.kind === "vsource" || x.kind === "isource" || x.kind === "block").map((x) => x.name).join(", ")}).`;
  return { owner, part, key: targetName.slice(dot + 1) };
}

/** Refuses a knob ("M1.w", "M1+M2.w") whose part is missing or has no such number to move; a variable is checked by its caller. */
function checkKnob(project: Project, cell: Cell, pdk: Env["pdk"], target: string) {
  if (target.startsWith("var:") || target.indexOf(".") < 0) return;
  for (const one of expandTarget(target)) {
    const found = partOfTarget(project, cell, one);
    if (typeof found === "string") throw new ToolError(`${target}: ${found}`);
    const bad = targetKeyProblem(project, pdk, found);
    if (bad) throw new ToolError(`${target}: ${bad}`);
  }
}

/** Why a knob's key names nothing on its part (a device parameter it lacks, a field it has no number in), else null. */
function targetKeyProblem(project: Project, pdk: Env["pdk"], found: { owner: Cell; part: Part; key: string }): string | null {
  const { part, key } = found;
  let keys: string[];
  if (part.kind === "device") keys = Object.keys(pdk.devices.find((d) => d.id === part.device)?.params ?? {});
  else if (part.kind === "block") {
    const child = project.cells.find((c) => c.id === part.cell);
    keys = [...Object.keys(child?.params ?? {}), ...Object.keys(project.params ?? {})];
  } else keys = tunablePartKeys(part.kind);
  if (keys.includes(key)) return null;
  const near = keys.find((k) => k.toLowerCase() === key.toLowerCase());
  return `${part.name} (${part.kind === "device" ? part.device : part.kind}) has no "${key}" to tune${near ? ` (did you mean ${near}?)` : ""}${keys.length ? `: it has ${keys.join(", ")}` : ""}.`;
}

/**
 * A package resistor's or capacitor's value as a knob ("CC.value", "RZ.value", as it was added by
 * value): its length at its present width and multiplier, which the value follows (R and C are
 * affine in l by the package's model), the value's bounds turned into lengths and kept within l's
 * limits. Null for any other target.
 */
export function passiveValueKnob(project: Project, cell: Cell, pdk: Env["pdk"], target: string, bounds?: { min: number; max: number; initial?: number; step?: number }): { target: string; min?: number; max?: number; initial?: number; step?: number; problem?: string; note: string } | null {
  const dot = target.lastIndexOf(".");
  if (dot < 0 || target.slice(dot + 1).toLowerCase() !== "value" || target.startsWith("var:") || target.slice(0, dot).includes("+")) return null;
  const found = partOfTarget(project, cell, target);
  if (typeof found === "string" || found.part.kind !== "device") return null;
  const part = found.part;
  const dev = pdk.devices.find((d) => d.id === part.device);
  if (!dev || (dev.kind !== "resistor" && dev.kind !== "capacitor") || !dev.params.l || passiveSizeProblem(pdk, dev.id)) return null;
  // Every parameter a number (a width written as an expression is not known here: no mapping).
  const params = Object.fromEntries(Object.entries(part.params ?? {}).map(([k, v]) => [k, typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN])) as Record<string, number>;
  if (Object.values(params).some((v) => !Number.isFinite(v))) return null;
  const lDef = dev.params.l;
  const lo = lDef.min ?? 0.1, hi = lDef.max ?? 1000;
  const v1 = passiveValue(pdk, dev.id, { ...params, l: lo }), v2 = passiveValue(pdk, dev.id, { ...params, l: hi });
  if (v1 === null || v2 === null || !(v2 > v1)) return null;
  const lOf = (v: number) => Math.min(hi, Math.max(lo, lo + ((v - v1) * (hi - lo)) / (v2 - v1)));
  const at = `w = ${params.w ?? dev.params.w?.default} µm${(params.m ?? 1) > 1 ? ` and m = ${params.m}` : ""}`;
  const lTarget = `${target.slice(0, dot)}.l`;
  if (!bounds) return { target: lTarget, note: `${target} is tuned as ${lTarget} at ${at}: its value follows the length.` };
  const min = Number(lOf(bounds.min).toPrecision(6)), max = Number(lOf(bounds.max).toPrecision(6));
  // A range the length cannot span at this width (both bounds past one end, or written without its unit's power).
  if (bounds.max > bounds.min && !(max > min)) {
    return { target: lTarget, note: "", problem: `${target} cannot span ${passiveText(dev.kind, bounds.min)} to ${passiveText(dev.kind, bounds.max)} at ${at}: its length reaches ${passiveText(dev.kind, v1)} to ${passiveText(dev.kind, v2)}. Give bounds within that range, or change its width${dev.params.m ? " or m" : ""} first.` };
  }
  // A step in Ω or F is the same step in length (the value is affine in l), on the package's grid.
  const lStep = lDef.step && lDef.step > 0 ? lDef.step : 0;
  const stepRaw = bounds.step !== undefined && bounds.step > 0 ? (bounds.step * (hi - lo)) / (v2 - v1) : undefined;
  const step = stepRaw === undefined ? undefined : lStep ? Math.max(1, Math.round(stepRaw / lStep)) * lStep : stepRaw;
  const clipped = lOf(bounds.min) <= lo && bounds.min < v1 || lOf(bounds.max) >= hi && bounds.max > v2;
  return {
    target: lTarget, min, max, ...(bounds.initial !== undefined ? { initial: Number(lOf(bounds.initial).toPrecision(6)) } : {}), ...(step !== undefined ? { step: Number(step.toPrecision(6)) } : {}),
    note: `${target} is tuned as ${lTarget} at ${at}: ${passiveText(dev.kind, bounds.min)} to ${passiveText(dev.kind, bounds.max)} is l = ${min} to ${max} µm${clipped ? `, kept within l's limits (${passiveText(dev.kind, v1)} to ${passiveText(dev.kind, v2)} at this width)` : ""}.`,
  };
}

/** "M1+M2.w" names one knob that moves M1.w and M2.w together (a matched pair stays matched); "M1.w" names one. */
export function expandTarget(t: string): string[] {
  const dot = t.lastIndexOf(".");
  if (t.startsWith("var:") || dot < 0 || !t.slice(0, dot).includes("+")) return [t];
  // "XA/M1+M2.w": a name without a block path is in the first one's block.
  const names = t.slice(0, dot).split("+").map((x) => x.trim());
  const path = names[0].includes("/") ? names[0].slice(0, names[0].lastIndexOf("/") + 1) : "";
  return names.map((x) => `${x.includes("/") ? x : path + x}${t.slice(dot)}`);
}

/**
 * The knobs a sensitivity run ranks when none are given: every MOS transistor's w and l, and every
 * resistor and capacitor on the chip (a package resistor's l, a package capacitor's w, an ideal
 * one's value). Other devices (bipolars, diodes, varactors) are left to `params`.
 * Two transistors of one device and size on the same gate or source net are one knob ("M1+M2.w"),
 * so a differential pair or a mirror half stays matched; a package passive pair likewise. Matched
 * pairs come first, then the passives, then the other transistors; `left` lists what did not fit.
 */
export function defaultSensitivityTargets(cell: Cell, env: Env, max = 24): { targets: string[]; left: string[] } {
  const circuit = toCircuit(cell, env).circuit;
  const chipIds = new Set(chipScope(circuit).chip.map((p) => p.id));
  const kindOf = (device: string) => env.pdk.devices.find((d) => d.id === device || d.kind === device)?.kind ?? (device === "nmos" || device === "pmos" ? device : "");
  type Dev = { id: string; kind: string; key: string; conn: Record<string, string> };
  const devs: Dev[] = [];
  const passives: string[] = [];
  // Targets name schematic parts: an arrayed part's copies (MB_1, MB_0 of MB<1:0>) are its one knob.
  const partName = (id: string): string | undefined =>
    cell.parts.find((x) => x.name.toLowerCase() === id.toLowerCase())?.name ??
    cell.parts.find((x) => /<\d+:\d+>$/.test(x.name) && id.toLowerCase().startsWith(`${x.name.replace(/<[^<]*$/, "")}_`.toLowerCase()))?.name;
  const seen = new Set<string>();
  for (const inst of circuit.instances) {
    const name = partName(inst.id);
    if (!name || seen.has(name)) continue;
    if ("device" in inst) {
      seen.add(name);
      const kind = kindOf(inst.device);
      const params = Object.entries(inst.params ?? {}).sort(([a], [b]) => a.localeCompare(b));
      devs.push({ id: name, kind, key: `${inst.device}|${JSON.stringify(params)}`, conn: inst.conn });
    } else if ("passive" in inst && chipIds.has(inst.id)) {
      seen.add(name);
      passives.push(`${name}.value`);
    }
  }
  const rails = new Set([circuit.ground, "0", ...(circuit.globals ?? [])]);
  const mos = devs.filter((d) => d.kind === "nmos" || d.kind === "pmos");
  const knobOf = (d: Dev) => (d.kind === "resistor" ? "l" : d.kind === "capacitor" ? "w" : null);
  const pkg = devs.filter((d) => knobOf(d));
  // Pairs: exactly two of one size that share a net (a MOS gate or source; a passive's either pin).
  // A gate or source on a rail is no tie: two sinks of one size on ground are two knobs.
  // A MOS capacitor or dummy switch (drain on source) pairs only with another one.
  const shorted = (d: Dev) => d.conn.d !== undefined && d.conn.d === d.conn.s;
  const shares = (a: Dev, b: Dev) => (a.kind === "nmos" || a.kind === "pmos" ? shorted(a) === shorted(b) && ((a.conn.g === b.conn.g && !rails.has(a.conn.g)) || (a.conn.s === b.conn.s && !rails.has(a.conn.s))) : Object.values(a.conn).some((n) => Object.values(b.conn).includes(n) && !rails.has(n)));
  const pairs: [Dev, Dev][] = [];
  const paired = new Set<string>();
  for (const group of [mos, pkg]) {
    const bySize = new Map<string, Dev[]>();
    for (const d of group) bySize.set(d.key, [...(bySize.get(d.key) ?? []), d]);
    for (const same of bySize.values()) {
      for (const a of same) {
        if (paired.has(a.id)) continue;
        const partners = same.filter((b) => b !== a && !paired.has(b.id) && shares(a, b));
        // A device with more than one candidate (three mirror legs of one size) is ranked alone.
        if (partners.length !== 1 || same.filter((b) => b !== partners[0] && shares(partners[0], b)).length !== 1) continue;
        pairs.push([a, partners[0]]);
        paired.add(a.id).add(partners[0].id);
      }
    }
  }
  const all: string[] = [];
  for (const [a, b] of pairs.filter(([a]) => mos.includes(a))) all.push(`${a.id}+${b.id}.w`, `${a.id}+${b.id}.l`);
  for (const [a, b] of pairs.filter(([a]) => !mos.includes(a))) all.push(`${a.id}+${b.id}.${knobOf(a)}`);
  for (const d of pkg) if (!paired.has(d.id)) all.push(`${d.id}.${knobOf(d)}`);
  all.push(...passives);
  for (const d of mos) if (!paired.has(d.id)) all.push(`${d.id}.w`, `${d.id}.l`);
  return { targets: all.slice(0, max), left: all.slice(max) };
}

export function deviceParamTargets(cell: Cell, env: Env, values: Record<string, number>, params: { name: string; target: string }[]): { cell: Cell; project: Project } {
  let project = env.project.cells.some((c) => c.id === cell.id) ? env.project : { ...env.project, cells: [...env.project.cells, cell] };
  project = { ...project, cells: project.cells.map((c) => (c.id === cell.id ? cell : c)) };
  const root = () => project.cells.find((c) => c.id === cell.id)!;
  // A knob over several devices ("M3+M4.w") moves each by the same factor, so a 1:4 mirror stays 1:4.
  const members = params.flatMap((x) => {
    const ts = expandTarget(x.target);
    const base = ts.length > 1 ? currentValue(cell, env, ts[0]) : undefined;
    return ts.map((target) => {
      const own = base ? currentValue(cell, env, target) : undefined;
      // A partner moved by a factor lands on its package's step, as the knob's own value does.
      const def = base && own ? pdkParamDefOf(cell, env, target) : undefined;
      return { name: x.name, target, scale: base && own ? own / base : 1, step: def?.step && !def.integer && !def.choices?.length ? def.step : undefined };
    });
  });
  for (const p of members) {
    const v0 = values[p.name];
    if (v0 === undefined) continue;
    const v = p.step && p.scale !== 1 ? Number((Math.round((v0 * p.scale) / p.step) * p.step).toPrecision(12)) : v0 * p.scale;
    const t = p.target;
    const dot = t.indexOf(".");
    if (t.startsWith("var:") || dot < 0) {
      const key = t.replace(/^var:/, "");
      const next = root();
      if (project.params && key in project.params && !(next.params && key in next.params)) project = { ...project, params: { ...project.params, [key]: String(v) } };
      else project = { ...project, cells: project.cells.map((c) => (c.id === next.id ? { ...next, params: { ...(next.params ?? {}), [key]: String(v) } } : c)) };
    } else {
      const found = partOfTarget(project, root(), t);
      if (typeof found === "string") throw new ToolError(`${t}: ${found}`);
      const { owner, part, key } = found;
      const changed: Cell = {
        ...owner,
        parts: owner.parts.map((x) => {
          if (x.id !== part.id) return x;
          if (x.kind === "device") {
            const exprs = { ...(x.paramExprs ?? {}) };
            delete exprs[key];
            return { ...x, params: { ...(x.params ?? {}), [key]: v }, paramExprs: Object.keys(exprs).length ? exprs : undefined };
          }
          // A block's knob is its cell's variable, overridden on this instance.
          if (x.kind === "block") return { ...x, blockParams: { ...(x.blockParams ?? {}), [key]: String(v) } };
          if (key === "value") return { ...x, value: v, valueExpr: undefined };
          if (key === "dc") {
            // The optimizer's number replaces a DC expression ("vcm"); tune the variable (var:vcm) to keep it.
            const { dcExpr: _e, ...rest } = x;
            return { ...rest, wave: { type: "dc", v } };
          }
          return { ...x, [key]: v };
        }),
      };
      project = { ...project, cells: project.cells.map((c) => (c.id === owner.id ? changed : c)) };
    }
  }
  return { cell: root(), project };
}

/** The package parameter a target sets: a device's own ("M1.w"), or for a variable the one parameter it is written to directly ({w: "win"}). */
function pdkParamDefOf(cell: Cell, env: Env, target: string): PdkParam | undefined {
  const targetName = expandTarget(target)[0];
  const dot = targetName.indexOf(".");
  if (targetName.startsWith("var:") || dot < 0) {
    const key = targetName.replace(/^var:/, "").toLowerCase();
    const defs = cell.parts.flatMap((p) => (p.kind === "device" ? Object.entries(p.paramExprs ?? {}).filter(([, e]) => e.trim().toLowerCase() === key).map(([k]) => env.pdk.devices.find((d) => d.id === p.device)?.params[k]) : [])).filter((d): d is PdkParam => !!d);
    const steps = new Set(defs.map((d) => d.step));
    return defs.length && steps.size === 1 ? defs[0] : undefined;
  }
  const found = partOfTarget(env.project, cell, targetName);
  if (typeof found === "string") return undefined;
  return found.part.kind === "device" ? env.pdk.devices.find((d) => d.id === (found.part as Extract<Part, { kind: "device" }>).device)?.params[found.key] : undefined;
}

function currentValue(cell: Cell, env: Env, target: string): number | undefined {
  const targetName = expandTarget(target)[0];
  const dot = targetName.indexOf(".");
  if (targetName.startsWith("var:") || dot < 0) {
    const k = targetName.replace(/^var:/, "");
    const raw = cell.params?.[k] ?? env.project.params?.[k];
    return raw === undefined ? undefined : parseQuantity(raw) ?? undefined;
  }
  const found = partOfTarget(env.project, cell, targetName);
  if (typeof found === "string") return undefined;
  const { part, key } = found;
  if (part.kind === "device") return part.params?.[key] ?? env.pdk.devices.find((d) => d.id === part.device)?.params[key]?.default;
  if (part.kind === "block") {
    const raw = part.blockParams?.[key] ?? env.project.cells.find((c) => c.id === part.cell)?.params?.[key] ?? env.project.params?.[key];
    return raw === undefined ? undefined : (parseQuantity(raw) ?? undefined);
  }
  if (key === "value") return part.value;
  if (key === "dc" && part.wave?.type === "dc" && typeof part.wave.v === "number") return part.wave.v;
  const v = (part as unknown as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}

/** What a post-layout run simulated, naming the session's layout when it is not the saved one. */
function postSummary(post: PostLayout, session: LayoutCell | undefined, saved: LayoutCell | undefined) {
  const unsaved = !!session && session !== saved;
  return {
    layout: unsaved ? "session" : post.summary.layout,
    extraction: post.summary.extraction,
    text: unsaved ? post.summary.text.replace(/the (core of the )?saved layout/, (_m, core) => `the ${core ?? ""}session's layout (not saved)`) : post.summary.text,
    ...(post.summary.loopBreaks.length ? { loopBreaks: post.summary.loopBreaks } : {}),
  };
}

export const simTools: ToolDef[] = [
  defTool("run_sim", async (server, a, signal) => {
    const t = target(server, a);
    let cell = cellArg(t.project, a.cell);
    if (a.testbench) {
      const tb = String(a.testbench);
      const found = listTestbenches(cell).find((x) => x.name.toLowerCase() === tb.toLowerCase());
      if (!found) throw new ToolError(`No testbench "${tb}" on ${cell.name}. Available: ${listTestbenches(cell).map((x) => x.name).join(", ")}.`);
      cell = switchTestbench(cell, found.name);
    }
    const wantOp = a.op ?? true;
    const sim = wantOp && !cell.sim.op ? { ...cell.sim, op: true } : cell.sim;
    const supply = (a.supply ?? "nom") as SupplyLevel;
    if (supply !== "nom") t.env = { ...t.env, pdk: atSupply(t.env.pdk, supply) as typeof t.env.pdk };
    // After layout: the extraction of the session's layout (else the saved one, else a generated
    // one) in place of the laid-out devices, as cli sim --post-layout runs it.
    if (a.pexMode !== undefined && !a.postLayout) throw new ToolError("pexMode chooses the extraction of a post-layout run: add postLayout: true.");
    let post: PostLayout | undefined;
    if (a.postLayout) {
      const mode = (a.pexMode ?? "distributed") as PexKind;
      if (mode === "magic") {
        const why = magicPexUnavailableReason(t.pdk, "Leave out pexMode to simulate the built-in distributed extraction.");
        if (why) throw new ToolError(why);
      }
      const session = runtimeOf(server, t.key(cell.name)).layout;
      const dir = projectFolderOf(server);
      try {
        post = postLayout(session ? { ...cell, layout: session } : cell, t.env, { pex: mode, ...(dir ? { dir } : {}) });
      } catch (e) {
        throw new ToolError((e as Error).message);
      }
    }
    const r = await simulateCell(cell, t.env, { corner: a.corner, engine: a.engine, temperature: optNum(a.temperature, "temperature"), sim, ...(post ? { transform: post.transform } : {}) });
    if (signal?.aborted) throw new ToolError("Cancelled.");
    const extra = ((a.measures ?? []) as unknown[]).map((m, i) => customMeasure(m, i, { ...cell, sim }));
    const ms = [...(cell.specs?.measurements ?? []), ...extra];
    // A sweep or Monte Carlo makes several runs: each is measured on its own plots, the spec
    // values given are the worst run's (named), and the operating point is the first run's.
    // A power-sweep spec (P1dB, PAE) reads every run at once, so it is measured on all the plots.
    const byRun = runGroups(r.plots);
    const whole = byRun.length > 1 && ms.some((m) => SWEEP_WIDE.has(m.kind)) ? measureByName(cell, t.env, r.plots, extra, sim) : null;
    const perRun = byRun.map((g) => ({ label: g.label, meas: measureByName(cell, t.env, g.plots, extra, sim), figures: quickFigures(g.plots) }));
    const meas = byRun.length > 1 ? worstOfRuns(ms, perRun) : measureByName(cell, t.env, r.plots, extra, sim);
    if (whole && "worstRun" in meas)
      for (const m of ms.filter((x) => SWEEP_WIDE.has(x.kind))) {
        meas.values[m.name] = whole.values[m.name] ?? null;
        if (whole.why[m.name]) meas.why[m.name] = whole.why[m.name];
        else delete meas.why[m.name];
        if (whole.notes[m.name]) meas.notes[m.name] = whole.notes[m.name];
        else delete meas.notes[m.name];
        delete meas.worstRun[m.name];
      }
    const passOf = (m: Measurement) => (byRun.length > 1 && !SWEEP_WIDE.has(m.kind) ? perRun.every((x) => passes(m, x.meas.values[m.name] ?? null)) : passes(m, meas.values[m.name] ?? null));
    const firstPlots = byRun.length > 1 ? byRun[0].plots : r.plots;
    // The devices' operating point is the schematic's: after layout only the nodes' voltages are the run's.
    const withOp = wantOp && !post ? await withDeviceOp(cell, t.env, firstPlots, { corner: a.corner, temperature: optNum(a.temperature, "temperature"), sim }) : { plots: firstPlots, snap: null };
    const snap = withOp.snap;
    const rt = runtimeOf(server, t.key(cell.name));
    // Every run's plots stay for render_view_svg; the operating point is the first run's.
    rt.plots = byRun.length > 1 ? [...withOp.plots, ...r.plots.filter((p) => !firstPlots.includes(p))] : withOp.plots;
    rt.plotsAfterLayout = !!post;
    // The layout tools' EM and IR checks read the devices' currents: a post-layout run keeps the schematic's.
    if (!post) rt.op = snap;
    const results = ms.map((m) => ({
      name: m.name,
      value: sig(meas.values[m.name]),
      unit: unitOf(m),
      ...(m.min !== undefined || m.max !== undefined ? { limits: { min: m.min, max: m.max }, pass: passOf(m) } : {}),
      ...("worstRun" in meas && meas.worstRun[m.name] ? { run: meas.worstRun[m.name] } : {}),
      ...(meas.why[m.name] ? { why: meas.why[m.name] } : {}),
      ...((meas.notes?.[m.name] ?? measurementNote(m, meas.values[m.name] ?? null)) ? { note: meas.notes?.[m.name] ?? measurementNote(m, meas.values[m.name] ?? null) } : {}),
    }));
    presence(server, cell, [], "probe");
    const lp = sim.loadPull?.on ? loadPullSummary(await loadPullOfPlots(r.plots, cell, t.env, sim)) : null;
    return {
      json: {
        cell: cell.name,
        ...(a.testbench ? { testbench: activeTestbench(cell) } : {}),
        corner: a.corner ?? t.project.corner,
        ...(supply !== "nom" ? { supply, supplyVolts: supplyVolts(t.env.pdk, t.env.pdk.defaultSupply, "nom") } : {}),
        engine: a.engine ?? cell.sim.engine ?? "ngspice",
        ...(post ? { postLayout: postSummary(post, runtimeOf(server, t.key(cell.name)).layout, cell.layout) } : {}),
        analyses: enabledAnalyses(sim),
        runs: r.runs,
        seconds: sig(r.seconds, 3),
        plots: [...new Set(r.plots.map((p) => p.name))],
        ...(results.length ? { measurements: results } : {}),
        figures: quickFigures(firstPlots),
        ...(byRun.length > 1
          ? { opRun: byRun[0].label, perRun: perRun.slice(0, PER_RUN_MAX).map((x) => ({ run: x.label, ...Object.fromEntries(ms.filter((m) => !SWEEP_WIDE.has(m.kind)).map((m) => [m.name, sig(x.meas.values[m.name])])), ...x.figures })), ...(perRun.length > PER_RUN_MAX ? { perRunNote: `The first ${PER_RUN_MAX} of ${perRun.length} runs; run_specs_matrix gives the spread of many runs.` } : {}) }
          : {}),
        ...(r.phaseNoise ? { phaseNoise: phaseNoiseSummary(r.phaseNoise) } : {}),
        ...(lp ? { loadPull: lp } : {}),
        ...(a.signals?.length ? { signals: signalStats(r.plots, a.signals) } : {}),
        ...(snap ? { op: opTable(snap) } : {}),
        ...(r.warnings.length ? { warnings: r.warnings } : {}),
        // What made the run (core/version-pins.ts), and the project's pins it does not meet.
        versions: await simulationVersions(t.project, t.pdk, a.engine ?? cell.sim.engine ?? "ngspice"),
        ...(await pinsNote(t.project, t.pdk)),
      },
    };
  }),
  defTool("run_specs_matrix", async (server, a, signal) => {
    const t = target(server, a);
    let cell = cellArg(t.project, a.cell);
    if (a.testbench) {
      const tb = String(a.testbench);
      const found = listTestbenches(cell).find((x) => x.name.toLowerCase() === tb.toLowerCase());
      if (!found) throw new ToolError(`No testbench "${tb}" on ${cell.name}. Available: ${listTestbenches(cell).map((x) => x.name).join(", ")}.`);
      cell = switchTestbench(cell, found.name);
    }
    if (!cell.specs?.measurements.length) throw new ToolError(`${cell.name} has no specs; add them with set_specs.`);
    if (a.matrix) cell = { ...cell, specs: { ...cell.specs, matrix: { ...cell.specs.matrix, ...a.matrix } } };
    // Another engine for this matrix only, as cli verify --engine runs it: every run is planned for it.
    if (a.engine) cell = { ...cell, sim: { ...cell.sim, engine: a.engine as SimulatorEngine } };
    const env: Env = { ...t.env, project: replaceCell(t.project, cell) };
    const matrix = planMatrix(cell, env);
    const max = optNum(a.maxRuns, "maxRuns") ?? 300;
    if (matrix.length > max) throw new ToolError(`The matrix has ${matrix.length} runs (limit ${max}); narrow corners/temperatures/mc or raise maxRuns.`);
    const ms = cell.specs!.measurements;
    let runs: RunResult[] = [];
    const kept = new Map<string, PlotData[]>();
    let seconds = 0;
    for (const r of matrix) {
      if (signal?.aborted) throw new ToolError("Cancelled.");
      try {
        const out = await runPlannedHeadless(r, t.pdk, r.sim.engine ?? cell.sim.engine);
        seconds += out.seconds;
        if (keepsSweepPlots(ms, r)) kept.set(r.key, out.plots);
        runs.push(finishRun(pendingRun(r), measureAll(ms, contextOf(out.plots, r.sim, r.sources)), out.seconds));
      } catch (e) {
        runs.push({ ...pendingRun(r), status: "failed", message: (e as Error).message });
      }
    }
    runs = sweepWideSpecs(ms, matrix, runs, (k) => kept.get(k));
    const s = specRows(cell, runs);
    runtimeOf(server, t.key(cell.name)).specs = s.rows.map((r) => ({ name: r.name, unit: r.unit, min: r.limits.min ?? null, max: r.limits.max ?? null, typ: r.typ, worst: null, cpk: r.cpk, status: r.status }));
    const failed = runs.filter((r) => r.status === "failed");
    return { json: { cell: cell.name, ...(a.testbench ? { testbench: activeTestbench(cell) } : {}), engine: cell.sim.engine ?? "ngspice", runs: runs.length, seconds: sig(seconds, 3), verdict: s.verdict, pass: s.tone === "pass" && !failed.length, yieldPct: s.yieldPct, specs: s.rows, ...(failed.length ? { failedRuns: failed.slice(0, 5).map((r) => `${r.label}: ${r.message}`) } : {}), versions: await simulationVersions(t.project, t.pdk, cell.sim.engine ?? "ngspice"), ...(await pinsNote(t.project, t.pdk)) } };
  }),
  defTool("size_with_gmid", async (server, a) => {
    const t = target(server, a);
    const dev = resolveDevice(t.pdk, String(a.device));
    if (dev.kind !== "nmos" && dev.kind !== "pmos") throw new ToolError(`${dev.id} is not a MOSFET.`);
    const target_ = { gmId: num(a.gmId, "gmId"), ...(a.id !== undefined ? { id: num(a.id, "id") } : {}), ...(a.gm !== undefined ? { gm: num(a.gm, "gm") } : {}), ...(a.wFinger !== undefined ? { wFinger: num(a.wFinger, "wFinger") } : {}) };
    if (target_.wFinger !== undefined && !(target_.wFinger > 0)) throw new ToolError("wFinger must be above zero: give the diode's finger width in µm (its wFinger_um).");
    // With a unit finger the table is taken on it from the start.
    const { sizing, table } = await sizeFromGmidNgspice(t.pdk, dev.id, target_, { ...(target_.wFinger !== undefined ? { w: target_.wFinger } : {}), ...(a.l !== undefined ? { l: num(a.l, "l") } : {}), ...(a.vds !== undefined ? { vds: num(a.vds, "vds") } : {}), ...(a.corner ? { corner: a.corner } : {}) });
    let applied: string[] = [];
    if (Array.isArray(a.applyTo) && a.applyTo.length) {
      const ops: PatchOp[] = a.applyTo.map((name: string) => ({ op: "set_params", name, params: { ...sizing.params } }));
      const res = patchProject(t.project, a.cell, ops, t.pdk, { createIfMissing: false });
      if (!res.ok) throw new ToolError(`Sizing found but not applied: ${res.errors.join("; ")}`);
      t.save(res.project);
      applied = res.applied;
      presence(server, res.cell, res.touched.parts, "place");
    }
    return {
      json: {
        device: dev.id,
        region: inversionRegion(sizing.gmId),
        sizing: { w_um: sizing.w, l_um: sizing.l, fingers: sizing.fingers, wFinger_um: sizing.wFinger, m: sizing.m, params: sizing.params, id_A: sig(sizing.id), gm_S: sig(sizing.gm), gmId: sig(sizing.gmId), vgs_V: sig(sizing.vgs), vov_V: sig(sizing.vov), ro_ohm: sig(sizing.ro), gmRo: sig(sizing.gmRo), ft_Hz: sig(sizing.ft), ftEstimated: sizing.ftEstimated, idPerW_A_per_um: sig(sizing.idPerW) },
        table: { source: table.source, ftEstimated: table.ftEstimated, l_um: table.l, vds_V: table.vds, corner: table.corner, vth_V: sig(table.vth), wRef_um: table.wRef },
        ...(sizing.warnings.length ? { warnings: sizing.warnings } : {}),
        ...(applied.length ? { applied } : {}),
      },
    };
  }),
  defTool("optimize_circuit", async (server, a, signal) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const ms = cell.specs?.measurements ?? [];
    if (!ms.length) throw new ToolError(`${cell.name} has no specs to optimize against; add them with set_specs.`);
    const targets = (a.params ?? []) as Record<string, unknown>[];
    if (!targets.length) throw new ToolError("Give at least one parameter to tune.");
    const valueNotes: string[] = [];
    const params: (OptParam & { target: string })[] = targets.map((p) => {
      let target_ = String(p.target ?? p.name);
      let min = num(p.min, `${target_}.min`);
      let max = num(p.max, `${target_}.max`);
      const asLength = passiveValueKnob(t.project, cell, t.pdk, target_, { min, max, ...(p.initial !== undefined ? { initial: num(p.initial, `${target_}.initial`) } : {}), ...(p.step !== undefined ? { step: num(p.step, "step") } : {}) });
      let initialL: number | undefined;
      if (asLength?.problem) throw new ToolError(asLength.problem);
      if (asLength) {
        ({ target: target_, min, max } = asLength as { target: string; min: number; max: number });
        initialL = asLength.initial;
        valueNotes.push(asLength.note);
      }
      const dot = target_.indexOf(".");
      const isVar = target_.startsWith("var:") || dot < 0;
      if (isVar) {
        // A variable nothing reads would be tuned for nothing (and the run would claim success).
        const key = target_.replace(/^var:/, "");
        const known = { ...(t.project.params ?? {}), ...(cell.params ?? {}) };
        if (!Object.keys(known).some((k) => k.toLowerCase() === key.toLowerCase())) throw new ToolError(`${target_}: ${cell.name} has no design variable "${key}"${Object.keys(known).length ? ` (it has ${Object.keys(known).join(", ")})` : ""}. Tune a variable it has, or a device parameter as "M1.w".`);
        if (!designVarReferences(cell, t.env, key).length) throw new ToolError(`${target_}: no device, value or setting of ${cell.name} uses the variable "${key}", so tuning it changes nothing. Set a parameter to it first (patch_schematic set_params M1 {w: "${key}"}) or tune the device parameter itself ("M1.w").`);
      } else {
        checkKnob(t.project, cell, t.pdk, target_);
      }
      // Sizes land on the package's step (its manufacturing grid), as the layout draws them.
      const def = pdkParamDefOf(cell, t.env, target_);
      // A value knob's step is already a length on the grid (`passiveValueKnob`).
      const grid = def?.step && !def.integer && !def.choices?.length ? def.step : undefined;
      const given = asLength ? asLength.step : p.step !== undefined ? num(p.step, "step") : undefined;
      const step = given ?? grid;
      // The bounds land on the package's grid (the optimizer counts steps from min); a step given
      // in a length leaves them as asked, as before.
      if (grid && (asLength || p.step === undefined)) {
        const r = (v: number) => Number(v.toPrecision(12));
        min = r(Math.ceil(min / grid - 1e-9) * grid);
        max = r(Math.max(min, Math.floor(max / grid + 1e-9) * grid));
      }
      const cur = currentValue(cell, t.env, target_);
      const initial = initialL ?? (p.initial !== undefined ? num(p.initial, `${target_}.initial`) : Math.min(max, Math.max(min, cur ?? (min + max) / 2)));
      return { name: target_, target: target_, min, max, initial, ...(step ? { step } : {}), scale: p.scale === "log" || (p.scale === undefined && min > 0 && max / min >= 20) ? "log" : "linear", ...(!isVar ? { kind: "deviceParam" as const, partRef: target_.slice(0, target_.lastIndexOf(".")), paramKey: target_.slice(target_.lastIndexOf(".") + 1) } : { kind: "var" as const }) };
    });
    const constraints: OptSpecConstraint[] = a.constraints?.length
      ? (a.constraints as Record<string, unknown>[]).map((c) => ({ name: String(c.name), ...(c.min !== undefined ? { min: num(c.min, "min") } : {}), ...(c.max !== undefined ? { max: num(c.max, "max") } : {}), ...(c.weight !== undefined ? { weight: num(c.weight, "weight") } : {}) }))
      : ms.filter((m) => m.min !== undefined || m.max !== undefined).map((m) => ({ name: m.name, ...(m.min !== undefined ? { min: m.min } : {}), ...(m.max !== undefined ? { max: m.max } : {}) }));
    const objective: OptObjective = a.objective?.kind ? { kind: a.objective.kind, ...(a.objective.targetMetric ? { targetMetric: a.objective.targetMetric } : {}) } : { kind: "max-margin" };
    if (!constraints.length && objective.kind !== "min-value" && objective.kind !== "max-value") throw new ToolError("No spec has limits: give constraints or a min-value/max-value objective.");
    const corners: string[] = a.corners?.length ? a.corners : [t.project.corner];
    const evaluate = async (values: Record<string, number>) => {
      const applied = deviceParamTargets(cell, t.env, values, params);
      const env: Env = { pdk: t.pdk, project: applied.project };
      const per: Record<string, number | null>[] = [];
      for (const corner of corners) {
        try {
          const r = await simulateCell(applied.cell, env, { corner });
          per.push(measureByName(applied.cell, env, r.plots).values);
        } catch (e) {
          return { metrics: {}, ok: false, error: (e as Error).message };
        }
      }
      return { metrics: corners.length > 1 ? worstCaseMetrics(per, constraints, objective) : per[0], ok: true };
    };
    const res = await optimizeCircuit(params, constraints, objective, evaluate, { method: a.method ?? "hybrid", maxEvals: optNum(a.maxEvals, "maxEvals") ?? 40, seed: optNum(a.seed, "seed") ?? 1, shouldStop: () => !!signal?.aborted });
    let applied = false;
    if (a.apply ?? true) {
      const best = deviceParamTargets(cell, t.env, res.best.values, params);
      t.save(best.project);
      applied = true;
      presence(server, best.cell, best.cell.parts.filter((p) => params.some((q) => q.partRef?.toLowerCase() === p.name.toLowerCase())).map((p) => p.id), "place");
    }
    // A value on its bound: the optimum may lie beyond it.
    const atBound = params.flatMap((p) => {
      const v = res.best.values[p.name];
      if (v === undefined || p.max <= p.min) return [];
      const tol = Math.max(p.step ?? 0, 1e-6 * (p.max - p.min));
      const side = v <= p.min + tol / 2 ? "min" : v >= p.max - tol / 2 ? "max" : null;
      return side ? [`${p.name} = ${sig(v)} is at its ${side} (${side === "min" ? p.min : p.max}): the best value may lie beyond it; widen ${side} and run again${res.best.feasible ? "" : " (the specs are not met yet)"}.`] : [];
    });
    const fmtPoint = (p: typeof res.best) => ({ values: Object.fromEntries(Object.entries(p.values).map(([k, v]) => [k, sig(v)])), metrics: Object.fromEntries(Object.entries(p.metrics).map(([k, v]) => [k, sig(v)])), feasible: p.feasible, worstMargin: sig(p.worstMargin, 3) });
    // A part inside a block lives in that block's cell: every use of the cell changes with it.
    const shared = [...new Set(params.flatMap((p) => expandTarget(p.target)).filter((x) => x.slice(0, x.lastIndexOf(".")).includes("/")).map((x) => { const f = partOfTarget(t.project, cell, x); return typeof f === "string" ? "" : f.owner.name; }).filter(Boolean))];
    const notes = [...valueNotes, ...shared.map((n) => `Tuned inside cell ${n}: every use of ${n} changes with it.`)];
    return { json: { cell: cell.name, message: res.message, evaluations: res.evaluations, converged: res.converged, method: res.method, initial: fmtPoint(res.initial), best: fmtPoint(res.best), applied, corners, ...(atBound.length ? { atBound } : {}), ...(notes.length ? { notes } : {}) } };
  }),
  defTool("analyze_sensitivity_and_noise", async (server, a, signal) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const out: Record<string, unknown> = { cell: cell.name };
    const ms = cell.specs?.measurements ?? [];
    if ((a.sensitivity ?? ms.length > 0) && ms.length) {
      // A knob is its target as text, or {target, deltaPct} for a step of its own.
      let list: { target: string; deltaPct?: number }[] = ((a.params ?? []) as unknown[]).map((p, i) => {
        if (!p || typeof p !== "object") return { target: String(p) };
        const o = p as Record<string, unknown>;
        if (typeof o.target !== "string" || !o.target.trim()) throw new ToolError(`params[${i}] needs target: the knob, such as M1.w or var:ib.`);
        return { target: o.target, ...(o.deltaPct !== undefined ? { deltaPct: num(o.deltaPct, "deltaPct") } : {}) };
      });
      let notRanked: string[] = [];
      if (!list.length) {
        const auto = defaultSensitivityTargets(cell, t.env);
        list = auto.targets.map((target) => ({ target }));
        notRanked = auto.left;
      }
      const valueNotes: string[] = [];
      list = list.map((p) => {
        const asLength = passiveValueKnob(t.project, cell, t.pdk, p.target);
        if (!asLength) return p;
        valueNotes.push(asLength.note);
        return { ...p, target: asLength.target };
      });
      const sp = list.map((p) => {
        checkKnob(t.project, cell, t.pdk, p.target);
        const nominal = currentValue(cell, t.env, p.target);
        if (nominal === undefined) throw new ToolError(`Cannot read the current value of ${p.target}.`);
        // Stay inside the PDK's limits (a -5 % step below the minimum length would not simulate).
        const def = pdkParamDefOf(cell, t.env, p.target);
        return { name: p.target, nominal, ...(p.deltaPct !== undefined ? { deltaPct: p.deltaPct } : {}), ...(def?.min !== undefined ? { min: def.min } : {}), ...(def?.max !== undefined ? { max: def.max } : {}) };
      });
      const mapping = sp.map((p) => ({ name: p.name, target: p.name }));
      // Why a spec had no value (the first run that gave none says it), for the specs left unranked.
      const whyOf: Record<string, string> = {};
      const r = await runSensitivity(
        sp,
        async (values) => {
          const applied = deviceParamTargets(cell, t.env, values, mapping);
          const env: Env = { pdk: t.pdk, project: applied.project };
          try {
            const got = measureByName(applied.cell, env, (await simulateCell(applied.cell, env)).plots);
            for (const [k, w] of Object.entries(got.why)) whyOf[k] ??= w;
            return got.values;
          } catch {
            return {};
          }
        },
        { deltaPct: optNum(a.deltaPct, "deltaPct") ?? 5, ...(a.metrics?.length ? { metrics: a.metrics } : {}), shouldStop: () => !!signal?.aborted },
      );
      const unvalued = r.metrics.filter((m) => r.nominal[m] === null || r.nominal[m] === undefined);
      out.sensitivity = {
        evaluations: r.evaluations,
        ...(notRanked.length ? { notRanked, note: `${notRanked.length} more knobs were not ranked: pass params (such as ${notRanked.slice(0, 2).join(", ")}) to rank them.` } : {}),
        ...(valueNotes.length ? { notes: valueNotes } : {}),
        nominal: Object.fromEntries(Object.entries(r.nominal).map(([k, v]) => [k, sig(v)])),
        // A spec with no value at the nominal point has nothing to rank: why, in place of a row of nulls.
        ...(unvalued.length ? { notMeasured: Object.fromEntries(unvalued.map((m) => [m, whyOf[m] ?? "No value at the nominal point: run_sim says why."])) } : {}),
        tornado: Object.fromEntries(
          r.metrics.filter((m) => !unvalued.includes(m)).map((m) => [
            m,
            buildTornadoRows(r, m)
              .slice(0, 8)
              .map((row) => ({ param: row.param, span: sig(row.span), normalized: sig(row.normalizedSensitivity, 3), relative: sig(row.relative, 3), low: sig(row.lowMetric), high: sig(row.highMetric) })),
          ]),
        ),
      };
    }
    if (a.noise) {
      const n = a.noise as Record<string, unknown>;
      const band = Array.isArray(n.band) ? [num(n.band[0], "band[0]"), num(n.band[1], "band[1]")] : [10, 1e8];
      const inputSrc = String(n.input ?? cell.sim.noise?.input ?? cell.sim.ac?.input ?? cell.parts.find((p) => p.kind === "vsource")?.name ?? "");
      const output = String(n.output ?? cell.sim.noise?.output ?? "out");
      const circuit = toCircuit(cell, t.env).circuit;
      const rep = await analyzeDeviceNoise({ circuit, pdk: t.pdk, output, input: inputSrc, band: band as [number, number], points: optNum(n.points, "points") ?? 10, corner: t.project.corner });
      out.noise = {
        source: rep.source,
        output,
        input: inputSrc,
        band,
        totalRms_V: sig(rep.totalRms),
        ...(rep.inputReferredRms !== null && rep.inputReferredRms !== undefined ? { inputReferredRms_V: sig(rep.inputReferredRms) } : {}),
        devices: rep.devices.slice(0, 10).map((d) => ({ device: d.device, kind: d.kind, sharePct: sig(d.sharePct, 3), thermalV2: sig(d.thermalV2, 3), flickerV2: sig(d.flickerV2, 3) })),
      };
    }
    if (!out.sensitivity && !out.noise) throw new ToolError("Nothing to do: add specs (for sensitivity) or give noise:{output,input,band}.");
    return { json: out };
  }),
  defTool("run_analog_lint", async (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const rt = runtimeOf(server, t.key(cell.name));
    if (!rt.plots || a.rerun || rt.plotsAfterLayout) {
      const sim = { ...cell.sim, op: true };
      const r = await simulateCell(cell, t.env, { sim });
      const withOp = await withDeviceOp(cell, t.env, r.plots, { sim });
      rt.plots = withOp.plots;
      rt.plotsAfterLayout = false;
      rt.op = withOp.snap;
    }
    const circuit = toCircuit(cell, t.env).circuit;
    const input = lintInputFromPlots(circuit, t.pdk, rt.plots);
    const report = runAnalogLint({ circuit, pdk: t.pdk, ...input, ...(a.layout !== false && rt.layout ? { layout: rt.layout } : {}), options: { ports: cellPorts(cell).map((p) => p.name) } });
    rt.lint = report;
    const devIds = report.findings.flatMap((f) => [f.device, ...(f.devices ?? [])]).filter((x): x is string => !!x);
    presence(server, cell, cell.parts.filter((p) => devIds.includes(p.name)).map((p) => p.id), "probe");
    return { json: { cell: cell.name, summary: report.summary, checked: report.checked, findings: report.findings.slice(0, 30).map((f) => ({ severity: f.severity, category: f.category, rule: f.rule, ...(f.device ? { device: f.device } : {}), ...(f.net ? { net: f.net } : {}), ...(f.value !== undefined ? { value: sig(f.value), limit: sig(f.limit), unit: f.unit } : {}), message: f.message, fix: f.fix })), ...(report.irDrop ? { irDrop: { summary: report.irDrop.summary, nets: report.irDrop.nets.map((n) => ({ net: n.net, current: sig(n.current), worstDrop: sig(n.worstDrop), at: n.worstAt.device ?? n.worstAt.shape, limit: sig(n.limit), ok: n.ok })), skipped: report.irDrop.skipped } } : {}) } };
  }),
];
