// In-memory experiment branches for AI-assisted design exploration: fork -> edit -> compare -> promote.
// Pure: uses core/model/diff.ts without DOM or UI dependencies.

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

/** Named in-memory project branches an agent can try ideas on before promoting the winner. */
export class ExperimentManager {
  private items = new Map<string, Experiment>();
  private pdkFor: (id: string) => Pdk;

  constructor(pdkFor: (id: string) => Pdk) {
    this.pdkFor = pdkFor;
  }

  fork(name: string, project: Project, note?: string, parent = "live"): Experiment {
    const key = name.trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) throw new Error("Experiment names use letters, digits, '.', '_' or '-' (up to 64).");
    if (this.items.has(key)) throw new Error(`Experiment "${key}" already exists; drop it first or choose another name.`);
    const e: Experiment = { name: key, ...(note ? { note } : {}), created: new Date().toISOString(), parent, project: structuredClone(project) };
    this.items.set(key, e);
    return e;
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
    return e;
  }

  setMetrics(name: string, metrics: Record<string, number | null>) {
    this.get(name).metrics = metrics;
  }

  list(): { name: string; note?: string; created: string; parent: string; cells: string[]; pdk: string; metrics?: Record<string, number | null> }[] {
    return [...this.items.values()].map((e) => ({ name: e.name, ...(e.note ? { note: e.note } : {}), created: e.created, parent: e.parent, cells: e.project.cells.map((c) => c.name), pdk: e.project.pdk.id, ...(e.metrics ? { metrics: e.metrics } : {}) }));
  }

  drop(name: string): boolean {
    return this.items.delete(name.trim());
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
