// Shared ground of the MCP server's modules: the server's name and protocol versions, its types
// (options, stores, live link, tools), defining a tool, the argument and project helpers every
// tool family uses, running a simulation for a tool, and where tools may write files.

import { undrivenInputsNote } from "../core/model/checks.ts";
import { addTestbench, listTestbenches, switchTestbench } from "../app/src/model/testbenches.ts";
import type { SignoffCheck, SignoffReport } from "../core/signoff.ts";
import { withEvaluatedLiterals } from "../core/model/expr-literals.ts";
import { describeSimFailure, simFailureText } from "./sim-failure.ts";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ExperimentManager, findCell, parseQuantity } from "../core/agent-ops.ts";
import type { AnalogLintReport } from "../core/analog-lint.ts";
import { hbAmplitude, hbThd } from "../core/harmonic-balance.ts";
import type { LayoutCell } from "../core/layout.ts";
import { acMeasures, bode, stbMeasures } from "../core/measure.ts";
import { listPdkIds, loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import type { SimulatorEngine } from "../core/simulators.ts";
import type { SpecSummaryRow } from "../core/tapeout.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { enabledAnalyses } from "../core/model/analyses.ts";
import { configuredForRun } from "../core/model/view-config.ts";
import { readPoleZero } from "../core/pole-zero.ts";
import { opSnapshot } from "../app/src/model/oppoint.ts";
import { plotKind } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import { contextOf, measureAll, sourcesOf } from "../app/src/model/specs.ts";
import type { Env } from "../core/model/symbols.ts";
import { defaultSim, uid, type Cell, type Measurement, type Project, type SimSettings } from "../core/model/types.ts";
import type { Circuit } from "../core/netlist.ts";
import { postLayout, runPlannedHeadless } from "./cli.ts";
import { projectMacroCells, provideMacroFiles } from "../core/digital-macro-node.ts";
import type { Pdk } from "../core/pdk.ts";
import type { TransientPhaseNoise } from "../core/rf-phase-noise.ts";
import { TOOL_SCHEMAS } from "./mcp-schemas.ts";
import { pinProblems } from "../core/version-pins.ts";
import { runningVersions } from "../core/versions-node.ts";
import type { SocketLike } from "./mcp-session.ts";

export const SERVER_NAME = "latchworks";
export const SERVER_VERSION = "0.1.0";
export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// ---------- types ----------

export interface McpServerOptions {
  /** Headless project folder (project.json); created when missing. */
  projectDir?: string;
  /** An in-memory project (tests, embedding). */
  project?: Project;
  /** Live session link ws://host:port#room.key. */
  session?: string;
  /** Disable E2EE for legacy plaintext relay rooms (default: false, E2EE enabled). */
  plaintext?: boolean;
  /** Name shown to other people in a live session. */
  name?: string;
  /** PDK of a new project (default sky130). */
  pdk?: string;
  /** Where tapeout bundles and GDS files go (default: <projectDir>/tapeout or a temp folder). */
  outDir?: string;
  /** Diagnostics sink (default: stderr). */
  log?: (line: string) => void;
  /**
   * Attach to the Latchworks app on this computer when it has the project open (default:
   * false here, true from the command line unless --no-app).
   */
  appLink?: boolean;
}

export interface Store {
  kind: "memory" | "project" | "session" | "app";
  read(): Project;
  write(next: Project): void;
}

/** A cell's saved layout as last read, with the cell's id (a cell removed and another made under its name is another cell). */
export interface SavedLayoutSeen {
  id: string;
  layout: LayoutCell | undefined;
}

export interface Runtime {
  plots?: PlotData[];
  /** `plots` came from a post-layout run: the analog lint, which reads the schematic's devices, simulates again. */
  plotsAfterLayout?: boolean;
  op?: ReturnType<typeof opSnapshot>;
  lint?: AnalogLintReport;
  layout?: LayoutCell;
  specs?: SpecSummaryRow[];
  /** The foundry decks' results on `layout` (generate_and_verify_layout signoff=true), for the tapeout precheck. */
  /**
   * A regenerated core that could not go back in the cell's ring or harness (`core`, the session's
   * layout then) and what it came from, so the next generation tries that ring or harness again.
   */
  unwrapped?: { core: LayoutCell; previous: LayoutCell };
  signoff?: { layout: LayoutCell; runs: { check: SignoffCheck; status: SignoffReport["status"]; clean: boolean; summary: string }[] };
}

export interface Live {
  doc: import("yjs").Doc;
  awareness: import("y-protocols/awareness").Awareness;
  ws: SocketLike;
  room: string;
  /** Called once when the connection drops after it was established. */
  onClosed?: () => void;
  presence(cellId: string, partIds: string[], tool?: string): void;
  close(): void;
  /** In a relay session: the review gate the agent's edits go through (app/src/collab/review-session.ts). */
  review?: import("../app/src/collab/review-session.ts").AgentReview;
  /** What the last edit waits for, for the tool reply; null when it applied directly. */
  reviewNote?(): string | null;
  /** People's decisions on the agent's proposals since the last call, in words. */
  reviewNotices?(): string[];
}

export interface McpServer {
  opts: McpServerOptions;
  store: Store;
  experiments: ExperimentManager;
  /** The project folder of the app window this server attached to, when it did. */
  appProject?: string | null;
  runtime: Map<string, Runtime>;
  /**
   * Each cell's saved layout as the server last read it (by runtime key), so `target` sees the app,
   * the CLI or an editor change it under a session layout (`dropStaleLayouts`).
   */
  savedLayouts?: Map<string, SavedLayoutSeen>;
  /** Said once, on the next tool reply (a session layout dropped because the saved one changed). */
  notices?: string[];
  live: Live | null;
  /** True once the client sent `initialize`. */
  initialized: boolean;
  /** When the server last looked for the app (it looks at most once a second). */
  appLookedAt: number;
  tools: ToolDef[];
  close(): Promise<void>;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(server: McpServer, args: Record<string, any>, signal?: AbortSignal): Promise<ToolOutput> | ToolOutput;
}

export function defTool(name: string, run: ToolDef["run"]): ToolDef {
  const meta = TOOL_SCHEMAS[name];
  if (!meta) throw new Error(`Missing schema for MCP tool "${name}"`);
  return { name, title: meta.title, description: meta.description, inputSchema: meta.inputSchema, run };
}

export interface ToolOutput {
  text?: string;
  json?: unknown;
  images?: { data: string; mimeType: string }[];
}

export class ToolError extends Error {}

// ---------- small helpers ----------

const pdkCache = new Map<string, LoadedPdk>();
export function pdkOf(id: string): LoadedPdk {
  let p = pdkCache.get(id);
  if (!p) {
    if (!listPdkIds().includes(id)) throw new ToolError(`PDK "${id}" is not installed. Installed: ${listPdkIds().join(", ")}.`);
    p = loadPdk(id);
    pdkCache.set(id, p);
  }
  return p;
}

export const sig = (v: number | null | undefined, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? v ?? null : Number(v.toPrecision(d)));
export const num = (v: unknown, name: string): number => {
  const n = parseQuantity(v);
  if (n === null) throw new ToolError(v === undefined || v === null ? `"${name}" is missing: give it as a number (SI suffixes such as 10n, 2.2k, 1meg are fine).` : `"${name}" must be a number (SI suffixes such as 10n, 2.2k, 1meg are fine), got ${JSON.stringify(v)}.`);
  return n;
};
export const optNum = (v: unknown, name: string): number | undefined => (v === undefined || v === null ? undefined : num(v, name));

export function newProject(pdkId: string): Project {
  const pdk = pdkOf(pdkId);
  return { format: "latchworks.project/0", name: "agent_design", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ id: uid("c"), name: "top", parts: [], wires: [], sim: { ...defaultSim(), tran: false, op: true } }] };
}

