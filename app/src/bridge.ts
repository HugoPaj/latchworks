// The only file that talks to the backend. Inside the desktop app it calls Rust;
// in a plain browser (development) it calls tools/dev-backend.ts over HTTP.

import type { Pdk } from "../../core/pdk.ts";
import { decodeFrame, type FrameColumn, type ResultHeader } from "../../core/wire.ts";

export interface PdkInfo {
  pdk: Pdk;
  installed: boolean;
}

export interface PlotData {
  name: string;
  vars: { name: string; type: string }[];
  /** Number of points of every variable. */
  points: number;
  /**
   * One column per variable, the simulator's own 64-bit values. For complex plots (AC
   * analysis), the real parts. In a large result a column that has not been fetched yet
   * is empty; `pending` lists those. Read through the accessors in model/results.ts.
   */
  data: Float64Array[];
  /** Imaginary parts, present only for complex plots. */
  imag?: Float64Array[];
  /** Which point of a parameter sweep, temperature sweep or Monte Carlo run this plot is. */
  run?: { index: number; value: number; label: string };
  /** Large results only: where the columns that were not sent can be fetched from. */
  pending?: { result: number; plot: number; missing: number[] };
}

export type SimOutput =
  | { ok: true; plots: PlotData[]; log: string; seconds: number; /** Stopped part-way: the plots hold what had been calculated. */ partial?: boolean }
  | { ok: false; message: string; log: string; cancelled?: boolean };

/** How far a running job has got. `value` is the latest sweep value written (time, for a transient run). */
export interface JobProgress {
  seconds: number;
  plot: string | null;
  value: number | null;
}

/** Splits a binary result message (core/wire.ts) into plots. */
export function decodeResult(buffer: ArrayBuffer): SimOutput {
  const { header, columns } = decodeFrame<ResultHeader & { columns?: FrameColumn[] }>(buffer);
  if (!header.ok) return header;
  const plots: PlotData[] = header.plots.map((p, i) => ({
    name: p.name,
    vars: p.vars,
    points: p.points,
    data: p.vars.map(() => EMPTY),
    ...(p.complex ? { imag: p.vars.map(() => EMPTY) } : {}),
    ...(header.result !== null ? { pending: { result: header.result, plot: i, missing: p.vars.map((_, v) => v) } } : {}),
  }));
  header.columns.forEach((c, k) => fill(plots[c.plot], c, columns[k]));
  // Small plots of a large result (an operating point beside a long transient) arrive whole.
  for (const p of plots) if (p.pending && p.pending.missing.length === 0) delete p.pending;
  return { ok: true, plots, log: header.log, seconds: header.seconds, ...(header.partial ? { partial: true } : {}) };
}

const EMPTY = new Float64Array(0);

function fill(plot: PlotData, c: FrameColumn, values: Float64Array) {
  if (c.imag) plot.imag![c.variable] = values;
  else {
    plot.data[c.variable] = values;
    if (plot.pending) plot.pending.missing = plot.pending.missing.filter((v) => v !== c.variable);
  }
}

/** Puts fetched columns into a copy of the plot, leaving the original untouched. */
export function withColumns(plot: PlotData, buffer: ArrayBuffer): PlotData {
  const { header, columns } = decodeFrame<{ columns: FrameColumn[] }>(buffer);
  const next: PlotData = { ...plot, data: [...plot.data], ...(plot.imag ? { imag: [...plot.imag] } : {}), ...(plot.pending ? { pending: { ...plot.pending } } : {}) };
  header.columns.forEach((c, k) => fill(next, c, columns[k]));
  if (next.pending && next.pending.missing.length === 0) delete next.pending;
  return next;
}

export interface Backend {
  listPdks(): Promise<PdkInfo[]>;
  /** `job` names the run so `progress` and `cancel` can refer to it while it is going. */
  simulate(pdkId: string, netlist: string, job?: string): Promise<SimOutput>;
  /** Fetches columns of a large result that were not sent with it; resolves to the plot with them filled in. */
  columns(plot: PlotData, vars: number[]): Promise<PlotData>;
  /** Tells the backend that these large results are no longer shown, so it can delete them. */
  release(results: number[]): Promise<void>;
  /** Stops running jobs; their `simulate` calls then resolve (with partial results where there are any). */
  cancel(jobs: string[]): Promise<void>;
  progress(job: string): Promise<JobProgress | null>;
  defaultProjectsDir(): Promise<string>;
  pickFolder(title: string, startAt?: string): Promise<string | null>;
  /** Relative path -> text, or null when the folder holds no project. */
  readProject(dir: string): Promise<Record<string, string> | null>;
  writeProject(dir: string, files: Record<string, string>): Promise<void>;
  /** Ask where to save, then write. Resolves false when cancelled. */
  saveFile(suggestedName: string, content: string | Uint8Array, startAt?: string): Promise<boolean>;
  /** Keeps a copy of a cell file in the project's history; resolves false when nothing changed. */
  snapshot(dir: string, key: string, text: string, keep: number): Promise<boolean>;
  listVersions(dir: string, file: string, key: string): Promise<Versions>;
  readVersion(dir: string, key: string, version: { snapshot: string } | { commit: string; path: string }): Promise<string>;
  /** Lets the user choose a file and returns its text; null when cancelled. */
  pickTextFile(title: string, startAt?: string): Promise<{ name: string; text: string } | null>;
}

