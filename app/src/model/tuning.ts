// Interactive tuning, the pure part: what of the open cell can be tuned (design variables,
// device parameters, passive values), how a slider position maps to a value (linear or
// logarithmic, snapped to what the package offers), the overrides a tuned run simulates with
// (the design itself is never touched until Apply), and the debounce / latest-wins state machine
// that decides when a tuning run starts and when a running one is cancelled.
// No React, no stores: the store (tuning-store.ts) and the panel (ui/TunePanel.tsx) use it.

import { findDevice, type Pdk, type PdkParam } from "../../../core/pdk.ts";
import { pairedChoices, paramChoices, paramValueProblem, snapToParamStep } from "../../../core/device-offer.ts";
import { cellDesignVars } from "../../../core/model/circuit.ts";
import { withEvaluatedLiterals } from "../../../core/model/expr-literals.ts";
import { eng, parseEng } from "../../../core/format.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell, Part, Project } from "../../../core/model/types.ts";

export type TunableKind = "var" | "param" | "value";

/** One quantity on the Tune panel, with the slider's range. */
export interface Tunable {
  /** "var:wn", "M1.w", "R1.value". */
  id: string;
  kind: TunableKind;
  /** "wn", "M1 W", "R1". */
  label: string;
  /** The unit values are in: "µm", "Ω", "F", "" for a bare number. */
  unit: string;
  /** A design variable: its name and where it is defined (a cell variable wins over a project one). */
  name?: string;
  scope?: "cell" | "project";
  /** A device parameter or a passive: the part's name, and for a device the parameter and the package device. */
  part?: string;
  key?: string;
  device?: string;
  /** The design's value now. */
  base: number;
  /** The design writes this value as an expression; Apply replaces it with the tuned number. */
  expr?: string;
  /** The slider's range; values typed outside it widen it, within the package's limits. */
  min: number;
  max: number;
  /** Grid the value lands on (a package's manufacturing step, 1 for integers); null for any value. */
  step: number | null;
  integer: boolean;
  log: boolean;
  /** The package's own limits, never crossed. */
  lo?: number;
  hi?: number;
  /** A device parameter: the part's parameters as drawn, so a paired size reads its partner's design value. */
  drawn?: Record<string, number>;
}

/** Positions of a continuous slider. */
export const SLIDER_STEPS = 1000;

const same = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b), 1e-30);
const tidy = (v: number) => Number(v.toPrecision(9));
const SI = /^(V|A|Ω|F|H|Hz|s|W)$/;
const PASSIVE_UNIT: Record<string, string> = { res: "Ω", cap: "F", ind: "H" };
const PASSIVE_NAME: Record<string, string> = { res: "resistance", cap: "capacitance", ind: "inductance" };

/** A value as the panel shows it: engineering notation for SI units and bare numbers, plain with µm. */
export function formatTuned(t: Pick<Tunable, "unit">, v: number, digits = 5): string {
  if (!Number.isFinite(v)) return "–";
  if (!t.unit || SI.test(t.unit)) return eng(v, t.unit, digits);
  return `${Number(v.toPrecision(digits + 1))} ${t.unit}`;
}

/** The number in a field ("2.5", "100p", "1.8 V"); null when it is not one. */
export function parseTuned(text: string): number | null {
  return parseEng(text.trim().replace(/\s*(?:µm|um)$/i, "").trim());
}

/** The default slider range around a value: a factor of four either way, ten for passives; log when it spans a decade. */
export function defaultRange(base: number, opts: { lo?: number; hi?: number; factor?: number; integer?: boolean } = {}): { min: number; max: number; log: boolean } {
  const f = opts.factor ?? 4;
  let min: number;
  let max: number;
  if (opts.integer) {
    min = Math.max(opts.lo ?? 1, 1);
    max = Math.max(min + 1, Math.round(Math.max(base * f, base + 8)));
  } else if (base > 0) {
    min = base / f;
    max = base * f;
  } else if (base < 0) {
    min = base * f;
    max = base / f;
  } else {
    min = -1;
    max = 1;
  }
  if (opts.lo !== undefined) min = Math.max(min, opts.lo);
  if (opts.hi !== undefined) max = Math.min(max, opts.hi);
  if (max <= min) max = min + (Math.abs(min) || 1);
  return { min: tidy(min), max: tidy(max), log: !opts.integer && min > 0 && max / min >= 10 };
}