/** The project an agent call works on: the live one, or a named experiment. */
export function target(server: McpServer, args: Record<string, any>) {
  const exp = typeof args.experiment === "string" && args.experiment ? args.experiment : null;
  const project = exp ? server.experiments.get(exp).project : server.store.read();
  const pdk = pdkOf(project.pdk.id);
  const key = (cell: string) => `${exp ?? "live"}:${cell}`;
  const save = (drawn: Project) => {
    // The number beside each design-variable expression follows it (core/model/expr-literals.ts).
    const next = withEvaluatedLiterals(drawn);
    const out = exp ? server.experiments.update(exp, next) : server.store.write(next);
    // What this session saved is not a change from outside it (recorded once written: a write that
    // throws leaves the file, and so what was last seen of it, as it was).
    for (const c of next.cells) (server.savedLayouts ??= new Map()).set(key(c.name), { id: c.id, layout: c.layout });
    return out;
  };
  dropStaleLayouts(server, project, key);
  return { project, pdk, env: { pdk, project } as Env, save, label: exp ?? "live", key };
}

const layoutPrint = (l: LayoutCell | undefined) => createHash("sha1").update(JSON.stringify(l ?? null)).digest("hex");

/**
 * A session layout (generated, edited, filled or wrapped in this server) stands in for the cell's
 * saved one until it is saved. When the saved layout changes from outside the session (the app, the
 * CLI's harness or fill, an editor), the session's copy is older than the file: keeping it would
 * undo that change at the next save (a harness the CLI drew dropped by a regeneration here). It is
 * dropped, with what it held (a core waiting for its ring, sign-off results), and the next reply says so.
 */