export interface Versions {
  snapshots: { name: string; at: number }[];
  /** Null when the project is not in a git repository (or git is not installed). */
  commits: { sha: string; at: string; author: string; subject: string; path: string }[] | null;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const dialog = await import("@tauri-apps/plugin-dialog");
  return {
    listPdks: () => invoke("list_pdks"),
    simulate: async (pdkId, netlist, job) => decodeResult(await invoke<ArrayBuffer>("simulate", { pdkId, netlist, job: job ?? null })),
    columns: async (plot, vars) => withColumns(plot, await invoke<ArrayBuffer>("result_columns", { result: plot.pending!.result, plot: plot.pending!.plot, vars })),
    release: (results) => invoke("release_results", { results }),
    cancel: (jobs) => invoke("cancel_jobs", { jobs }),
    progress: (job) => invoke("job_progress", { job }),
    defaultProjectsDir: () => invoke("default_projects_dir"),
    pickFolder: async (title, startAt) => {
      const r = await dialog.open({ directory: true, multiple: false, title, defaultPath: startAt });
      return typeof r === "string" ? r : null;
    },
    readProject: (dir) => invoke("read_project", { dir }),
    writeProject: (dir, files) => invoke("write_project", { dir, files }),
    saveFile: async (suggestedName, content, startAt) => {
      const path = await dialog.save({ defaultPath: startAt ? `${startAt}/${suggestedName}` : suggestedName });
      if (!path) return false;
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      await invoke("write_file", { path, bytes: Array.from(bytes) });
      return true;
    },
    snapshot: (dir, key, text, keep) => invoke("snapshot", { dir, key, text, keep }),
    listVersions: (dir, file, key) => invoke("list_versions", { dir, file, key }),
    readVersion: (dir, key, version) => invoke("read_version", { dir, key, ...version }),
    pickTextFile: async (title, startAt) => {
      const path = await dialog.open({ multiple: false, title, defaultPath: startAt, filters: [{ name: "Latchworks schematic", extensions: ["json"] }] });
      if (typeof path !== "string") return null;
      return { name: path.split(/[\\/]/).pop() ?? path, text: await invoke<string>("read_text_file", { path }) };
    },
  };
}

function httpBackend(): Backend {
  const call = async (method: string, args: unknown) => {
    const res = await fetch(`/api/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  };
  const binary = async (method: string, args: unknown) => {
    const res = await fetch(`/api/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(await res.text());
    return res.arrayBuffer();
  };
  return {
    listPdks: () => call("listPdks", {}),
    simulate: async (pdkId, netlist, job) => decodeResult(await binary("simulate", { pdkId, netlist, job })),
    columns: async (plot, vars) => withColumns(plot, await binary("columns", { result: plot.pending!.result, plot: plot.pending!.plot, vars })),
    release: (results) => call("release", { results }),
    cancel: (jobs) => call("cancel", { jobs }),
    progress: (job) => call("progress", { job }),
    defaultProjectsDir: () => call("defaultProjectsDir", {}),
    pickFolder: async () => null,
    readProject: (dir) => call("readProject", { dir }),
    writeProject: (dir, files) => call("writeProject", { dir, files }),
    saveFile: async (suggestedName, content) => {
      const blob = new Blob([content as BlobPart]);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = suggestedName;
      a.click();
      URL.revokeObjectURL(a.href);
      return true;
    },
    snapshot: (dir, key, text, keep) => call("snapshot", { dir, key, text, keep }),
    listVersions: (dir, file, key) => call("listVersions", { dir, file, key }),
    readVersion: (dir, key, version) => call("readVersion", { dir, key, ...version }),
    pickTextFile: () =>
      new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.onchange = async () => {
          const f = input.files?.[0];
          resolve(f ? { name: f.name, text: await f.text() } : null);
        };
        input.oncancel = () => resolve(null);
        input.click();
      }),
  };
}

let cached: Promise<Backend> | null = null;
export function backend(): Promise<Backend> {
  cached ??= isTauri ? tauriBackend() : Promise.resolve(httpBackend());
  return cached;
}

export const canBrowseFolders = isTauri;
