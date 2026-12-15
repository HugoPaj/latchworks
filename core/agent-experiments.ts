// Experiment branches for AI-assisted design exploration: fork -> edit -> compare -> promote.
// Pure: uses core/model/diff.ts without DOM or UI dependencies. Held in memory; an
// `ExperimentPersistence` (the MCP server's is `<project>/.latchworks/experiments/`) keeps them
// across server processes.

import type { Pdk } from "./pdk.ts";
import { diffCells, type CellDiff } from "./model/diff.ts";
import type { Env } from "./model/symbols.ts";
import type { Cell, Project } from "./model/types.ts";

/** Finds a cell by name (case-insensitive) or id. */
export function findCell(project: Project, name?: string): Cell | undefined {
  if (!name) return project.cells[0];
  return project.cells.find((c) => c.name === name || c.id === name) ?? project.cells.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

export interface Experiment {
  name: string;
  note?: string;
  created: string;
  /** Experiment it was forked from, or "live". */
  parent: string;
  project: Project;
  /** Last metrics recorded for it (by measurement name). */
  metrics?: Record<string, number | null>;
}

export interface MetricDelta {
  name: string;
  a: number | null;
  b: number | null;
  delta: number | null;
  pct: number | null;
  /** Spec limits from the experiment's cell, when known. */
  min?: number;
  max?: number;
  passA?: boolean | null;
  passB?: boolean | null;
}

export interface ExperimentComparison {
  experiment: string;
  cell: string;
  diff: { summary: string; identical: boolean; connectivityChanged: boolean; parts: { name: string; status: string; tags: string[]; fields: string[] }[]; settings: string[] };
  metrics: MetricDelta[];
  /** Specs passing in base vs experiment, when limits are known. */
  score: { base: number; experiment: number; total: number } | null;
  verdict: string;
}

const passOf = (v: number | null | undefined, min?: number, max?: number): boolean | null => (v === null || v === undefined ? null : (min === undefined || v >= min) && (max === undefined || v <= max));

/** Where experiments outlive the process: read once on first use, written on every change. */
export interface ExperimentPersistence {
  load(): Experiment[];
  save(e: Experiment): void;
  remove(name: string): void;
}

/** Named project branches an agent can try ideas on before promoting the winner. */
export class ExperimentManager {
  private loaded = new Map<string, Experiment>();
  private pdkFor: (id: string) => Pdk;
  private persist: (() => ExperimentPersistence | null) | null;
  private loadedFrom: ExperimentPersistence | null | undefined = undefined;

  /** `persist` is asked on every use, so a server that moves to another folder follows it. */
  constructor(pdkFor: (id: string) => Pdk, persist?: () => ExperimentPersistence | null) {
    this.pdkFor = pdkFor;
    this.persist = persist ?? null;
  }

  private get items(): Map<string, Experiment> {
    const p = this.persist?.() ?? null;
    if (p !== this.loadedFrom) {
      this.loadedFrom = p;
      if (p) {
        // Ones made in memory before the folder was known are kept (and written there).
        const mem = [...this.loaded.values()];
        this.loaded = new Map(p.load().map((e) => [e.name, e]));
        for (const e of mem) if (!this.loaded.has(e.name)) {
          this.loaded.set(e.name, e);
          p.save(e);
        }
      }
    }
    return this.loaded;
  }

  private saved(e: Experiment): Experiment {
    this.persist?.()?.save(e);
    return e;
  }

  fork(name: string, project: Project, note?: string, parent = "live"): Experiment {
    const key = name.trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error("Experiment names use letters, digits, '.', '_' or '-' (up to 64).");
    if (this.items.has(key)) throw new Error(`Experiment "${key}" already exists; drop it first or choose another name.`);
    const e: Experiment = { name: key, ...(note ? { note } : {}), created: new Date().toISOString(), parent, project: structuredClone(project) };
    this.items.set(key, e);
    return this.saved(e);
  }

  get(name: string): Experiment {
    const e = this.items.get(name.trim());
    if (!e) throw new Error(`No experiment "${name}". Experiments: ${[...this.items.keys()].join(", ") || "(none)"}.`);
    return e;
  }

  has(name: string): boolean {
    return this.items.has(name.trim());
  }

  update(name: string, project: Project): Experiment {
    const e = this.get(name);
    e.project = project;
    return this.saved(e);
  }

  setMetrics(name: string, metrics: Record<string, number | null>) {
    this.saved(Object.assign(this.get(name), { metrics }));
  }

  list(): { name: string; note?: string; created: string; parent: string; cells: string[]; pdk: string; metrics?: Record<string, number | null> }[] {
    return [...this.items.values()].map((e) => ({ name: e.name, ...(e.note ? { note: e.note } : {}), created: e.created, parent: e.parent, cells: e.project.cells.map((c) => c.name), pdk: e.project.pdk.id, ...(e.metrics ? { metrics: e.metrics } : {}) }));
  }

  drop(name: string): boolean {
    const gone = this.items.delete(name.trim());
    if (gone) this.persist?.()?.remove(name.trim());
    return gone;
  }

  /** Structural diff of one cell (base -> experiment) plus metric deltas (A = base, B = experiment). */
  compare(baseProject: Project, expName: string, cellName: string | undefined, metricsA?: Record<string, number | null>, metricsB?: Record<string, number | null>): ExperimentComparison {
    const e = this.get(expName);
    const before = findCell(baseProject, cellName);
    const after = findCell(e.project, cellName ?? before?.name);
    if (!before || !after) throw new Error(`Cell "${cellName ?? "(first)"}" is not in both the base and experiment "${expName}".`);
    const envA: Env = { pdk: this.pdkFor(baseProject.pdk.id), project: baseProject };
    const envB: Env = { pdk: this.pdkFor(e.project.pdk.id), project: e.project };
    const diff = summariseDiff(diffCells(before, after, envA, envB), before, after);
    const limits = new Map((after.specs?.measurements ?? before.specs?.measurements ?? []).map((m) => [m.name, m]));
    const names = [...new Set([...Object.keys(metricsA ?? {}), ...Object.keys(metricsB ?? e.metrics ?? {})])];
    const mb = metricsB ?? e.metrics ?? {};
    const metrics: MetricDelta[] = names.map((n) => {
      const a = metricsA?.[n] ?? null;
      const b = mb[n] ?? null;
      const lim = limits.get(n);
      return {
        name: n,
        a,
        b,
        delta: a !== null && b !== null ? b - a : null,
        pct: a !== null && b !== null && a !== 0 ? (100 * (b - a)) / Math.abs(a) : null,
        ...(lim?.min !== undefined ? { min: lim.min } : {}),
        ...(lim?.max !== undefined ? { max: lim.max } : {}),
        ...(lim && (lim.min !== undefined || lim.max !== undefined) ? { passA: passOf(a, lim.min, lim.max), passB: passOf(b, lim.min, lim.max) } : {}),
      };
    });
    const limited = metrics.filter((m) => m.passA !== undefined);
    const score = limited.length ? { base: limited.filter((m) => m.passA).length, experiment: limited.filter((m) => m.passB).length, total: limited.length } : null;
    const verdict = !score
      ? diff.identical
        ? "No structural differences."
        : `${diff.summary}. No spec limits to rank by.`
      : score.experiment > score.base
        ? `Experiment "${expName}" is better: ${score.experiment}/${score.total} specs pass vs ${score.base}/${score.total}.`
        : score.experiment < score.base
          ? `Experiment "${expName}" is worse: ${score.experiment}/${score.total} specs pass vs ${score.base}/${score.total}.`
          : `Tie on specs (${score.base}/${score.total}); compare margins in the metric deltas.`;
    return { experiment: expName, cell: after.name, diff, metrics, score, verdict };
  }

  /** Returns the winning project snapshot (to write to disk or the live session). */
  promote(expName: string): Project {
    return structuredClone(this.get(expName).project);
  }
}

/** Compact, name-based summary of a cell diff (ids replaced by part names). */
export function summariseDiff(diff: CellDiff, before: Cell, after: Cell): ExperimentComparison["diff"] {
  const nameOf = (id: string) => after.parts.find((p) => p.id === id)?.name || before.parts.find((p) => p.id === id)?.name || id;
  return {
    summary: diff.summary,
    identical: diff.identical,
    connectivityChanged: diff.connectivityChanged,
    parts: diff.parts
      .filter((p) => {
        const part = p.after ?? p.before;
        return part && !["label", "gnd", "vdd"].includes(part.kind);
      })
      .map((p) => ({ name: nameOf(p.id), status: p.status, tags: p.tags, fields: p.fields.filter((f) => !/^(x|y|rot|flip)$/.test(f.field)).map((f) => `${f.field}: ${f.from} → ${f.to}`) })),
    settings: diff.settings.map((f) => `${f.field}: ${f.from} → ${f.to}`),
  };
}

// ---------- layout variants ----------

/** What a layout variant is judged on (lower is better except where noted). */
export interface LayoutVariantMetrics {
  name: string;
  areaUm2: number;
  drc: number;
  lvsClean: boolean;
  lvsVerdict: string;
  /** Constraints without an error finding, of all. */
  constraintsPassing: number;
  constraintsTotal: number;
  /** Open ratsnest connections. */
  unrouted: number;
  totalC_F?: number;
  totalR_ohm?: number;
  couplingC_F?: number;
  /** Worst IR drop over its limit (1 = at the limit). */
  worstIrUse?: number;
  /** Worst electromigration utilization (1 = at the limit). */
  worstEmUse?: number;
  /** Post-layout spec values by name, when simulated. */
  specs?: Record<string, number | null>;
  /** Specs passing post-layout, when simulated and the cell has limits. */
  specsPassing?: number;
  /** The test bench the specs are of, when the cell has none of its own. */
  specsFrom?: string;
}

export interface LayoutVariantRanking {
  /** Best first. */
  ranked: (LayoutVariantMetrics & { rank: number; score: number; why: string })[];
  winner: string | null;
  verdict: string;
  /** Per metric, each variant's change against the first one given (the baseline). */
  deltas: Record<string, Record<string, number | null>>;
}

/**
 * Ranks layout variants: a variant that is LVS-clean, fully routed and DRC-clean comes first;
 * then the most constraints and post-layout specs passing; then the least area, coupling,
 * capacitance, IR drop and EM use (each relative to the best variant on it). Deterministic.
 */
export function rankLayoutVariants(variants: LayoutVariantMetrics[]): LayoutVariantRanking {
  if (!variants.length) return { ranked: [], winner: null, verdict: "No variants to compare.", deltas: {} };
  const minOf = (k: keyof LayoutVariantMetrics) => {
    const xs = variants.map((v) => v[k]).filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    return xs.length ? Math.min(...xs) : undefined;
  };
  const rel = (v: number | undefined, best: number | undefined) => (v === undefined || best === undefined ? 0 : best > 0 ? v / best - 1 : v > 0 ? 1 : 0);
  const best = { area: minOf("areaUm2"), cc: minOf("couplingC_F"), c: minOf("totalC_F"), r: minOf("totalR_ohm"), ir: minOf("worstIrUse"), em: minOf("worstEmUse") };
  const scored = variants.map((v) => {
    const hard = (v.lvsClean ? 0 : 1e6) + v.unrouted * 1e4 + v.drc * 1e3 + (v.constraintsTotal - v.constraintsPassing) * 1e2 - (v.specsPassing ?? 0) * 1e2;
    const soft = rel(v.areaUm2, best.area) + 0.5 * rel(v.couplingC_F, best.cc) + 0.5 * rel(v.totalC_F, best.c) + 0.25 * rel(v.totalR_ohm, best.r) + 0.5 * Math.max(0, (v.worstIrUse ?? 0) - 0.8) + 0.5 * Math.max(0, (v.worstEmUse ?? 0) - 0.8);
    const why = [
      v.lvsClean ? "LVS clean" : `LVS ${v.lvsVerdict}`,
      v.unrouted ? `${v.unrouted} unrouted` : "fully routed",
      v.drc ? `${v.drc} DRC` : "DRC clean",
      `${v.constraintsPassing}/${v.constraintsTotal} constraints`,
      `${Number(v.areaUm2.toPrecision(4))} µm²`,
      ...(v.couplingC_F !== undefined ? [`coupling ${Number((v.couplingC_F * 1e15).toPrecision(3))} fF`] : []),
      ...(v.specsPassing !== undefined ? [`${v.specsPassing} specs pass${v.specsFrom ? ` on ${v.specsFrom}` : ""}`] : []),
    ].join(", ");
    return { ...v, score: Number((hard + soft).toPrecision(8)), why };
  });
  const ranked = [...scored].sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).map((v, i) => ({ ...v, rank: i + 1 }));
  const base = variants[0];
  const keys: (keyof LayoutVariantMetrics)[] = ["areaUm2", "drc", "unrouted", "constraintsPassing", "totalC_F", "totalR_ohm", "couplingC_F", "worstIrUse", "worstEmUse", "specsPassing"];
  const deltas: Record<string, Record<string, number | null>> = {};
  for (const v of variants.slice(1)) {
    const d: Record<string, number | null> = {};
    for (const k of keys) {
      const a = base[k], b = v[k];
      if (typeof a === "number" && typeof b === "number") d[k] = Number((b - a).toPrecision(4));
      else if (a !== undefined || b !== undefined) d[k] = null;
    }
    deltas[v.name] = d;
  }
  const w = ranked[0];
  const verdict = ranked.length === 1 ? `Only ${w.name}: ${w.why}.` : `${w.name} wins: ${w.why}. Runner-up ${ranked[1].name}: ${ranked[1].why}.`;
  return { ranked, winner: w.name, verdict, deltas };
}