export function dropStaleLayouts(server: McpServer, project: Project, key: (cell: string) => string): void {
  const seen = (server.savedLayouts ??= new Map());
  const setAside = (k: string) => {
    const rt = server.runtime.get(k);
    if (!rt) return;
    rt.layout = undefined;
    rt.unwrapped = undefined;
    rt.signoff = undefined;
  };
  // A cell removed outside the session: what the session held for it belongs to no cell now.
  const prefix = key("");
  const names = new Set(project.cells.map((c) => key(c.name)));
  for (const k of [...seen.keys()]) {
    if (!k.startsWith(prefix) || names.has(k)) continue;
    seen.delete(k);
    setAside(k);
  }
  for (const cell of project.cells) {
    const k = key(cell.name);
    const before = seen.get(k);
    seen.set(k, { id: cell.id, layout: cell.layout });
    const rt = server.runtime.get(k);
    if (!before || !rt?.layout || rt.layout === cell.layout) continue;
    if (before.id === cell.id) {
      if (before.layout === cell.layout) continue;
      const now = layoutPrint(cell.layout);
      if (layoutPrint(before.layout) === now || layoutPrint(rt.layout) === now) continue;
    }
    setAside(k);
    (server.notices ??= []).push(`The saved layout of ${cell.name} changed outside this session (the app, the CLI or an editor), so this session's own copy of it, and anything not saved in it, was set aside: tools use the saved layout now. Generate or edit it again if the change was not meant.`);
  }
}

export function cellArg(project: Project, name?: string): Cell {
  const c = findCell(project, name);
  if (!c) throw new ToolError(name ? `No cell called "${name}". Cells: ${project.cells.map((x) => x.name).join(", ") || "(none)"}.` : "The project has no cells yet; create one with patch_schematic (cell: \"name\").");
  return c;
}

/** The cell with the named testbench being worked on; `create` adds a missing one (a copy of the current analyses, without specs). */
export function cellOnTestbench(cell: Cell, name: unknown, create = false): Cell {
  if (name === undefined || name === null || name === "") return cell;
  const tb = String(name);
  const found = listTestbenches(cell).find((x) => x.name.toLowerCase() === tb.toLowerCase());
  try {
    if (found) return switchTestbench(cell, found.name);
    if (create) return addTestbench(cell, tb);
  } catch (e) {
    throw new ToolError((e as Error).message);
  }
  throw new ToolError(`No testbench "${tb}" on ${cell.name}. Available: ${listTestbenches(cell).map((x) => x.name).join(", ")}. set_analyses or set_specs with a new name adds one.`);
}