function deviceOf(pdk: Pdk, ref: string) {
  try {
    return findDevice(pdk, ref);
  } catch {
    return null;
  }
}

function deviceTunables(part: Part, pdk: Pdk): Tunable[] {
  const dev = part.device ? deviceOf(pdk, part.device) : null;
  if (!dev || !part.device) return [];
  const out: Tunable[] = [];
  const drawn: Record<string, number> = {};
  for (const [key, def] of Object.entries(dev.params)) {
    const v = part.params?.[key] ?? def.default;
    if (Number.isFinite(v)) drawn[key] = v;
  }
  for (const [key, def] of Object.entries(dev.params)) {
    const choices = paramChoices(pdk, part.device, key);
    if (choices && choices.length < 2) continue;
    const base = part.params?.[key] ?? def.default;
    if (!Number.isFinite(base)) continue;
    const range = choices ? { min: Math.min(...choices), max: Math.max(...choices), log: false } : defaultRange(base, { lo: def.min, hi: def.max, integer: def.integer });
    out.push({
      id: `${part.name}.${key}`,
      kind: "param",
      label: `${part.name} ${def.label}`,
      unit: def.unit === "um" ? "µm" : def.unit,
      part: part.name,
      key,
      device: part.device,
      base,
      ...(part.paramExprs?.[key] ? { expr: part.paramExprs[key] } : {}),
      min: Math.min(range.min, base),
      max: Math.max(range.max, base),
      step: def.integer ? 1 : def.step && def.step > 0 && !choices ? def.step : null,
      integer: !!def.integer,
      log: range.log,
      ...(def.min !== undefined ? { lo: def.min } : {}),
      ...(def.max !== undefined ? { hi: def.max } : {}),
      drawn,
    });
  }
  return out;
}

function passiveTunable(part: Part): Tunable | null {
  const unit = PASSIVE_UNIT[part.kind];
  if (!unit || part.value === undefined || !Number.isFinite(part.value)) return null;
  const range = defaultRange(part.value, { factor: 10, lo: 0 });
  return { id: `${part.name}.value`, kind: "value", label: part.name, unit, part: part.name, key: "value", base: part.value, ...(part.valueExpr ? { expr: part.valueExpr } : {}), min: range.min, max: range.max, step: null, integer: false, log: range.log, lo: 0 };
}

/** What a part offers to tune: a device's parameters, or a passive's value. */
export function partTunables(part: Part, pdk: Pdk): Tunable[] {
  if (!part.name) return [];
  if (part.kind === "device") return deviceTunables(part, pdk);
  const p = passiveTunable(part);
  return p ? [p] : [];
}

/** Every design variable the cell sees (its own, then the project's it does not redefine), with its value now. */
export function variableTunables(cell: Cell, env: Env): Tunable[] {
  const { values } = cellDesignVars(cell, env);
  const out: Tunable[] = [];
  const add = (name: string, scope: "cell" | "project", text: string) => {
    const base = values[name];
    if (base === undefined || !Number.isFinite(base) || out.some((t) => t.name === name)) return;
    const literal = parseEng(text);
    const range = defaultRange(base);
    out.push({ id: `var:${name}`, kind: "var", label: name, unit: "", name, scope, base, ...(literal === null || !same(literal, base) ? { expr: text } : {}), min: range.min, max: range.max, step: null, integer: false, log: range.log });
  };
  for (const [k, v] of Object.entries(cell.params ?? {})) add(k, "cell", v);
  for (const [k, v] of Object.entries(env.project.params ?? {})) add(k, "project", v);
  return out;
}

/** Everything of the open cell that can be tuned: variables first, then each part's in drawing order. */
export function tunableCandidates(cell: Cell, env: Env): Tunable[] {
  return [...variableTunables(cell, env), ...cell.parts.flatMap((p) => partTunables(p, env.pdk))];
}

/** A short name for a part's tunable in a list ("W", "Resistance"). */
export function tunableShortLabel(t: Tunable, part?: Part): string {
  if (t.kind === "var") return t.label;
  if (t.kind === "value") return part ? PASSIVE_NAME[part.kind] ?? "value" : "value";
  return t.label.slice((t.part ?? "").length + 1) || (t.key ?? "");
}

// ---------- values the package allows ----------

/** The values a tunable may take now, when it is a fixed list (the package's choices, or the sizes its other paired value allows). */
export function allowedValues(t: Tunable, pdk: Pdk | null, values: Record<string, number> = {}): number[] | null {
  if (t.kind !== "param" || !pdk || !t.device || !t.key) return null;
  const dev = deviceOf(pdk, t.device);
  const current: Record<string, number | undefined> = {};
  for (const k of Object.keys(dev?.params ?? {})) current[k] = values[`${t.part}.${k}`] ?? t.drawn?.[k];
  const paired = pairedChoices(pdk, t.device, t.key, current);
  const list = paired?.length ? paired : paramChoices(pdk, t.device, t.key);
  return list?.length ? [...list].sort((a, b) => a - b) : null;
}

function nearest(list: number[], v: number): number {
  let best = list[0];
  for (const x of list) if (Math.abs(x - v) < Math.abs(best - v)) best = x;
  return best;
}

/**
 * The value a tunable actually takes for `v`: inside the package's limits, on its list of
 * values, an integer, or on its manufacturing step, so a slider never lands on a value the
 * checks refuse. `problem` is the package's reason when even the snapped value is not offered.
 */
export function snapTuned(t: Tunable, v: number, pdk: Pdk | null, values: Record<string, number> = {}): { value: number; problem: string | null } {
  let x = Number.isFinite(v) ? v : t.base;
  if (t.lo !== undefined) x = Math.max(x, t.lo);
  if (t.hi !== undefined) x = Math.min(x, t.hi);
  const list = allowedValues(t, pdk, values);
  if (list) x = nearest(list, x);
  else if (t.integer) x = Math.round(x);
  else if (t.step) {
    const def: PdkParam | undefined = pdk && t.device && t.key ? deviceOf(pdk, t.device)?.params[t.key] : undefined;
    x = def ? snapToParamStep(def, x) : tidy(Math.round(x / t.step) * t.step);
  } else x = tidy(x);
  const problem = pdk && t.kind === "param" && t.device && t.key ? paramValueProblem(pdk, t.device, t.key, x, { fixedCell: false }) : null;
  return { value: x, problem };
}

// ---------- slider position <-> value ----------

/** The last slider position (positions run 0..n): one per allowed value, per step, or SLIDER_STEPS. */
export function sliderSteps(t: Tunable, list: number[] | null = null): number {
  if (list) return Math.max(1, list.length - 1);
  const span = t.max - t.min;
  if (t.integer) return Math.max(1, Math.min(SLIDER_STEPS, Math.round(span)));
  if (t.step && !t.log) {
    const n = Math.round(span / t.step);
    if (n >= 1 && n <= SLIDER_STEPS) return n;
  }
  return SLIDER_STEPS;
}

/** The value at slider position `pos` (0..sliderSteps), before snapping. */
export function sliderToValue(t: Tunable, pos: number, list: number[] | null = null): number {
  const n = sliderSteps(t, list);
  const f = Math.max(0, Math.min(1, pos / n));
  if (list) return list[Math.round(f * (list.length - 1))];
  if (t.log && t.min > 0 && t.max > 0) return t.min * (t.max / t.min) ** f;
  return t.min + (t.max - t.min) * f;
}

/** The slider position (0..sliderSteps) nearest a value. */
export function valueToSlider(t: Tunable, v: number, list: number[] | null = null): number {
  const n = sliderSteps(t, list);
  if (list) {
    let best = 0;
    for (let i = 0; i < list.length; i++) if (Math.abs(list[i] - v) < Math.abs(list[best] - v)) best = i;
    return best;
  }
  let f: number;
  if (t.log && t.min > 0 && t.max > 0 && v > 0) f = Math.log(v / t.min) / Math.log(t.max / t.min);
  else f = t.max === t.min ? 0 : (v - t.min) / (t.max - t.min);
  return Math.round(Math.max(0, Math.min(1, f)) * n);
}