export function runtimeOf(server: McpServer, key: string): Runtime {
  let r = server.runtime.get(key);
  if (!r) server.runtime.set(key, (r = {}));
  return r;
}

export const replaceCell = (project: Project, cell: Cell): Project => ({ ...project, cells: project.cells.map((c) => (c.id === cell.id ? cell : c)) });

export function presence(server: McpServer, cell: Cell | undefined, parts: string[], tool = "place") {
  if (server.live && cell) server.live.presence(cell.id, parts, tool);
}

// ---------- simulation helpers ----------

export interface SimOut {
  plots: PlotData[];
  seconds: number;
  warnings: string[];
  runs: number;
  netlist: string;
  /** Phase noise from the transient (sim.pnoise on). */
  phaseNoise?: TransientPhaseNoise;
}

export async function simulateCell(cell: Cell, env: Env, o: { corner?: string; engine?: SimulatorEngine; temperature?: number; sim?: SimSettings; signal?: AbortSignal; transform?: (c: Circuit) => Circuit } = {}): Promise<SimOut> {
  const engine = o.engine ?? cell.sim.engine ?? "ngspice";
  const corner = o.corner ?? env.project.corner;
  if (!env.pdk.simulator.ngspice.corners[corner]) throw new ToolError(`${env.pdk.manifest.name} has no corner "${corner}". Corners: ${Object.keys(env.pdk.simulator.ngspice.corners).join(", ")}.`);
  let plan;
  try {
    plan = planRuns(cell, env, { corner, engine, ...(o.temperature !== undefined ? { temperature: o.temperature } : {}), ...(o.sim ? { sim: o.sim } : {}), ...(o.transform ? { transform: o.transform } : {}) });
  } catch (e) {
    throw new ToolError(`Cannot simulate ${cell.name}: ${(e as Error).message}`);
  }
  const plots: PlotData[] = [];
  let seconds = 0;
  const undriven = undrivenInputsNote(cell, env);
  const warnings: string[] = undriven ? [undriven] : [];
  let netlist = "";
  let phaseNoise: TransientPhaseNoise | undefined;
  for (const planned of plan.runs) {
    if (o.signal?.aborted) throw new ToolError("Request cancelled.");
    let r;
    try {
      r = await runPlannedHeadless(planned, env.pdk as LoadedPdk, engine);
    } catch (e) {
      const f = describeSimFailure(e);
      throw f ? new ToolError(`${cell.name}: ${simFailureText(f)}`) : e;
    }
    plots.push(...r.plots.map((p) => (planned.run ? { ...p, run: planned.run } : p)));
    seconds += r.seconds;
    warnings.push(...r.warnings);
    netlist ||= r.netlist;
    phaseNoise ??= r.phaseNoise;
  }
  return { plots, seconds, warnings: [...new Set(warnings)], runs: plan.runs.length, netlist, ...(phaseNoise ? { phaseNoise } : {}) };
}

/**
 * The run's plots with an operating point that holds every device's values, and its snapshot.
 * A run with a transient saves only the nets, so the operating point is then run again alone
 * (the cell's temperature and options kept) and its plot replaces the run's.
 */
export async function withDeviceOp(cell: Cell, env: Env, plots: PlotData[], o: { corner?: string; temperature?: number; sim?: SimSettings } = {}): Promise<{ plots: PlotData[]; snap: ReturnType<typeof opSnapshot> }> {
  const snapOf = (ps: PlotData[]) => {
    try {
      return opSnapshot(cell, env, ps);
    } catch {
      return null;
    }
  };
  const snap = snapOf(plots);
  const sim = o.sim ?? cell.sim;
  if (snap || !sim.op || (cell.sim.engine ?? "ngspice") !== "ngspice") return { plots, snap };
  const alone: SimSettings = { ...defaultSim(), stop: sim.stop, step: sim.step, tran: false, op: true, ...(sim.temperature !== undefined ? { temperature: sim.temperature } : {}), ...(sim.options ? { options: sim.options } : {}) };
  try {
    const r = await simulateCell({ ...cell, sim: alone }, env, { corner: o.corner, temperature: o.temperature, sim: alone });
    const op = r.plots.filter((p) => plotKind(p) === "op");
    if (!op.length) return { plots, snap };
    const merged = [...plots.filter((p) => plotKind(p) !== "op"), ...op];
    return { plots: merged, snap: snapOf(merged) };
  } catch {
    return { plots, snap };
  }
}

/** Spec (and extra) measurements of one run, keyed by measurement name. */
/**
 * The test bench whose specs judge a cell that has none of its own: a cell with specs that places it
 * as a block and has no layout of its own (one that does is laid out as it is, whatever this cell's
 * layout). `none` says why there is none, with what to do.
 */
export function specBenchOf(project: Project, cell: Cell): { bench?: Cell; none?: string } {
  if (cell.specs?.measurements.length) return {};
  const placing = project.cells.filter((c) => c.id !== cell.id && c.parts.some((p) => p.kind === "block" && p.cell === cell.id));
  const withSpecs = placing.filter((c) => c.specs?.measurements.length);
  // The bench simulates the cell's layout only where it places the cell as drawn: a block with
  // other parameters is another subcircuit (generated afresh), one on another view is not laid out.
  const asDrawn = (bench: Cell) =>
    configuredForRun(bench, { project }).cell.parts.some(
      (p) => p.kind === "block" && p.cell === cell.id && !(p.view && cell.views?.some((v) => v.id === p.view)) && !Object.values(p.blockParams ?? {}).some((v) => String(v).trim()),
    );
  const bench = withSpecs.find((c) => !c.layout && asDrawn(c));
  if (bench) return { bench };
  const fix = `give ${cell.name} specs (set_specs) to compare its layouts by them`;
  const own = withSpecs.filter((c) => c.layout);
  if (own.length) return { none: `${cell.name} has no specs, and ${own.map((c) => c.name).join(", ")}, which place${own.length > 1 ? "" : "s"} it, ${own.length > 1 ? "have layouts" : "has a layout"} of ${own.length > 1 ? "their" : "its"} own: ${fix}.` };
  if (withSpecs.length) return { none: `${cell.name} has no specs, and ${withSpecs.map((c) => c.name).join(", ")} place${withSpecs.length > 1 ? "" : "s"} it with other parameters or on another view, so ${withSpecs.length > 1 ? "their" : "its"} runs do not use this layout: place it as drawn in a bench, or ${fix}.` };
  return { none: `${cell.name} has no specs${placing.length ? `, nor do${placing.length > 1 ? "" : "es"} ${placing.map((c) => c.name).join(", ")}, which place${placing.length > 1 ? "" : "s"} it` : ""}: give it specs (set_specs), or a test bench that places it some.` };
}
export async function benchSpecsWithLayout(project: Project, pdk: LoadedPdk, cell: Cell, layout: LayoutCell, bench: Cell, o: { engine?: SimulatorEngine; signal?: AbortSignal; pex?: "lumped" | "distributed" } = {}) {
  const withLayout = replaceCell(project, { ...cell, layout });
  const env: Env = { pdk, project: withLayout };
  const b = withLayout.cells.find((c) => c.id === bench.id)!;
  const engine = o.engine ?? b.sim.engine ?? "ngspice";
  const post = postLayout(b, env, o.pex ? { pex: o.pex } : {});
  const plan = planRuns(b, env, { corner: withLayout.corner, engine, transform: post.transform });
  const plots: PlotData[] = [];
  for (const planned of plan.runs) {
    if (o.signal?.aborted) throw new ToolError("Request cancelled.");
    const r = await runPlannedHeadless(planned, pdk, engine);
    plots.push(...r.plots.map((pl) => (planned.run ? { ...pl, run: planned.run } : pl)));
  }
  return measureByName(b, env, plots);
}