/** The range after a value outside it was typed: widened to take it in. */
export function widenRange(t: Tunable, v: number): Tunable {
  if (v >= t.min && v <= t.max) return t;
  const min = Math.min(t.min, v);
  const max = Math.max(t.max, v);
  return { ...t, min, max, log: t.log && min > 0 };
}

/**
 * A new slider range from the panel's fields. Refused (with what to do) when the range is
 * empty or crosses the package's limits; a log scale needs a positive range.
 */
export function setRange(t: Tunable, patch: { min?: number; max?: number; step?: number | null; log?: boolean }): Tunable | { error: string } {
  const min = patch.min ?? t.min;
  const max = patch.max ?? t.max;
  if (!(max > min)) return { error: "The maximum must be above the minimum. Enter a larger maximum." };
  if (t.lo !== undefined && min < t.lo - 1e-12) return { error: `The package allows ${formatTuned(t, t.lo)} at least. Enter a larger minimum.` };
  if (t.hi !== undefined && max > t.hi + 1e-12) return { error: `The package allows ${formatTuned(t, t.hi)} at most. Enter a smaller maximum.` };
  const log = patch.log ?? t.log;
  if (log && min <= 0) return { error: "A log scale needs a range above zero. Enter a positive minimum." };
  const step = patch.step === undefined ? t.step : patch.step && patch.step > 0 ? patch.step : t.integer ? 1 : null;
  return { ...t, min, max, step, log };
}

// ---------- overrides ----------

/** What a tuned run changes, by where it is written. Empty maps when nothing differs from the design. */
export interface TuneOverrides {
  cellVars: Record<string, string>;
  projectVars: Record<string, string>;
  /** By part name: device parameters (numbers in the package's units) and a passive's value. */
  parts: Record<string, { params?: Record<string, number>; value?: number }>;
}

/** A variable's value as written into the design: a plain number, 9 significant digits. */
export const varText = (v: number) => String(tidy(v));

/** The tunables whose value differs from the design's. */
export function changedTunables(items: Tunable[], values: Record<string, number>): Tunable[] {
  return items.filter((t) => values[t.id] !== undefined && !same(values[t.id], t.base));
}

export function buildOverrides(items: Tunable[], values: Record<string, number>): TuneOverrides {
  const out: TuneOverrides = { cellVars: {}, projectVars: {}, parts: {} };
  for (const t of changedTunables(items, values)) {
    const v = values[t.id];
    if (t.kind === "var" && t.name) (t.scope === "project" ? out.projectVars : out.cellVars)[t.name] = varText(v);
    else if (t.part) {
      const entry = (out.parts[t.part] ??= {});
      if (t.kind === "value") entry.value = v;
      else if (t.key) (entry.params ??= {})[t.key] = v;
    }
  }
  return out;
}

export const isEmptyOverrides = (o: TuneOverrides) => !Object.keys(o.cellVars).length && !Object.keys(o.projectVars).length && !Object.keys(o.parts).length;

/** A key for a set of values: two runs with the same key simulated the same thing. */
export function overridesKey(o: TuneOverrides): string {
  const sorted = (r: Record<string, unknown>) => Object.keys(r).sort().map((k) => [k, r[k]]);
  return JSON.stringify([sorted(o.cellVars), sorted(o.projectVars), Object.keys(o.parts).sort().map((k) => [k, o.parts[k].value ?? null, sorted(o.parts[k].params ?? {})])]);
}

function tunePart(part: Part, o: TuneOverrides["parts"][string]): Part {
  let next: Part = part;
  if (o.params) {
    const exprs = { ...(part.paramExprs ?? {}) };
    for (const k of Object.keys(o.params)) delete exprs[k];
    const { paramExprs: _drop, ...rest } = part;
    next = { ...rest, params: { ...(part.params ?? {}), ...o.params }, ...(Object.keys(exprs).length ? { paramExprs: exprs } : {}) };
  }
  if (o.value !== undefined) {
    const { valueExpr: _drop, ...rest } = next;
    next = { ...rest, value: o.value };
  }
  return next;
}

/**
 * The project with the overrides written into the cell (its variables and parts) and the
 * project's variables, every stored number brought in line with its expressions. Used for the
 * tuned runs (never shown or saved) and by Apply. The same object when there is nothing to do.
 */