export function measureByName(cell: Cell, env: Env, plots: PlotData[], extra: Measurement[] = [], sim: SimSettings = cell.sim) {
  const ms = [...(cell.specs?.measurements ?? []), ...extra];
  if (!ms.length) return { values: {} as Record<string, number | null>, why: {} as Record<string, string>, notes: {} as Record<string, string> };
  const got = measureAll(ms, contextOf(plots, sim, sourcesOf(cell, env)));
  const values: Record<string, number | null> = {};
  const why: Record<string, string> = {};
  const notes: Record<string, string> = {};
  for (const m of ms) {
    values[m.name] = got[m.id]?.value ?? null;
    if (got[m.id]?.value === null && got[m.id]?.why) why[m.name] = got[m.id].why!;
    if (got[m.id]?.note) notes[m.name] = got[m.id].note!;
  }
  return { values, why, notes };
}

export function quickFigures(plots: PlotData[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const p of plots) {
    const kind = plotKind(p);
    if (kind === "stb" || p.name === "Stability Analysis") {
      if (!p.imag?.[1]) continue;
      const b = bode(p.data[1], p.imag[1]);
      const m = stbMeasures(p.data[0], b.db, b.phase);
      if (m) {
        out["loop_gain_db"] = sig(m.lowGain);
        out["ugf_hz"] = sig(m.unityFreq);
        out["phase_margin_deg"] = sig(m.phaseMargin);
      }
    } else if (kind === "pz") {
      const pz = readPoleZero([p]);
      pz?.poles.forEach((r, i) => {
        out[`pole${i + 1}_hz`] = sig(r.hz);
        if (r.im !== 0) out[`pole${i + 1}_q`] = sig(r.q);
        if (r.rhp) out[`pole${i + 1}_unstable`] = 1;
      });
      pz?.zeros.forEach((r, i) => (out[`zero${i + 1}_hz`] = sig(r.hz)));
    } else if (kind === "op") {
      p.vars.forEach((v, i) => {
        // What the supply delivers, as the op table gives it (SPICE's i(v) is the current into its plus pin).
        if (/^i\(v?supply_/i.test(v.name)) out[`I(${v.name.replace(/^i\(v?supply_/i, "").replace(/\)$/, "")} supply)`] = sig(-p.data[i][0]);
      });
    } else if (kind === "hb") {
      const freqs = p.data[0];
      let f0: number | undefined;
      for (let k = 0; k < freqs.length; k++) {
        if (freqs[k] > 0) {
          f0 = freqs[k];
          break;
        }
      }
      if (f0 !== undefined) {
        out["hb_f0_hz"] = sig(f0);
        const hasV = p.vars.some((v, j) => j > 0 && /^v\(/i.test(v.name));
        for (let i = 1; i < p.vars.length; i++) {
          if (!p.imag?.[i]) continue;
          const vName = p.vars[i].name;
          if (hasV && !/^v\(/i.test(vName)) continue;
          const s = { freq: freqs, re: p.data[i], im: p.imag[i] };
          const fund = hbAmplitude(s, f0);
          const thd = hbThd(s, f0);
          const label = vName.replace(/^v\((.*)\)$/i, "$1");
          if (fund !== null) out[`hb_${label}_fund_v`] = sig(fund);
          if (thd !== null) out[`hb_${label}_thd_pct`] = sig(thd.ratio * 100);
        }
      }
    }
  }
  return out;
}

export function signalStats(plots: PlotData[], signals: string[]) {
  const out: Record<string, Record<string, number | null>> = {};
  for (const s of signals) {
    const names = [s, `v(${s})`].map((x) => x.toLowerCase());
    for (const p of plots) {
      const i = p.vars.findIndex((v, k) => k > 0 && names.includes(v.name.toLowerCase()));
      const kind = plotKind(p);
      if (i < 0 && !(kind === "op" && p.vars.some((v) => names.includes(v.name.toLowerCase())))) continue;
      if (kind === "op") {
        const j = p.vars.findIndex((v) => names.includes(v.name.toLowerCase()));
        out[`${s} [op]`] = { value: sig(p.data[j][0]) };
        continue;
      }
      const re = Array.from(p.data[i]);
      if (p.imag?.[i] && (kind === "ac" || kind === "stb" || kind === "sp")) {
        const b = bode(p.data[i], p.imag[i]);
        const m = kind === "stb" ? stbMeasures(p.data[0], b.db, b.phase) : acMeasures(p.data[0], b.db, b.phase);
        out[`${s} [${kind}]`] = { gain_db: sig(m?.lowGain), bw_hz: sig(m?.bandwidth), ugf_hz: sig(m?.unityFreq), pm_deg: sig(m?.phaseMargin) };
      } else {
        let lo = Infinity, hi = -Infinity;
        for (const v of re) (lo = Math.min(lo, v)), (hi = Math.max(hi, v));
        out[`${s} [${kind ?? p.name}]`] = { min: sig(lo), max: sig(hi), initial: sig(re[0]), final: sig(re[re.length - 1]) };
      }
    }
  }
  return out;
}

export function opTable(snap: ReturnType<typeof opSnapshot>, limit = 40) {
  if (!snap) return null;
  const keep = /^(id|ids|ic|ib|vgs|vds|vbe|vce|vth|vdsat|vov|gm|gds|gmid|gm\/id|cgg|ft|i|v|p)$/i;
  return [...snap.devices.values()].slice(0, limit).map((o) => ({ device: o.path, kind: o.kind, ...(o.region ? { region: o.region } : {}), ...Object.fromEntries(o.values.filter(([k]) => keep.test(k)).map(([k, v]) => [k, sig(v)])) }));
}

/** "tran: gain = vmax(out) - vmin(out)" / "=avg(out)" / {name, expr, analysis} -> a measurement. */
export function customMeasure(spec: unknown, i: number, cell: Cell): Measurement {
  let name = `m${i + 1}`;
  let expr = "";
  let analysis: Measurement["analysis"] | undefined;
  if (typeof spec === "string") {
    const m = /^\s*(?:(tran|dc|ac|noise|op|stb|sp|hb)\s*:\s*)?(?:([A-Za-z_]\w*)\s*)?=\s*(.+)$/i.exec(spec);
    if (!m) throw new ToolError(`Measure "${spec}" must look like "=expr", "name = expr" or "tran: name = expr".`);
    analysis = m[1]?.toLowerCase() as Measurement["analysis"] | undefined;
    if (m[2]) name = m[2];
    expr = m[3].trim();
  } else if (spec && typeof spec === "object") {
    const o = spec as Record<string, unknown>;
    expr = String(o.expr ?? "");
    if (o.name) name = String(o.name);
    if (o.analysis) analysis = String(o.analysis) as Measurement["analysis"];
  }
  const on = enabledAnalyses(cell.sim);
  analysis ??= (["tran", "dc", "ac", "noise", "stb", "op", "sp", "hb"] as const).find((a) => on.includes(a)) ?? "op";
  return { id: `custom_${i}`, name, kind: "expr", analysis, expr };
}

/** The project folder this server works on: --project, else the one the attached app has open. */
/** The project's pins (core/version-pins.ts) that this computer's versions do not meet, as `{pins}` for a reply; empty when none. */
export async function pinsNote(project: Project, pdk: Pdk): Promise<{ pins?: { title: string; fix: string }[] }> {
  if (!project.pins) return {};
  const problems = pinProblems(project, await runningVersions(project, pdk));
  return problems.length ? { pins: problems.map(({ title, fix }) => ({ title, fix })) } : {};
}

export function projectFolderOf(server: McpServer): string | undefined {
  return server.opts.projectDir ?? server.appProject ?? undefined;
}

/** The project's hardened macros as layout library cells, by cell name (none without a folder). */
export function macroCellsOf(server: McpServer, pdk: Pdk): Record<string, LayoutCell> {
  const dir = projectFolderOf(server);
  return dir ? projectMacroCells(dir, pdk).cells : {};
}

/** Hands the GDS and netlist of each macro the layout places to the exporter and the decks; says what to do when it cannot. */
export function withMacroFiles(server: McpServer, layout: LayoutCell, pdk: Pdk): void {
  const dir = projectFolderOf(server);
  const hasMacro = (c: LayoutCell, d = 0): boolean => !!c.foundry?.macro || (d < 32 && Object.values(c.library ?? {}).some((x) => hasMacro(x, d + 1)));
  if (!hasMacro(layout)) return;
  if (!dir) throw new ToolError("The layout places a hardened macro, whose files are in the project folder. Start the server with --project <dir> (or open the project in the app).");
  try {
    provideMacroFiles(dir, layout, pdk);
  } catch (e) {
    throw new ToolError((e as Error).message);
  }
}

export function outDirOf(server: McpServer): string {
  const d = server.opts.outDir ? resolve(server.opts.outDir) : server.opts.projectDir ? join(resolve(server.opts.projectDir), "tapeout") : join(tmpdir(), "latchworks-mcp");
  mkdirSync(d, { recursive: true });
  return d;
}

function deepestRealPath(targetPath: string): string {
  let cur = resolve(targetPath);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
  }
  let real = cur;
  try {
    real = realpathSync(cur);
  } catch {}
  return tail.length ? join(real, ...tail) : real;
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** An input file an agent names, kept inside the project folder or the server's output folder
 * (symbolic links followed), like `resolveOutDir`. */
export function resolveInputFile(server: McpServer, requested: unknown, instead = "pass gdsBase64", what = "file"): string {
  if (typeof requested !== "string" || requested === "" || requested.includes("\0")) throw new ToolError(`${what} must be a valid path string.`);
  const roots: string[] = [];
  if (server.opts.projectDir) roots.push(resolve(server.opts.projectDir));
  if (server.opts.outDir) roots.push(resolve(server.opts.outDir));
  const folder = projectFolderOf(server);
  if (folder && !roots.includes(resolve(folder))) roots.push(resolve(folder));
  if (!roots.length) throw new ToolError(`This server has no project folder to read from: ${instead}.`);
  const candidate = isAbsolute(requested) ? resolve(requested) : resolve(roots[0], requested);
  const real = deepestRealPath(candidate);
  // The path as given may be under the root as written or as resolved (a file listed from a folder
  // already resolved: macOS's /var is /private/var); where it really leads must be under the real root.
  if (!roots.some((r) => (isInsideOrEqual(r, candidate) || isInsideOrEqual(deepestRealPath(r), candidate)) && isInsideOrEqual(deepestRealPath(r), real))) {
    throw new ToolError(`${requested} is outside the project folder. Copy it into the project, or ${instead}.`);
  }
  return real;
}

export function resolveOutDir(server: McpServer, requested?: unknown): string {
  const base = outDirOf(server);
  if (requested === undefined || requested === null || requested === "") return base;
  if (typeof requested !== "string" || requested.includes("\0")) throw new ToolError("outDir must be a valid path string.");
  const candidate = resolve(base, requested);
  const allowedRoots: string[] = [];
  if (server.opts.outDir) allowedRoots.push(resolve(server.opts.outDir));
  if (server.opts.projectDir) allowedRoots.push(resolve(server.opts.projectDir));
  if (!allowedRoots.length) allowedRoots.push(join(tmpdir(), "latchworks-mcp"));
  const realCandidate = deepestRealPath(candidate);
  const ok = allowedRoots.some((r) => isInsideOrEqual(r, candidate) && isInsideOrEqual(deepestRealPath(r), realCandidate));
  if (!ok) {
    throw new ToolError(`outDir "${requested}" must stay inside ${allowedRoots.join(" or ")}.`);
  }
  mkdirSync(candidate, { recursive: true });
  return candidate;
}