export function applyOverrides(project: Project, cellId: string, o: TuneOverrides): Project {
  if (isEmptyOverrides(o)) return project;
  const cells = project.cells.map((c) => {
    if (c.id !== cellId) return c;
    const parts = Object.keys(o.parts).length ? c.parts.map((p) => (o.parts[p.name] ? tunePart(p, o.parts[p.name]) : p)) : c.parts;
    return { ...c, parts, ...(Object.keys(o.cellVars).length ? { params: { ...(c.params ?? {}), ...o.cellVars } } : {}) };
  });
  const params = Object.keys(o.projectVars).length ? { ...(project.params ?? {}), ...o.projectVars } : project.params;
  return withEvaluatedLiterals({ ...project, cells, ...(params ? { params } : {}) });
}

/**
 * The tunables brought up to date with the design (after an edit, Apply, undo): each one's
 * design value and expression read again, its range widened to take the value in; one whose
 * part or variable is gone is dropped.
 */
export function refreshTunables(items: Tunable[], cell: Cell, env: Env): Tunable[] {
  const now = new Map(tunableCandidates(cell, env).map((t) => [t.id, t]));
  const out: Tunable[] = [];
  for (const t of items) {
    const n = now.get(t.id);
    if (!n) continue;
    const drawnSame = !t.drawn || (n.drawn && Object.keys(n.drawn).every((k) => same(n.drawn![k], t.drawn![k])));
    if (same(n.base, t.base) && n.expr === t.expr && n.scope === t.scope && drawnSame) out.push(t);
    else out.push(widenRange({ ...t, base: n.base, scope: n.scope, ...(n.expr ? { expr: n.expr } : { expr: undefined }), ...(n.drawn ? { drawn: n.drawn } : {}) }, n.base));
  }
  return out;
}

// ---------- when tuning runs: debounce and latest wins ----------

/**
 * The tuning loop. A change (re)arms the debounce timer and cancels a run in flight; when the
 * timer fires a run starts, or, while the cancelled run is still stopping, as soon as it ends.
 * The run reads the values when it starts, so the latest value always wins.
 */
export interface TuneMachine {
  /** The debounce timer is armed. */
  timer: boolean;
  /** A tuning run is in flight (until its `done`). */
  running: boolean;
  /** The run in flight was asked to stop. */
  cancelling: boolean;
  /** The timer fired while a run was still stopping: start once it is done. */
  due: boolean;
}

export type TuneEvent = "change" | "timer" | "done" | "stop";
/** arm: (re)start the debounce timer; disarm: clear it; cancel: stop the run in flight; start: start a run. */
export type TuneEffect = "arm" | "disarm" | "cancel" | "start";

export const idleMachine: TuneMachine = { timer: false, running: false, cancelling: false, due: false };

/** Debounce after the last change, in ms. */
export const TUNE_DEBOUNCE_MS = 300;

export function tuneStep(m: TuneMachine, e: TuneEvent): { m: TuneMachine; effects: TuneEffect[] } {
  switch (e) {
    case "change": {
      const effects: TuneEffect[] = ["arm"];
      if (m.running && !m.cancelling) effects.push("cancel");
      return { m: { ...m, timer: true, due: false, cancelling: m.running }, effects };
    }
    case "timer":
      if (!m.timer) return { m, effects: [] };
      if (m.running) return { m: { ...m, timer: false, due: true }, effects: [] };
      return { m: { ...m, timer: false, running: true }, effects: ["start"] };
    case "done":
      if (!m.running) return { m, effects: [] };
      if (m.due) return { m: { ...m, running: true, cancelling: false, due: false }, effects: ["start"] };
      return { m: { ...m, running: false, cancelling: false }, effects: [] };
    case "stop": {
      const effects: TuneEffect[] = [];
      if (m.timer) effects.push("disarm");
      if (m.running && !m.cancelling) effects.push("cancel");
      return { m: { ...m, timer: false, due: false, cancelling: m.running }, effects };
    }
  }
}

/** What the panel says the loop is doing. */
export function machinePhase(m: TuneMachine): "idle" | "waiting" | "running" {
  return m.running ? "running" : m.timer ? "waiting" : "idle";
}
