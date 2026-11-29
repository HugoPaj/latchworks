// Latchworks MCP server: lets any MCP-capable AI agent design, simulate, optimize, lay out
// and tape out ICs with Latchworks' real engines. Zero dependencies beyond the repo.
//
//   node tools/mcp-server.ts --project <dir>                       the project in that folder
//   node tools/mcp-server.ts --session ws://host:port#room.key     live multiplayer peer (Yjs)
//   node tools/mcp-server.ts                                       the project open in the app, else a scratch project
//   options: --name "Latchworks AI"  --pdk sky130 (new projects)  --out <dir> (tapeout files)  --no-app
//
// When the Latchworks desktop app on this computer has the project open, the server attaches
// to it (tools/app-link.ts) and edits it live, like a person in a live session: changes show
// up in the window at once and the app's undo takes them back. When the app is not running
// (or has another project open) it reads and writes the folder, and the app reloads the
// folder when it notices. It keeps looking for the app, so opening it later works too.
//
// Transport: JSON-RPC 2.0 over stdio, newline-delimited or Content-Length framed (auto-detected
// per message, answered in the same framing). Logs go to stderr only.
//
// In --session mode the server joins a relay room (relay/server.js) as a peer: it reads and
// writes the shared project through SharedProject (app/src/collab/shared.ts), so every edit
// shows up live in everyone's editor, and it publishes its presence (name, colour, cursor and
// selection on the parts it edits) over the Awareness protocol.

import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describeCircuit, detectAnalogMotifs, ExperimentManager, findCell, formatDigestText, parseQuantity, patchProject, resolveDevice, summariseDiff, type PatchOp } from "../core/agent-ops.ts";
import { renderLayoutSvg, renderPlotSvg, renderSchematicSvg } from "../core/agent-svg.ts";
import { lintInputFromPlots, runAnalogLint, type AnalogLintReport } from "../core/analog-lint.ts";
import { runDigitalFlow, runTapeoutPrecheck, SHUTTLE_TEMPLATES, shuttleOffered } from "../core/digital-flow.ts";
import { sizeFromGmidNgspice, inversionRegion } from "../core/gmid.ts";
import { addRouteSegment, computeRatsnest, deleteNetRoutes, flipLayoutInstance, generateLayoutFromCell, moveLayoutInstance, rotateLayoutInstance, runDrc, runLvs, type LayerName, type LayoutCell } from "../core/layout.ts";
import { acMeasures, bode } from "../core/measure.ts";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { optimizeCircuit, worstCaseMetrics, type OptObjective, type OptParam, type OptSpecConstraint } from "../core/optimizer.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { isBundledPdk, listPdkIds, loadPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { runSignoffJob } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, signoffCoverageNote } from "../core/signoff.ts";
import { comparePrePost, extractParasiticSubckt } from "../core/pex.ts";
import { analyzeDeviceNoise, buildTornadoRows, runSensitivity } from "../core/sensitivity.ts";
import { SIMULATOR_ENGINES, type SimulatorEngine } from "../core/simulators.ts";
import { buildTapeoutBundle, sha256Hex, unpackZip, type SpecSummaryRow } from "../core/tapeout.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { defaultAc, defaultDc, defaultMc, defaultNoise, defaultSp, defaultStb, enabledAnalyses } from "../app/src/model/analyses.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { diffCells } from "../app/src/model/diff.ts";
import { opSnapshot } from "../app/src/model/oppoint.ts";
import { plotKind } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import { contextOf, finishRun, measureAll, passes, pendingRun, planMatrix, sourcesOf, summarise, toCaceYaml, unitOf, type RunResult } from "../app/src/model/specs.ts";
import { cellPorts, type Env } from "../app/src/model/symbols.ts";
import { STARTER_TEMPLATES } from "../app/src/model/templates.ts";
import { defaultSim, uid, type Cell, type Measurement, type Project, type SimSettings, type SpecMatrix } from "../app/src/model/types.ts";
import { readProjectDir, runPlannedHeadless, writeProjectDir } from "./cli.ts";
import { AppSocket, findApp, type AppInstance } from "./app-link.ts";
import { loadYjs } from "./mcp-yjs.ts";

export const SERVER_NAME = "latchworks";
export const SERVER_VERSION = "0.1.0";
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

// ---------- types ----------

export interface McpServerOptions {
  /** Headless project folder (project.json); created when missing. */
  projectDir?: string;
  /** An in-memory project (tests, embedding). */
  project?: Project;
  /** Live session link ws://host:port#room.key. */
  session?: string;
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

interface Store {
  kind: "memory" | "project" | "session" | "app";
  read(): Project;
  write(next: Project): void;
}

interface Runtime {
  plots?: PlotData[];
  op?: ReturnType<typeof opSnapshot>;
  lint?: AnalogLintReport;
  layout?: LayoutCell;
  specs?: SpecSummaryRow[];
}

interface Live {
  doc: import("yjs").Doc;
  awareness: import("y-protocols/awareness").Awareness;
  ws: SocketLike;
  room: string;
  /** Called once when the connection drops after it was established. */
  onClosed?: () => void;
  presence(cellId: string, partIds: string[], tool?: string): void;
  close(): void;
}

export interface McpServer {
  opts: McpServerOptions;
  store: Store;
  experiments: ExperimentManager;
  runtime: Map<string, Runtime>;
  live: Live | null;
  /** True once the client sent `initialize`. */
  initialized: boolean;
  /** When the server last looked for the app (it looks at most once a second). */
  appLookedAt: number;
  tools: ToolDef[];
  close(): Promise<void>;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run(server: McpServer, args: Record<string, any>): Promise<ToolOutput> | ToolOutput;
}

interface ToolOutput {
  text?: string;
  json?: unknown;
  images?: { data: string; mimeType: string }[];
}

class ToolError extends Error {}

// ---------- small helpers ----------

const pdkCache = new Map<string, LoadedPdk>();
function pdkOf(id: string): LoadedPdk {
  let p = pdkCache.get(id);
  if (!p) {
    if (!listPdkIds().includes(id)) throw new ToolError(`PDK "${id}" is not installed. Installed: ${listPdkIds().join(", ")}.`);
    p = loadPdk(id);
    pdkCache.set(id, p);
  }
  return p;
}

const sig = (v: number | null | undefined, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? v ?? null : Number(v.toPrecision(d)));
const num = (v: unknown, name: string): number => {
  const n = parseQuantity(v);
  if (n === null) throw new ToolError(`"${name}" must be a number (SI suffixes such as 10n, 2.2k, 1meg are fine), got ${JSON.stringify(v)}.`);
  return n;
};
const optNum = (v: unknown, name: string): number | undefined => (v === undefined || v === null ? undefined : num(v, name));

function newProject(pdkId: string): Project {
  const pdk = pdkOf(pdkId);
  return { format: "latchworks.project/0", name: "agent_design", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ id: uid("c"), name: "top", parts: [], wires: [], sim: { ...defaultSim(), tran: false, op: true } }] };
}

/** The project an agent call works on: the live one, or a named experiment. */
function target(server: McpServer, args: Record<string, any>) {
  const exp = typeof args.experiment === "string" && args.experiment ? args.experiment : null;
  const project = exp ? server.experiments.get(exp).project : server.store.read();
  const pdk = pdkOf(project.pdk.id);
  const save = (next: Project) => (exp ? server.experiments.update(exp, next) : server.store.write(next));
  return { project, pdk, env: { pdk, project } as Env, save, label: exp ?? "live", key: (cell: string) => `${exp ?? "live"}:${cell}` };
}

function cellArg(project: Project, name?: string): Cell {
  const c = findCell(project, name);
  if (!c) throw new ToolError(name ? `No cell called "${name}". Cells: ${project.cells.map((x) => x.name).join(", ") || "(none)"}.` : "The project has no cells yet; create one with patch_schematic (cell: \"name\").");
  return c;
}

function runtimeOf(server: McpServer, key: string): Runtime {
  let r = server.runtime.get(key);
  if (!r) server.runtime.set(key, (r = {}));
  return r;
}

const replaceCell = (project: Project, cell: Cell): Project => ({ ...project, cells: project.cells.map((c) => (c.id === cell.id ? cell : c)) });

function presence(server: McpServer, cell: Cell | undefined, parts: string[], tool = "place") {
  if (server.live && cell) server.live.presence(cell.id, parts, tool);
}

// ---------- simulation helpers ----------

interface SimOut {
  plots: PlotData[];
  seconds: number;
  warnings: string[];
  runs: number;
  netlist: string;
}

async function simulateCell(cell: Cell, env: Env, o: { corner?: string; engine?: SimulatorEngine; temperature?: number; sim?: SimSettings } = {}): Promise<SimOut> {
  const engine = o.engine ?? cell.sim.engine ?? "ngspice";
  const corner = o.corner ?? env.project.corner;
  if (!env.pdk.simulator.ngspice.corners[corner]) throw new ToolError(`${env.pdk.manifest.name} has no corner "${corner}". Corners: ${Object.keys(env.pdk.simulator.ngspice.corners).join(", ")}.`);
  let plan;
  try {
    plan = planRuns(cell, env, { corner, engine, ...(o.temperature !== undefined ? { temperature: o.temperature } : {}), ...(o.sim ? { sim: o.sim } : {}) });
  } catch (e) {
    throw new ToolError(`Cannot simulate ${cell.name}: ${(e as Error).message}`);
  }
  const plots: PlotData[] = [];
  let seconds = 0;
  const warnings: string[] = [];
  let netlist = "";
  for (const planned of plan.runs) {
    const r = await runPlannedHeadless(planned, env.pdk as LoadedPdk, engine);
    plots.push(...r.plots.map((p) => (planned.run ? { ...p, run: planned.run } : p)));
    seconds += r.seconds;
    warnings.push(...r.warnings);
    netlist ||= r.netlist;
  }
  return { plots, seconds, warnings: [...new Set(warnings)], runs: plan.runs.length, netlist };
}

/** Spec (and extra) measurements of one run, keyed by measurement name. */
function measureByName(cell: Cell, env: Env, plots: PlotData[], extra: Measurement[] = [], sim: SimSettings = cell.sim) {
  const ms = [...(cell.specs?.measurements ?? []), ...extra];
  if (!ms.length) return { values: {} as Record<string, number | null>, why: {} as Record<string, string> };
  const got = measureAll(ms, contextOf(plots, sim, sourcesOf(cell, env)));
  const values: Record<string, number | null> = {};
  const why: Record<string, string> = {};
  for (const m of ms) {
    values[m.name] = got[m.id]?.value ?? null;
    if (got[m.id]?.value === null && got[m.id]?.why) why[m.name] = got[m.id].why!;
  }
  return { values, why };
}

function quickFigures(plots: PlotData[]): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const p of plots) {
    const kind = plotKind(p);
    if (kind === "stb" || p.name === "Stability Analysis") {
      if (!p.imag?.[1]) continue;
      const b = bode(p.data[1], p.imag[1]);
      const m = acMeasures(p.data[0], b.db, b.phase);
      if (m) {
        out["loop_gain_db"] = sig(m.lowGain);
        out["ugf_hz"] = sig(m.unityFreq);
        out["phase_margin_deg"] = sig(m.phaseMargin);
      }
    } else if (kind === "op") {
      p.vars.forEach((v, i) => {
        if (/^i\(v?supply_/i.test(v.name)) out[`I(${v.name.replace(/^i\(v?supply_/i, "").replace(/\)$/, "")} supply)`] = sig(p.data[i][0]);
      });
    }
  }
  return out;
}

function signalStats(plots: PlotData[], signals: string[]) {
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
        const m = acMeasures(p.data[0], b.db, b.phase);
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

function opTable(snap: ReturnType<typeof opSnapshot>, limit = 40) {
  if (!snap) return null;
  const keep = /^(id|ids|ic|ib|vgs|vds|vbe|vce|vth|vdsat|vov|gm|gds|gmid|gm\/id|cgg|ft|i|v|p)$/i;
  return [...snap.devices.values()].slice(0, limit).map((o) => ({ device: o.path, kind: o.kind, ...(o.region ? { region: o.region } : {}), ...Object.fromEntries(o.values.filter(([k]) => keep.test(k)).map(([k, v]) => [k, sig(v)])) }));
}

/** "tran: gain = vmax(out) - vmin(out)" / "=avg(out)" / {name, expr, analysis} -> a measurement. */
function customMeasure(spec: unknown, i: number, cell: Cell): Measurement {
  let name = `m${i + 1}`;
  let expr = "";
  let analysis: Measurement["analysis"] | undefined;
  if (typeof spec === "string") {
    const m = /^\s*(?:(tran|dc|ac|noise|op|stb|sp)\s*:\s*)?(?:([A-Za-z_]\w*)\s*)?=\s*(.+)$/i.exec(spec);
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
  analysis ??= (["tran", "dc", "ac", "noise", "stb", "op", "sp"] as const).find((a) => on.includes(a)) ?? "op";
  return { id: `custom_${i}`, name, kind: "expr", analysis, expr };
}

// ---------- tools ----------

const S = {
  str: (description: string, extra: Record<string, unknown> = {}) => ({ type: "string", description, ...extra }),
  num: (description: string) => ({ type: ["number", "string"], description }),
  bool: (description: string) => ({ type: "boolean", description }),
  arr: (items: Record<string, unknown>, description: string) => ({ type: "array", items, description }),
  obj: (properties: Record<string, unknown>, required: string[] = [], description?: string) => ({ type: "object", properties, ...(required.length ? { required } : {}), ...(description ? { description } : {}), additionalProperties: true }),
};
const CELL = S.str("Cell name (default: the first cell).");
const EXPERIMENT = S.str("Work on this experiment branch instead of the live project (see the experiment tool).");

function specRows(cell: Cell, runs: RunResult[]) {
  const ms = cell.specs!.measurements;
  const s = summarise(ms, runs);
  const limited = ms.filter((m) => m.min !== undefined || m.max !== undefined);
  const ok = runs.filter((r) => r.status === "ok" && limited.every((m) => passes(m, r.values[m.id] ?? null))).length;
  const rows = s.rows.map((row) => {
    const m = ms.find((x) => x.id === row.id)!;
    return { name: m.name, unit: unitOf(m), min: sig(row.min), typ: sig(row.typ), max: sig(row.max), limits: { min: m.min, max: m.max }, status: row.status, passed: row.passed, failed: row.failed, worst: row.worst ? `${row.worst.label} (${sig(row.worst.value)})` : null, cpk: sig(row.cpk, 3) };
  });
  return { verdict: s.verdict, tone: s.tone, yieldPct: runs.length ? sig((100 * ok) / runs.length, 4) : 0, rows };
}

function deviceParamTargets(cell: Cell, env: Env, values: Record<string, number>, params: { name: string; target: string }[]): { cell: Cell; project: Project } {
  let next: Cell = cell;
  let project = env.project;
  for (const p of params) {
    const v = values[p.name];
    if (v === undefined) continue;
    const t = p.target;
    const dot = t.indexOf(".");
    if (t.startsWith("var:") || dot < 0) {
      const key = t.replace(/^var:/, "");
      if (project.params && key in project.params && !(next.params && key in next.params)) project = { ...project, params: { ...project.params, [key]: String(v) } };
      else next = { ...next, params: { ...(next.params ?? {}), [key]: String(v) } };
    } else {
      const part = t.slice(0, dot);
      const key = t.slice(dot + 1);
      const found = next.parts.find((x) => x.name.toLowerCase() === part.toLowerCase());
      if (!found) throw new ToolError(`No part "${part}" for parameter ${t}.`);
      next = {
        ...next,
        parts: next.parts.map((x) => {
          if (x !== found) return x;
          if (x.kind === "device") {
            const exprs = { ...(x.paramExprs ?? {}) };
            delete exprs[key];
            return { ...x, params: { ...(x.params ?? {}), [key]: v }, paramExprs: Object.keys(exprs).length ? exprs : undefined };
          }
          if (key === "value") return { ...x, value: v, valueExpr: undefined };
          if (key === "dc") return { ...x, wave: { type: "dc", v } };
          return { ...x, [key]: v };
        }),
      };
    }
  }
  return { cell: next, project: { ...project, cells: project.cells.map((c) => (c.id === next.id ? next : c)) } };
}

function currentValue(cell: Cell, env: Env, targetName: string): number | undefined {
  const dot = targetName.indexOf(".");
  if (targetName.startsWith("var:") || dot < 0) {
    const k = targetName.replace(/^var:/, "");
    const raw = cell.params?.[k] ?? env.project.params?.[k];
    return raw === undefined ? undefined : parseQuantity(raw) ?? undefined;
  }
  const part = cell.parts.find((x) => x.name.toLowerCase() === targetName.slice(0, dot).toLowerCase());
  const key = targetName.slice(dot + 1);
  if (!part) return undefined;
  if (part.kind === "device") return part.params?.[key] ?? env.pdk.devices.find((d) => d.id === part.device)?.params[key]?.default;
  if (key === "value") return part.value;
  if (key === "dc" && part.wave?.type === "dc" && typeof part.wave.v === "number") return part.wave.v;
  const v = (part as unknown as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}

/** Spec metrics at the nominal condition (for experiment comparison). */
async function nominalMetrics(project: Project, cellName: string | undefined): Promise<Record<string, number | null>> {
  const cell = cellArg(project, cellName);
  if (!cell.specs?.measurements.length) return {};
  const env: Env = { pdk: pdkOf(project.pdk.id), project };
  const r = await simulateCell(cell, env);
  return measureByName(cell, env, r.plots).values;
}

function layoutPorts(circuit: Circuit, cell: Cell): string[] {
  const names = new Set<string>();
  for (const p of cellPorts(cell)) names.add(p.name);
  for (const g of circuit.globals ?? []) names.add(g);
  const devNets = new Set<string>();
  for (const i of circuit.instances) if ("device" in i) for (const n of Object.values(i.conn)) devNets.add(n);
  // Nets that reach non-device parts (sources, ideal passives) must be ports too.
  for (const i of circuit.instances) if (!("device" in i) && "conn" in i) for (const n of Object.values((i as { conn: Record<string, string> }).conn)) if (devNets.has(n)) names.add(n);
  names.add("0");
  return [...names].filter((n) => devNets.has(n) || n === "0");
}

const TOOLS: ToolDef[] = [
  {
    name: "list_pdks",
    title: "List PDKs",
    description: "Lists the installed process design kits (bundled and custom) with node, supplies, corners, device counts by kind and tapeout options.",
    inputSchema: S.obj({}),
    run() {
      const out = listPdkIds().map((id) => {
        try {
          const p = pdkOf(id);
          const kinds: Record<string, number> = {};
          for (const d of p.devices) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
          return {
            id,
            name: p.manifest.name,
            node: p.manifest.node,
            foundry: p.manifest.foundry,
            bundled: isBundledPdk(id),
            supplies: Object.fromEntries(Object.entries(p.supplies).map(([k, s]) => [k, `${s.nominal} V (max ${s.max})`])),
            defaultSupply: p.defaultSupply,
            corners: Object.keys(p.simulator.ngspice.corners),
            defaultCorner: p.simulator.ngspice.defaultCorner,
            devices: kinds,
            defaultDevices: p.defaultDevices,
            monteCarlo: !!p.simulator.ngspice.monteCarlo,
            tapeout: p.manifest.tapeout.possible ? p.manifest.tapeout.shuttles.map((s) => s.name) : [],
            goodFor: p.manifest.goodFor,
          };
        } catch (e) {
          return { id, error: (e as Error).message };
        }
      });
      return { json: { pdks: out } };
    },
  },
  {
    name: "get_pdk_devices",
    title: "PDK devices",
    description: "Devices of a PDK with pins, parameter bounds (default/min/max/step/choices), voltage ratings and supply domain, plus corners, supplies and temperature range. Filter with kind (nmos, pmos, resistor, capacitor, diode, npn, pnp).",
    inputSchema: S.obj({ pdk: S.str("PDK id (default: the project's)."), kind: S.str("Only devices of this kind.") }),
    run(server, a) {
      const pdk = pdkOf(a.pdk ?? server.store.read().pdk.id);
      const devices = pdk.devices
        .filter((d) => !a.kind || d.kind === a.kind)
        .map((d) => ({
          id: d.id,
          kind: d.kind,
          label: d.label,
          supply: `${d.supply} (${pdk.supplies[d.supply]?.nominal} V)`,
          pins: d.pins.map((p) => `${p.name}:${p.role}`).join(" "),
          params: Object.fromEntries(Object.entries(d.params).map(([k, p]) => [k, { unit: p.unit, default: p.default, ...(p.min !== undefined ? { min: p.min } : {}), ...(p.max !== undefined ? { max: p.max } : {}), ...(p.step ? { step: p.step } : {}), ...(p.choices ? { choices: p.choices } : {}) }])),
          ratings: d.ratings,
          ...(pdk.defaultDevices.nmos === d.id || pdk.defaultDevices.pmos === d.id ? { default: true } : {}),
        }));
      return {
        json: {
          pdk: pdk.id,
          name: pdk.manifest.name,
          supplies: pdk.supplies,
          corners: Object.fromEntries(Object.entries(pdk.simulator.ngspice.corners).map(([k, c]) => [k, c.label])),
          temperature: pdk.simulator.ngspice.temperature,
          devices,
        },
      };
    },
  },
  {
    name: "describe_circuit",
    title: "Describe circuit",
    description: "Token-efficient digest of a cell: PDK, variables, ports, every device with params and pin→net map, detected analog motifs (current mirrors, diff pairs, cascodes, inverters, feedback loops), enabled analyses, specs, design-check issues and — after run_sim / run_analog_lint — the operating-point region table and SOA findings. Start every task with this.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, format: S.str("text (default), json or both.", { enum: ["text", "json", "both"] }) }),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const rt = server.runtime.get(t.key(cell.name));
      const d = describeCircuit(t.project, cell, t.env, { op: rt?.op?.devices ?? null, lint: rt?.lint ?? null });
      const text = formatDigestText(d) + (t.project.cells.length > 1 ? "" : "") + (STARTER_TEMPLATES.length && !cell.parts.length ? `\n\nEmpty cell. Start from a template (patch_schematic insert_template): ${STARTER_TEMPLATES.map((x) => x.id).join(", ")}` : "");
      if (a.format === "json") return { json: d };
      if (a.format === "both") return { text, json: d };
      return { text };
    },
  },
  {
    name: "render_view_svg",
    title: "Render view as SVG",
    description: "Renders a view as crisp SVG for visual inspection: view=schematic (with OP region/Id badges and SOA rings after a run), plot (signals from the last run_sim; plot=tran|ac|dc|noise|stb, xLog, yDb, phase) or layout (from generate_and_verify_layout, with DRC markers and optional ratsnest).",
    inputSchema: S.obj(
      {
        view: S.str("schematic | plot | layout", { enum: ["schematic", "plot", "layout"] }),
        cell: CELL,
        experiment: EXPERIMENT,
        signals: S.arr({ type: "string" }, "Plot: signals such as out, v(out), i(vsupply_core)."),
        plot: S.str("Plot: which analysis (tran, ac, dc, noise, stb, sp)."),
        xLog: S.bool("Plot: log x axis."),
        yDb: S.bool("Plot: magnitude in dB."),
        phase: S.bool("Plot: add a phase panel (AC/STB)."),
        ratsnest: S.bool("Layout: draw unrouted flylines."),
        highlight: S.arr({ type: "string" }, "Schematic: devices or nets to highlight."),
        theme: S.str("dark (default) or light.", { enum: ["dark", "light"] }),
        width: S.num("Width in pixels."),
        as: S.str("text (default: the SVG source), image (base64 image/svg+xml) or both.", { enum: ["text", "image", "both"] }),
      },
      ["view"],
    ),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const rt = runtimeOf(server, t.key(cell.name));
      const width = optNum(a.width, "width");
      let svg: string;
      if (a.view === "schematic") {
        const hl: string[] = a.highlight ?? [];
        svg = renderSchematicSvg(cell, t.env, { op: rt.op?.devices ?? null, lint: rt.lint ?? null, highlightDevices: hl, highlightNets: hl, theme: a.theme, ...(width ? { width } : {}) });
      } else if (a.view === "plot") {
        if (!rt.plots?.length) throw new ToolError(`No results for ${cell.name} yet: call run_sim first.`);
        svg = renderPlotSvg(rt.plots, { signals: a.signals, plot: a.plot, xLog: a.xLog, yDb: a.yDb, phase: a.phase, theme: a.theme, title: `${cell.name}${a.plot ? ` · ${a.plot}` : ""}`, ...(width ? { width } : {}) });
      } else if (a.view === "layout") {
        if (!rt.layout) throw new ToolError(`No layout for ${cell.name} yet: call generate_and_verify_layout first.`);
        svg = renderLayoutSvg(rt.layout, { drc: runDrc(rt.layout), ...(a.ratsnest ? { ratsnest: computeRatsnest(rt.layout) } : {}), theme: a.theme, ...(width ? { width } : {}) });
      } else throw new ToolError('view must be "schematic", "plot" or "layout".');
      const as = a.as ?? "text";
      return { ...(as !== "image" ? { text: svg } : { text: `${a.view} of ${cell.name} (${svg.length} bytes of SVG)` }), ...(as !== "text" ? { images: [{ data: Buffer.from(svg).toString("base64"), mimeType: "image/svg+xml" }] } : {}) };
    },
  },
  {
    name: "patch_schematic",
    title: "Patch schematic",
    description: [
      "Semantic, netlist-first schematic editing: never give coordinates. Ops run in order; parts are auto-placed on free grid spots, wired with stubs + net labels (nets named 0/gnd become ground, vdd/vdd_<supply> become supply symbols), beautified and design-checked. Atomic by default: if the patch adds new check errors nothing changes.",
      'Ops: {op:"add_device", name?, device:"nmos"|"pmos"|<pdk id>, params:{w,l,nf,m} (µm), connections:{d:"out",g:"in",s:"0",b:"0"}} · {op:"add_part", kind:"res|cap|ind|vsource|isource|vdd|gnd|pin|label|iprobe|port|opamp|verilog|block", name?, props:{value:"10k"|dc:1.8|"vdd"|ac:1|pulse:{v1,v2,period,...}|sine:{...}|dir:"in|out|inout|power|ground"|cell:"child"}, connections:{p:"out",n:"0"}} · {op:"remove_part", name} · {op:"set_params", name, params:{w:2,l:0.5}|{value:"2p"}|{dc:0.9,ac:1}|{offChip:true} (offChip: a testbench part, such as a load, that the chip does not need)} · {op:"set_vars", vars:{wn:"2"}, scope:"cell"|"project"} · {op:"connect", net:"out", pins:["M1.d","M2.d"]} (moves those pins onto the net) · {op:"rename_net", from, to} · {op:"insert_template", templateId, cellName?, mode:"new_cell"|"replace"}.',
      `Templates: ${STARTER_TEMPLATES.map((x) => x.id).join(", ")}. Pin names: d/g/s/b (MOS), p/n (two-terminal, also +/-), inp/inn/out (opamp).`,
    ].join("\n"),
    inputSchema: S.obj(
      {
        cell: S.str("Cell to edit; created (empty) when it does not exist."),
        experiment: EXPERIMENT,
        ops: S.arr(S.obj({ op: S.str("add_device | add_part | remove_part | set_params | set_vars | connect | rename_net | insert_template") }, ["op"]), "Operations, applied in order."),
        atomic: S.bool("Roll everything back on new check errors or failed ops (default true)."),
        allowErrors: S.bool("Keep the patch even if it adds check errors (default false)."),
        beautifyAll: S.bool("Also tidy wires the patch did not touch: snap, merge colinear segments, align labels on the whole sheet (default false; it can rewrite every wire, which makes large diffs)."),
      },
      ["ops"],
    ),
    run(server, a) {
      const t = target(server, a);
      if (!Array.isArray(a.ops)) throw new ToolError("ops must be a list of operations.");
      const res = patchProject(t.project, a.cell ?? (t.project.cells[0]?.name || "top"), a.ops as PatchOp[], t.pdk, { atomic: a.atomic, allowErrors: a.allowErrors, beautify: a.beautifyAll === true ? "all" : true, createIfMissing: true });
      const changed = res.project !== t.project;
      if (changed) {
        t.save(res.project);
        const rt = server.runtime.get(t.key(res.cell.name));
        if (rt) (rt.op = undefined), (rt.lint = undefined), (rt.layout = undefined);
        presence(server, res.cell, res.touched.parts, "place");
      }
      const devices = res.cell.parts.filter((p) => !["gnd", "vdd", "label", "pin", "noconn"].includes(p.kind)).length;
      return {
        json: {
          ok: res.ok,
          cell: res.cell.name,
          applied: res.applied,
          ...(res.errors.length ? { errors: res.errors } : {}),
          ...(res.warnings.length ? { warnings: res.warnings } : {}),
          ...(res.newIssues.length ? { newIssues: res.newIssues } : {}),
          checks: { errors: res.issues.filter((i) => i.severity === "error").length, warnings: res.issues.filter((i) => i.severity === "warning").length, issues: res.issues.slice(0, 8) },
          ...(res.createdCells?.length ? { createdCells: res.createdCells.map((c) => c.name) } : {}),
          devices,
          touchedNets: res.touched.nets,
        },
      };
    },
  },
  {
    name: "set_analyses",
    title: "Set analyses",
    description: "Configures simulation of a cell. Give an object to turn an analysis on (merged with defaults), false to turn it off. tran:{stop,step} · op:true · dc:{source,start,stop,step} · ac:{input,start,stop,points} · noise:{output,input,start,stop} · stb:{probe} · sp:{start,stop} · sweep:{target:'temp'|'V1'|'M1.w'|'var:x',start,stop,count,scale} · mc:{runs,seed} · engine:ngspice|xyce|vacask · temp (°C) · corner (project-wide).",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      tran: { description: "{stop, step, uic?} or false" },
      op: S.bool("Operating point."),
      dc: { description: "{source, start, stop, step} or false" },
      ac: { description: "{input, start, stop, points, scale} or false" },
      noise: { description: "{output, input, start, stop, points} or false" },
      stb: { description: "{probe, start, stop, points} or false" },
      sp: { description: "{start, stop, points} or false" },
      sweep: { description: "{target, start, stop, count, scale} or false" },
      mc: { description: "{runs, seed} or false" },
      engine: S.str("Simulator engine.", { enum: [...SIMULATOR_ENGINES] }),
      temp: S.num("Temperature in °C."),
      corner: S.str("Process corner for the whole project."),
    }),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const sim: SimSettings = structuredClone(cell.sim);
      const vdd = t.pdk.supplies[t.pdk.defaultSupply].nominal;
      const firstSource = cell.parts.find((p) => p.kind === "vsource")?.name ?? "V1";
      const merge = <K extends keyof SimSettings>(key: K, v: unknown, def: () => NonNullable<SimSettings[K]>, numeric: string[]) => {
        if (v === undefined) return;
        if (v === false || v === null) {
          const cur = sim[key] as { on?: boolean } | undefined;
          if (cur && typeof cur === "object") (sim[key] as { on: boolean }) = { ...cur, on: false } as never;
          return;
        }
        const base = { ...(def() as object), ...((sim[key] as object) ?? {}) } as Record<string, unknown>;
        const o = (typeof v === "object" ? v : {}) as Record<string, unknown>;
        for (const [k, val] of Object.entries(o)) base[k] = numeric.includes(k) ? num(val, `${String(key)}.${k}`) : val;
        base.on = true;
        (sim as unknown as Record<string, unknown>)[key] = base;
      };
      if (a.tran !== undefined) {
        if (a.tran === false) sim.tran = false;
        else {
          sim.tran = true;
          const o = typeof a.tran === "object" ? a.tran : {};
          if (o.stop !== undefined) sim.stop = num(o.stop, "tran.stop");
          if (o.step !== undefined) sim.step = num(o.step, "tran.step");
          else if (o.stop !== undefined) sim.step = sim.stop / 1000;
          if (o.uic !== undefined) sim.uic = !!o.uic;
          if (o.maxStep !== undefined) sim.options = { ...(sim.options ?? {}), maxStep: num(o.maxStep, "tran.maxStep") };
        }
      }
      if (a.op !== undefined) sim.op = !!a.op;
      merge("dc", a.dc, () => defaultDc(firstSource, vdd), ["start", "stop", "step"]);
      merge("ac", a.ac, () => defaultAc(firstSource), ["start", "stop", "points"]);
      merge("noise", a.noise, () => defaultNoise("out", firstSource), ["start", "stop", "points"]);
      merge("stb", a.stb, () => defaultStb(cell.parts.find((p) => p.kind === "iprobe")?.name ?? "IP1"), ["start", "stop", "points"]);
      merge("sp", a.sp, () => defaultSp(), ["start", "stop", "points"]);
      merge("sweep", a.sweep, () => ({ on: true, target: "temp", start: -40, stop: 125, count: 5, scale: "lin" as const }), ["start", "stop", "count"]);
      merge("mc", a.mc, () => defaultMc(), ["runs", "seed"]);
      if (a.engine !== undefined) {
        if (!SIMULATOR_ENGINES.includes(a.engine)) throw new ToolError(`engine must be one of ${SIMULATOR_ENGINES.join(", ")}.`);
        sim.engine = a.engine;
      }
      if (a.temp !== undefined) sim.temperature = num(a.temp, "temp");
      let project = replaceCell(t.project, { ...cell, sim });
      if (a.corner !== undefined) {
        if (!t.pdk.simulator.ngspice.corners[a.corner]) throw new ToolError(`No corner "${a.corner}". Corners: ${Object.keys(t.pdk.simulator.ngspice.corners).join(", ")}.`);
        project = { ...project, corner: a.corner };
      }
      t.save(project);
      return { json: { cell: cell.name, enabled: enabledAnalyses(sim), corner: project.corner, engine: sim.engine ?? "ngspice", sim } };
    },
  },
  {
    name: "set_specs",
    title: "Set specs",
    description: "Adds, updates or removes named spec measurements (by name) and the PVT matrix. Measurement fields: name, analysis (tran|dc|ac|noise|op|stb|sp), kind (min max pkpk mean rms value cross freq period duty rise fall delay settle overshoot slew thd snr sndr sfdr enob current power op gain bandwidth ugf pm gm gain_at phase_at noise noise_at sp_k sp_nf expr), signal (net, or source for current/power), reference, at, from, to, edge, expr (over other specs by lower_snake name and vmin(x) vmax(x) avg(x) rms(x) final(x) at(x,t)), unit, min, max, target. matrix: {corners, temperatures, supplies:[min,nom,max], mc, sweep}.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      upsert: S.arr(S.obj({ name: S.str("Spec name.") }, ["name"]), "Measurements to add or update (matched by name)."),
      remove: S.arr({ type: "string" }, "Names of measurements to delete."),
      matrix: S.obj({}, [], "PVT matrix: corners, temperatures, supplies, mc, sweep."),
    }),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const specs = structuredClone(cell.specs ?? { measurements: [], matrix: {} });
      const lower = (s: string) => s.trim().toLowerCase();
      for (const name of (a.remove ?? []) as string[]) specs.measurements = specs.measurements.filter((m) => lower(m.name) !== lower(name));
      const numeric = ["at", "from", "to", "min", "max", "target", "nth"];
      for (const u of (a.upsert ?? []) as Record<string, unknown>[]) {
        const name = String(u.name ?? "").trim();
        if (!name) throw new ToolError("Every spec needs a name.");
        const fields: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(u)) {
          if (k === "id") continue;
          if (v === null) fields[k] = undefined;
          else fields[k] = numeric.includes(k) ? num(v, `${name}.${k}`) : v;
        }
        const i = specs.measurements.findIndex((m) => lower(m.name) === lower(name));
        if (i >= 0) specs.measurements[i] = JSON.parse(JSON.stringify({ ...specs.measurements[i], ...fields }));
        else {
          const m = { id: uid("m"), ...fields, name } as Measurement;
          if (!m.analysis || !m.kind) throw new ToolError(`New spec "${name}" needs analysis and kind.`);
          specs.measurements.push(JSON.parse(JSON.stringify(m)));
        }
      }
      if (a.matrix && typeof a.matrix === "object") specs.matrix = { ...specs.matrix, ...(a.matrix as SpecMatrix) };
      t.save(replaceCell(t.project, { ...cell, specs }));
      return { json: { cell: cell.name, specs: specs.measurements.map((m) => ({ name: m.name, analysis: m.analysis, kind: m.kind, ...(m.signal ? { signal: m.signal } : {}), ...(m.expr ? { expr: m.expr } : {}), ...(m.min !== undefined ? { min: m.min } : {}), ...(m.max !== undefined ? { max: m.max } : {}) })), matrix: specs.matrix } };
    },
  },
  {
    name: "run_sim",
    title: "Run simulation",
    description: "Runs the cell's enabled analyses on ngspice (or xyce/vacask) and returns compact results: spec measurements, custom measures ('=vmax(out)-vmin(out)', 'tran: tr = rise' style strings or {name, expr, analysis}), per-signal stats (min/max/final, or gain/bandwidth/UGF/PM for AC), supply currents, the DC operating-point table with regions, and warnings. Never returns raw waveforms; use render_view_svg view=plot to look at them.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      corner: S.str("Process corner (default: the project's)."),
      engine: S.str("Simulator engine.", { enum: [...SIMULATOR_ENGINES] }),
      temperature: S.num("°C."),
      measures: S.arr({ type: ["string", "object"] }, "Extra measurements for this run only."),
      signals: S.arr({ type: "string" }, "Signals to summarize (nets such as out, or vectors such as i(vsupply_core))."),
      op: S.bool("Also compute the DC operating point (default true)."),
    }),
    async run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const wantOp = a.op ?? true;
      const sim = wantOp && !cell.sim.op ? { ...cell.sim, op: true } : cell.sim;
      const r = await simulateCell(cell, t.env, { corner: a.corner, engine: a.engine, temperature: optNum(a.temperature, "temperature"), sim });
      const extra = ((a.measures ?? []) as unknown[]).map((m, i) => customMeasure(m, i, { ...cell, sim }));
      const meas = measureByName(cell, t.env, r.plots, extra, sim);
      const snap = (() => {
        try {
          return opSnapshot(cell, t.env, r.plots);
        } catch {
          return null;
        }
      })();
      const rt = runtimeOf(server, t.key(cell.name));
      rt.plots = r.plots;
      rt.op = snap;
      const ms = [...(cell.specs?.measurements ?? []), ...extra];
      const results = ms.map((m) => ({ name: m.name, value: sig(meas.values[m.name]), unit: unitOf(m), ...(m.min !== undefined || m.max !== undefined ? { limits: { min: m.min, max: m.max }, pass: passes(m, meas.values[m.name] ?? null) } : {}), ...(meas.why[m.name] ? { why: meas.why[m.name] } : {}) }));
      presence(server, cell, [], "probe");
      return {
        json: {
          cell: cell.name,
          corner: a.corner ?? t.project.corner,
          engine: a.engine ?? cell.sim.engine ?? "ngspice",
          analyses: enabledAnalyses(sim),
          runs: r.runs,
          seconds: sig(r.seconds, 3),
          plots: [...new Set(r.plots.map((p) => p.name))],
          ...(results.length ? { measurements: results } : {}),
          figures: quickFigures(r.plots),
          ...(a.signals?.length ? { signals: signalStats(r.plots, a.signals) } : {}),
          ...(snap ? { op: opTable(snap) } : {}),
          ...(r.warnings.length ? { warnings: r.warnings } : {}),
        },
      };
    },
  },
  {
    name: "run_specs_matrix",
    title: "Run spec matrix",
    description: "Verifies every spec with limits across the PVT matrix (corners × temperatures × supplies, plus Monte Carlo runs and sweeps). Returns the verdict, per-spec min/typ/max, worst corner, pass/fail counts, Cpk and yield %.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, matrix: S.obj({}, [], "Override the saved matrix for this run (corners, temperatures, supplies, mc)."), maxRuns: S.num("Refuse matrices larger than this (default 300).") }),
    async run(server, a) {
      const t = target(server, a);
      let cell = cellArg(t.project, a.cell);
      if (!cell.specs?.measurements.length) throw new ToolError(`${cell.name} has no specs; add them with set_specs.`);
      if (a.matrix) cell = { ...cell, specs: { ...cell.specs, matrix: { ...cell.specs.matrix, ...a.matrix } } };
      const env: Env = { ...t.env, project: replaceCell(t.project, cell) };
      const matrix = planMatrix(cell, env);
      const max = optNum(a.maxRuns, "maxRuns") ?? 300;
      if (matrix.length > max) throw new ToolError(`The matrix has ${matrix.length} runs (limit ${max}); narrow corners/temperatures/mc or raise maxRuns.`);
      const ms = cell.specs!.measurements;
      const runs: RunResult[] = [];
      let seconds = 0;
      for (const r of matrix) {
        try {
          const out = await runPlannedHeadless(r, t.pdk);
          seconds += out.seconds;
          runs.push(finishRun(pendingRun(r), measureAll(ms, contextOf(out.plots, r.sim, r.sources)), out.seconds));
        } catch (e) {
          runs.push({ ...pendingRun(r), status: "failed", message: (e as Error).message });
        }
      }
      const s = specRows(cell, runs);
      runtimeOf(server, t.key(cell.name)).specs = s.rows.map((r) => ({ name: r.name, unit: r.unit, min: r.limits.min ?? null, max: r.limits.max ?? null, typ: r.typ, worst: null, cpk: r.cpk, status: r.status }));
      const failed = runs.filter((r) => r.status === "failed");
      return { json: { cell: cell.name, runs: runs.length, seconds: sig(seconds, 3), verdict: s.verdict, pass: s.tone === "pass" && !failed.length, yieldPct: s.yieldPct, specs: s.rows, ...(failed.length ? { failedRuns: failed.slice(0, 5).map((r) => `${r.label}: ${r.message}`) } : {}) } };
    },
  },
  {
    name: "size_with_gmid",
    title: "gm/ID sizing",
    description: "Sizes a MOSFET from a gm/ID target with live 2-pass ngspice characterization (re-characterizes at the found width). Give gmId (5–25 /V: ~5-8 strong inversion/fast, 10-15 moderate, 18+ weak/efficient) and the drain current id (A) or gm (S). Returns W, L, m, Vgs, Vov, gm, ro, intrinsic gain, fT; applyTo writes W/L/m onto parts.",
    inputSchema: S.obj(
      {
        device: S.str("nmos, pmos or a PDK device id."),
        gmId: S.num("Target gm/ID in 1/V."),
        id: S.num("Drain current (A), e.g. 20u."),
        gm: S.num("Transconductance (S), instead of id."),
        l: S.num("Channel length in µm (default the minimum)."),
        vds: S.num("|VDS| in V (default half supply)."),
        corner: S.str("Process corner."),
        applyTo: S.arr({ type: "string" }, "Part names to apply the sizing to."),
        cell: CELL,
        experiment: EXPERIMENT,
      },
      ["device", "gmId"],
    ),
    async run(server, a) {
      const t = target(server, a);
      const dev = resolveDevice(t.pdk, String(a.device));
      if (dev.kind !== "nmos" && dev.kind !== "pmos") throw new ToolError(`${dev.id} is not a MOSFET.`);
      const target_ = { gmId: num(a.gmId, "gmId"), ...(a.id !== undefined ? { id: num(a.id, "id") } : {}), ...(a.gm !== undefined ? { gm: num(a.gm, "gm") } : {}) };
      const { sizing, table } = await sizeFromGmidNgspice(t.pdk, dev.id, target_, { ...(a.l !== undefined ? { l: num(a.l, "l") } : {}), ...(a.vds !== undefined ? { vds: num(a.vds, "vds") } : {}), ...(a.corner ? { corner: a.corner } : {}) });
      let applied: string[] = [];
      if (Array.isArray(a.applyTo) && a.applyTo.length) {
        const ops: PatchOp[] = a.applyTo.map((name: string) => ({ op: "set_params", name, params: { w: sizing.w, l: sizing.l, ...(sizing.m > 1 ? { m: sizing.m } : {}) } }));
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
          sizing: { w_um: sizing.w, l_um: sizing.l, m: sizing.m, id_A: sig(sizing.id), gm_S: sig(sizing.gm), gmId: sig(sizing.gmId), vgs_V: sig(sizing.vgs), vov_V: sig(sizing.vov), ro_ohm: sig(sizing.ro), gmRo: sig(sizing.gmRo), ft_Hz: sig(sizing.ft), idPerW_A_per_um: sig(sizing.idPerW) },
          table: { source: table.source, l_um: table.l, vds_V: table.vds, corner: table.corner, vth_V: sig(table.vth), wRef_um: table.wRef },
          ...(sizing.warnings.length ? { warnings: sizing.warnings } : {}),
          ...(applied.length ? { applied } : {}),
        },
      };
    },
  },
  {
    name: "optimize_circuit",
    title: "Optimize circuit",
    description: "Closed-loop optimizer (Nelder–Mead / Powell / hybrid LHS + local) with live simulation of the cell: tunes device parameters ('M1.w', 'RL.value', 'V1.dc') or design variables ('var:ibias') within bounds to satisfy spec limits (defaults to every spec with limits), optionally across corners (worst case). Applies the best point unless apply=false.",
    inputSchema: S.obj(
      {
        cell: CELL,
        experiment: EXPERIMENT,
        params: S.arr(S.obj({ target: S.str("M1.w, R1.value, V1.dc or var:name"), min: S.num("Lower bound"), max: S.num("Upper bound"), initial: S.num("Start (default: current)"), scale: S.str("linear | log"), step: S.num("Grid") }, ["target", "min", "max"]), "Parameters to tune."),
        constraints: S.arr(S.obj({ name: S.str("Spec name"), min: S.num("min"), max: S.num("max"), weight: S.num("weight") }, ["name"]), "Default: every spec with limits."),
        objective: S.obj({ kind: S.str("max-margin | min-value | max-value | feasibility"), targetMetric: S.str("Spec to minimize/maximize") }),
        method: S.str("nelder-mead | powell | hybrid (default)."),
        maxEvals: S.num("Simulations allowed (default 40)."),
        seed: S.num("Random seed."),
        corners: S.arr({ type: "string" }, "Corners to optimize worst-case over (default: the project corner)."),
        apply: S.bool("Write the best values into the cell (default true)."),
      },
      ["params"],
    ),
    async run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const ms = cell.specs?.measurements ?? [];
      if (!ms.length) throw new ToolError(`${cell.name} has no specs to optimize against; add them with set_specs.`);
      const targets = (a.params ?? []) as Record<string, unknown>[];
      if (!targets.length) throw new ToolError("Give at least one parameter to tune.");
      const params: (OptParam & { target: string })[] = targets.map((p) => {
        const target_ = String(p.target ?? p.name);
        const min = num(p.min, `${target_}.min`);
        const max = num(p.max, `${target_}.max`);
        const cur = currentValue(cell, t.env, target_);
        const initial = p.initial !== undefined ? num(p.initial, `${target_}.initial`) : Math.min(max, Math.max(min, cur ?? (min + max) / 2));
        const dot = target_.indexOf(".");
        return { name: target_, target: target_, min, max, initial, ...(p.step !== undefined ? { step: num(p.step, "step") } : {}), scale: p.scale === "log" || (p.scale === undefined && min > 0 && max / min >= 20) ? "log" : "linear", ...(dot > 0 && !target_.startsWith("var:") ? { kind: "deviceParam" as const, partRef: target_.slice(0, dot), paramKey: target_.slice(dot + 1) } : { kind: "var" as const }) };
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
      const res = await optimizeCircuit(params, constraints, objective, evaluate, { method: a.method ?? "hybrid", maxEvals: optNum(a.maxEvals, "maxEvals") ?? 40, seed: optNum(a.seed, "seed") ?? 1 });
      let applied = false;
      if (a.apply ?? true) {
        const best = deviceParamTargets(cell, t.env, res.best.values, params);
        t.save(best.project);
        applied = true;
        presence(server, best.cell, best.cell.parts.filter((p) => params.some((q) => q.partRef?.toLowerCase() === p.name.toLowerCase())).map((p) => p.id), "place");
      }
      const fmtPoint = (p: typeof res.best) => ({ values: Object.fromEntries(Object.entries(p.values).map(([k, v]) => [k, sig(v)])), metrics: Object.fromEntries(Object.entries(p.metrics).map(([k, v]) => [k, sig(v)])), feasible: p.feasible, worstMargin: sig(p.worstMargin, 3) });
      return { json: { cell: cell.name, message: res.message, evaluations: res.evaluations, converged: res.converged, method: res.method, initial: fmtPoint(res.initial), best: fmtPoint(res.best), applied, corners } };
    },
  },
  {
    name: "analyze_sensitivity_and_noise",
    title: "Sensitivity & noise",
    description: "Tornado sensitivity of spec metrics to device parameters / variables (±deltaPct central differences with live simulation; default: W and L of every MOSFET, at most 8) and/or a per-device noise breakdown (noise:{output, input, band:[f1,f2]}) from ngspice's own per-generator noise, with shares summing to 100 %.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      params: S.arr({ type: ["string", "object"] }, "Targets such as M1.w, RL.value, var:ib (or {target, deltaPct})."),
      metrics: S.arr({ type: "string" }, "Spec names to rank (default: all specs)."),
      deltaPct: S.num("Perturbation in % (default 5)."),
      sensitivity: S.bool("Run the sensitivity sweep (default true when the cell has specs)."),
      noise: S.obj({ output: S.str("Output net"), input: S.str("Input source name"), band: S.arr({ type: ["number", "string"] }, "[f1, f2] Hz"), points: S.num("Points per decade") }, [], "Per-device noise breakdown."),
    }),
    async run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const out: Record<string, unknown> = { cell: cell.name };
      const ms = cell.specs?.measurements ?? [];
      if ((a.sensitivity ?? ms.length > 0) && ms.length) {
        let list: { target: string; deltaPct?: number }[] = ((a.params ?? []) as unknown[]).map((p) => (typeof p === "string" ? { target: p } : { target: String((p as Record<string, unknown>).target), ...((p as Record<string, unknown>).deltaPct !== undefined ? { deltaPct: num((p as Record<string, unknown>).deltaPct, "deltaPct") } : {}) }));
        if (!list.length) list = cell.parts.filter((p) => p.kind === "device" && ["nmos", "pmos"].includes(t.pdk.devices.find((d) => d.id === p.device)?.kind ?? "")).slice(0, 4).flatMap((p) => [{ target: `${p.name}.w` }, { target: `${p.name}.l` }]);
        const sp = list.map((p) => {
          const nominal = currentValue(cell, t.env, p.target);
          if (nominal === undefined) throw new ToolError(`Cannot read the current value of ${p.target}.`);
          // Stay inside the PDK's limits (a -5 % step below the minimum length would not simulate).
          const dot = p.target.indexOf(".");
          const part = dot > 0 ? cell.parts.find((x) => x.name.toLowerCase() === p.target.slice(0, dot).toLowerCase()) : undefined;
          const def = part?.kind === "device" ? t.pdk.devices.find((d) => d.id === part.device)?.params[p.target.slice(dot + 1)] : undefined;
          return { name: p.target, nominal, ...(p.deltaPct !== undefined ? { deltaPct: p.deltaPct } : {}), ...(def?.min !== undefined ? { min: def.min } : {}), ...(def?.max !== undefined ? { max: def.max } : {}) };
        });
        const mapping = sp.map((p) => ({ name: p.name, target: p.name }));
        const r = await runSensitivity(
          sp,
          async (values) => {
            const applied = deviceParamTargets(cell, t.env, values, mapping);
            const env: Env = { pdk: t.pdk, project: applied.project };
            try {
              return measureByName(applied.cell, env, (await simulateCell(applied.cell, env)).plots).values;
            } catch {
              return {};
            }
          },
          { deltaPct: optNum(a.deltaPct, "deltaPct") ?? 5, ...(a.metrics?.length ? { metrics: a.metrics } : {}) },
        );
        out.sensitivity = {
          evaluations: r.evaluations,
          nominal: Object.fromEntries(Object.entries(r.nominal).map(([k, v]) => [k, sig(v)])),
          tornado: Object.fromEntries(
            r.metrics.map((m) => [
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
    },
  },
  {
    name: "run_analog_lint",
    title: "Analog lint",
    description: "Analog design linter: gate-oxide / VDS SOA overstress (DC and transient, against PDK ratings), mirror and diff-pair matching (W/L/fingers/ratios), bulk connections, floating gates / startup, and electromigration on the generated layout. Uses the last run_sim results, or runs an operating point first.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, rerun: S.bool("Run a fresh simulation (OP + enabled analyses) first."), layout: S.bool("Include EM checks on the cached layout (default true when one exists).") }),
    async run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const rt = runtimeOf(server, t.key(cell.name));
      if (!rt.plots || a.rerun) {
        const r = await simulateCell(cell, t.env, { sim: { ...cell.sim, op: true } });
        rt.plots = r.plots;
        try {
          rt.op = opSnapshot(cell, t.env, r.plots);
        } catch {}
      }
      const circuit = toCircuit(cell, t.env).circuit;
      const input = lintInputFromPlots(circuit, t.pdk, rt.plots);
      const report = runAnalogLint({ circuit, pdk: t.pdk, ...input, ...(a.layout !== false && rt.layout ? { layout: rt.layout } : {}), options: { ports: cellPorts(cell).map((p) => p.name) } });
      rt.lint = report;
      const devIds = report.findings.flatMap((f) => [f.device, ...(f.devices ?? [])]).filter((x): x is string => !!x);
      presence(server, cell, cell.parts.filter((p) => devIds.includes(p.name)).map((p) => p.id), "probe");
      return { json: { cell: cell.name, summary: report.summary, checked: report.checked, findings: report.findings.slice(0, 30).map((f) => ({ severity: f.severity, category: f.category, rule: f.rule, ...(f.device ? { device: f.device } : {}), ...(f.net ? { net: f.net } : {}), ...(f.value !== undefined ? { value: sig(f.value), limit: sig(f.limit), unit: f.unit } : {}), message: f.message, fix: f.fix })) } };
    },
  },
  {
    name: "generate_and_verify_layout",
    title: "Layout + DRC/LVS/PEX",
    description: "Schematic → PCell layout on the PDK's real mask layers and rules (optional common-centroid/interdigitated matched pairs, dummies, guard rings) → DRC → LVS → parasitic extraction (per-net R/C, from the PDK package's numbers). LVS verdict \"incomplete\" means the laid-out devices match but parts inside the cell (ideal R, C, L, op-amps) have no layout: lvs.noLayout lists them with the fix (use a PDK device, or set the part off-chip with patch_schematic if it is testbench). signoff=true also runs the foundry decks in Magic/KLayout/Netgen. With simulate=true also runs the specs pre- and post-layout (PEX netlist in place of the devices) and reports the deltas.",
    inputSchema: S.obj({
      cell: CELL,
      experiment: EXPERIMENT,
      matchPairs: { description: "true | common-centroid | interdigitated" },
      guardRings: S.bool("Guard rings around devices."),
      addDummies: S.bool("Dummy poly fingers."),
      ports: S.arr({ type: "string" }, "Pin nets (default: cell pins, supplies and nets that reach sources)."),
      pex: S.bool("Extract parasitics (default true)."),
      simulate: S.bool("Pre- vs post-layout spec comparison (default false)."),
      signoff: S.bool("Also run the PDK's own foundry decks (Magic DRC, KLayout DRC, Netgen LVS) when those programs are installed (default false)."),
    }),
    async run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const circuit = toCircuit(cell, t.env).circuit;
      const ports: string[] = a.ports?.length ? a.ports : layoutPorts(circuit, cell);
      const layout = generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports, name: cell.name.replace(/[^A-Za-z0-9_]/g, "_"), ...(a.matchPairs !== undefined ? { matchPairs: a.matchPairs } : {}), ...(a.guardRings !== undefined ? { guardRings: !!a.guardRings } : {}), ...(a.addDummies !== undefined ? { addDummies: !!a.addDummies } : {}) });
      const rt = runtimeOf(server, t.key(cell.name));
      rt.layout = layout;
      const drc = runDrc(layout);
      const lvs = runLvs(circuit, layout, { pdk: t.pdk });
      const out: Record<string, unknown> = {
        cell: cell.name,
        layout: { devices: layout.devices.length, shapes: layout.shapes.length, widthUm: (layout.bbox.x2 - layout.bbox.x1) / 1000, heightUm: (layout.bbox.y2 - layout.bbox.y1) / 1000, ports: layout.ports, notes: layout.notes },
        drc: { clean: drc.length === 0, violations: drc.length, first: drc.slice(0, 6).map((v) => `${v.rule} ${v.layer}: ${v.message}`) },
        lvs: {
          clean: lvs.clean,
          verdict: lvs.verdict,
          summary: lvs.summary,
          missing: lvs.missingInLayout.map((d) => d.id),
          extra: lvs.extraInLayout.map((d) => d.id),
          params: lvs.paramMismatches.slice(0, 5),
          nets: lvs.netMismatches.slice(0, 5).map((n) => n.message),
          // Parts inside the cell the chip needs but the layout cannot hold (ideal R, C, L, op-amps), with what to do.
          noLayout: lvs.unlaid.chip.map((p) => ({ id: p.id, what: p.what, fix: p.fix })),
          testbench: lvs.unlaid.testbench.map((p) => p.id),
        },
      };
      if (a.pex ?? true) {
        const pexPorts = layout.ports.filter((p) => p !== "0");
        const pex = extractParasiticSubckt(circuit, layout, { pdk: t.pdk }, { ports: pexPorts });
        out.pex = { subckt: pex.name, totalCap_F: sig(pex.stats.totalC), totalRes_ohm: sig(pex.stats.totalR), couplingCap_F: sig(pex.stats.totalCouplingC), nets: pex.nets.sort((x, y) => y.c - x.c).slice(0, 8).map((n) => ({ net: n.net, r_ohm: sig(n.r, 3), c_F: sig(n.c, 3) })), coupling: pex.coupling.length };
        if (a.simulate) {
          try {
            const pre = await simulateCell(cell, t.env);
            const preM = measureByName(cell, t.env, pre.plots).values;
            const post: Circuit = { ...circuit, rawSubckts: [...(circuit.rawSubckts ?? []), pex.spice], instances: [...circuit.instances.filter((i) => !("device" in i)), { id: "XPEX", block: pex.name, nets: pex.ports } as Instance] };
            const netlist = buildNetlist(post, t.pdk, { corner: t.project.corner, ...(cell.sim.temperature !== undefined ? { temperature: cell.sim.temperature } : {}) });
            const postRun = await runPlannedHeadless({ netlist }, t.pdk);
            const postM = measureByName(cell, t.env, postRun.plots).values;
            const clean = (m: Record<string, number | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== null)) as Record<string, number>;
            const cmp = comparePrePost(clean(preM), clean(postM));
            out.prePost = { summary: cmp.summary, worst: cmp.worst, rows: cmp.rows.map((r) => ({ name: r.name, pre: sig(r.pre), post: sig(r.post), pct: sig(r.pct, 3), worse: r.worse })) };
          } catch (e) {
            out.prePost = { error: (e as Error).message };
          }
        }
      }
      if (a.signoff) {
        // The foundry's own decks; a program that is not installed is reported with what to install.
        let dir = "";
        try {
          dir = techDir(loadPdk(t.pdk.id));
        } catch {}
        out.signoff = signoffChecks(t.pdk).map((c) => {
          const job = buildSignoffJob(c.check, { pdk: t.pdk, layout, circuit });
          const r = readSignoffRun(job, runSignoffJob(job, { techDir: dir }));
          return { check: c.check, status: r.status, clean: r.clean, summary: r.summary, ...(r.fix ? { fix: r.fix } : {}), findings: r.findings.slice(0, 12).map((v) => ({ rule: v.rule, message: v.message, ...(v.bbox ? { atUm: [v.bbox.x1 / 1000, v.bbox.y1 / 1000, v.bbox.x2 / 1000, v.bbox.y2 / 1000] } : {}), fix: v.fix })), ...(r.findings.length > 12 ? { more: r.findings.length - 12 } : {}) };
        });
        const note = signoffCoverageNote(t.pdk, layout);
        if (note) out.signoffNote = note;
      }
      presence(server, cell, [], "probe");
      return { json: out };
    },
  },
  {
    name: "edit_layout",
    title: "Edit layout",
    description: "Interactive edits on the cached layout (µm units): move {device, dx, dy} · rotate {device, turns} · flip {device, axis:x|y} · route {net, layer:MET1|MET2|MET3|POLY, points:[{x,y}...], startLayer?, endLayer?} · delete_net_routes {net} · ratsnest (list unrouted connections). Returns DRC and LVS after the edit.",
    inputSchema: S.obj({ op: S.str("move | rotate | flip | route | delete_net_routes | ratsnest"), cell: CELL, experiment: EXPERIMENT, device: S.str("Device id (M1)."), dx: S.num("µm"), dy: S.num("µm"), turns: S.num("1, 2 or 3 quarter turns"), axis: S.str("x | y"), net: S.str("Net"), layer: S.str("Routing layer"), points: S.arr(S.obj({ x: S.num("µm"), y: S.num("µm") }), "Route vertices in µm"), startLayer: S.str("Via from"), endLayer: S.str("Via to"), width: S.num("Route width µm") }, ["op"]),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const rt = runtimeOf(server, t.key(cell.name));
      if (!rt.layout) throw new ToolError(`No layout for ${cell.name}: call generate_and_verify_layout first.`);
      let L = rt.layout;
      const um = (v: unknown, n: string) => Math.round(num(v, n) * 1000);
      const needDev = () => {
        if (!a.device || !L.devices.some((d) => d.id === a.device)) throw new ToolError(`Give device: one of ${L.devices.map((d) => d.id).join(", ")}.`);
        return a.device as string;
      };
      switch (a.op) {
        case "move":
          L = moveLayoutInstance(L, needDev(), um(a.dx ?? 0, "dx"), um(a.dy ?? 0, "dy"));
          break;
        case "rotate":
          L = rotateLayoutInstance(L, needDev(), { turns: (Number(a.turns ?? 1) as 1 | 2 | 3) || 1 });
          break;
        case "flip":
          L = flipLayoutInstance(L, needDev(), a.axis === "y" ? "y" : "x");
          break;
        case "route":
          if (!a.net || !Array.isArray(a.points) || a.points.length < 2) throw new ToolError("route needs net and at least two points.");
          L = addRouteSegment(L, { net: a.net, layer: (a.layer ?? "MET2") as LayerName, points: a.points.map((p: { x: unknown; y: unknown }) => ({ x: um(p.x, "x"), y: um(p.y, "y") })), ...(a.width ? { width: um(a.width, "width") } : {}), ...(a.startLayer ? { startLayer: a.startLayer } : {}), ...(a.endLayer ? { endLayer: a.endLayer } : {}) });
          break;
        case "delete_net_routes":
          if (!a.net) throw new ToolError("delete_net_routes needs net.");
          L = deleteNetRoutes(L, a.net);
          break;
        case "ratsnest":
          break;
        default:
          throw new ToolError("op must be move, rotate, flip, route, delete_net_routes or ratsnest.");
      }
      rt.layout = L;
      const circuit = toCircuit(cell, t.env).circuit;
      const drc = runDrc(L);
      const lvs = runLvs(circuit, L, { pdk: t.pdk });
      const rats = computeRatsnest(L);
      const byNet: Record<string, number> = {};
      for (const r of rats) byNet[r.net] = (byNet[r.net] ?? 0) + 1;
      const pick = L.devices.find((d) => d.id === a.device);
      return { json: { op: a.op, ...(pick ? { device: { id: pick.id, bbox_um: [pick.bbox.x1, pick.bbox.y1, pick.bbox.x2, pick.bbox.y2].map((v) => v / 1000) } } : {}), drc: { violations: drc.length, first: drc.slice(0, 5).map((v) => v.message) }, lvs: { clean: lvs.clean, verdict: lvs.verdict, summary: lvs.summary }, unrouted: { connections: rats.length, byNet }, bbox_um: [L.bbox.x1, L.bbox.y1, L.bbox.x2, L.bbox.y2].map((v) => v / 1000) } };
    },
  },
  {
    name: "run_digital_flow",
    title: "Digital flow",
    description: "Verilog RTL → synthesis to standard cells → placement and routing → GDSII with area, timing (critical path, fmax) and power, plus the shuttle precheck (area, DRC, connectivity, pins, power, GDS). Uses the shuttle's example design when no verilog is given (or a cell's verilog part).",
    inputSchema: S.obj({ verilog: S.str("Verilog source."), cell: S.str("Take the Verilog from this cell's verilog part."), shuttle: S.str(`Shuttle template: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}`), clockHz: S.num("Clock for power and timing."), writeGds: S.bool("Write the GDS to the output folder.") }),
    run(server, a) {
      const project = server.store.read();
      const pdk = pdkOf(project.pdk.id);
      const shuttle = SHUTTLE_TEMPLATES.find((s) => s.id === a.shuttle) ?? SHUTTLE_TEMPLATES.find((s) => shuttleOffered(s, pdk)) ?? SHUTTLE_TEMPLATES[0];
      let verilog = a.verilog as string | undefined;
      if (!verilog && a.cell) verilog = cellArg(project, a.cell).parts.find((p) => p.kind === "verilog")?.verilog;
      verilog ??= shuttle.exampleVerilog;
      const res = runDigitalFlow(verilog, pdk, { template: shuttle, ...(a.clockHz !== undefined ? { clockHz: num(a.clockHz, "clockHz") } : {}) });
      const pre = runTapeoutPrecheck({ template: shuttle, layout: res.layout, gds: res.gds, drc: res.drc, lvs: res.connectivity });
      runtimeOf(server, `live:digital:${res.module}`).layout = res.layout;
      let gdsPath: string | undefined;
      if (a.writeGds) {
        const dir = outDirOf(server);
        gdsPath = join(dir, `${res.module}.gds`);
        writeFileSync(gdsPath, res.gds);
      }
      return { json: { module: res.module, shuttle: shuttle.id, stats: res.stats, drc: res.drc.length, connectivity: { clean: res.connectivity.clean, opens: res.connectivity.opens.slice(0, 5), shorts: res.connectivity.shorts.slice(0, 5) }, precheck: { pass: pre.pass, summary: pre.summary, items: pre.items.map((i) => `${i.status} ${i.label}: ${i.detail}`) }, gdsBytes: res.gds.length, ...(gdsPath ? { gdsPath } : {}), warnings: res.warnings.slice(0, 10) } };
    },
  },
  {
    name: "build_tapeout_bundle",
    title: "Tapeout bundle",
    description: "Generates the tapeout bundle for a cell: GDSII, LEF, Liberty .lib, SPICE (+ PEX), CACE YAML from specs, datasheet (HTML/Markdown), SHA-256 manifest and the shuttle precheck, packed into one ZIP written to the output folder.",
    inputSchema: S.obj({ cell: CELL, experiment: EXPERIMENT, shuttle: S.str(`Shuttle: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}`), outDir: S.str("Folder for the ZIP (default: <project>/tapeout)."), author: S.str("Author."), description: S.str("Design description.") }),
    run(server, a) {
      const t = target(server, a);
      const cell = cellArg(t.project, a.cell);
      const circuit = toCircuit(cell, t.env).circuit;
      const rt = runtimeOf(server, t.key(cell.name));
      const layout = rt.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
      rt.layout = layout;
      const drc = runDrc(layout);
      const lvs = runLvs(circuit, layout, { pdk: t.pdk });
      let pexSpice: string | undefined;
      try {
        pexSpice = extractParasiticSubckt(circuit, layout, { pdk: t.pdk }, { ports: layout.ports.filter((p) => p !== "0") }).spice;
      } catch {}
      const shuttle = a.shuttle ?? (t.pdk.id === "ihp-sg13g2" ? "ihp-mpw" : SHUTTLE_TEMPLATES.find((s) => shuttleOffered(s, t.pdk))?.id ?? "tinytapeout");
      const supplies = (circuit.globals ?? [])[0];
      const bundle = buildTapeoutBundle({
        shuttle,
        pdk: t.pdk,
        layout,
        circuit,
        drc,
        lvs,
        ...(pexSpice ? { pexSpice } : {}),
        ...(cell.specs?.measurements.length ? { caceYaml: toCaceYaml(cell, t.pdk) } : {}),
        ...(rt.specs ? { specs: rt.specs } : {}),
        ...(supplies ? { powerNets: [supplies, "0"] as [string, string] } : {}),
        project: t.project.name,
        ...(a.author ? { author: a.author } : {}),
        ...(a.description ? { description: a.description } : {}),
      });
      const dir = a.outDir ? resolve(a.outDir) : outDirOf(server);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, bundle.zipName);
      writeFileSync(path, bundle.zipBytes);
      const files = Object.keys(unpackZip(bundle.zipBytes));
      return { json: { cell: cell.name, zip: path, bytes: bundle.zipBytes.length, sha256: sha256Hex(bundle.zipBytes), shuttle: bundle.manifest.shuttle.id, dieArea: bundle.manifest.dieArea, precheck: { pass: bundle.precheck.pass, summary: bundle.precheck.summary, items: bundle.precheck.items.map((i) => `${i.status} ${i.label}: ${i.detail}`) }, drc: drc.length, lvsClean: lvs.clean, files } };
    },
  },
  {
    name: "migrate_pdk",
    title: "Migrate PDK",
    description: "Ports the whole project to another PDK (e.g. sky130 → ihp-sg13g2): maps devices by kind and voltage domain, rescales W/L and supply-relative voltages, maps corners and reports every change. mode=report (dry run, default), experiment (fork the migrated project as an experiment) or apply (replace the live project).",
    inputSchema: S.obj({ to: S.str("Target PDK id."), mode: S.str("report | experiment | apply"), experimentName: S.str("Name for mode=experiment (default migrated_<pdk>)."), scaleVoltages: S.bool("Scale fixed voltages by the supply ratio (default true)."), keepWidths: S.bool("Keep widths instead of scaling with L (default false).") }, ["to"]),
    run(server, a) {
      const project = server.store.read();
      const from = pdkOf(project.pdk.id);
      const to = pdkOf(a.to);
      const res = migrateProjectPdk(project, from, to, { scaleVoltages: a.scaleVoltages ?? true, preserveAspectRatio: !a.keepWidths });
      const mode = a.mode ?? "report";
      let where = "not applied (dry run)";
      if (mode === "apply") {
        server.store.write(res.project);
        server.runtime.clear();
        where = "applied to the live project";
      } else if (mode === "experiment") {
        const name = a.experimentName ?? `migrated_${to.id.replace(/[^A-Za-z0-9_]/g, "_")}`;
        server.experiments.fork(name, res.project, `${from.id} → ${to.id}`);
        where = `forked as experiment "${name}"`;
      }
      return { json: { from: from.id, to: to.id, result: where, changes: res.report.slice(0, 40).map((e) => `${e.severity} ${e.cell}/${e.part} ${e.kind}: ${e.from} → ${e.to}${e.changes.length ? ` (${e.changes.join("; ")})` : ""}`), warnings: res.warnings } };
    },
  },
  {
    name: "experiment",
    title: "Experiments",
    description: "In-memory design branches for safe what-if exploration. action=fork {name, note?, from?} copies the live project (or another experiment); other tools take experiment:<name> to edit/simulate it. list · compare {name, cell?, simulate?} gives the structural diff vs live plus spec metric deltas (simulate=true runs both nominally) and a verdict · promote {name} makes it the live project · drop {name}.",
    inputSchema: S.obj({ action: S.str("fork | list | compare | promote | drop"), name: S.str("Experiment name."), note: S.str("What is being tried."), from: S.str("Fork from this experiment instead of live."), cell: CELL, simulate: S.bool("compare: run nominal simulations of both (default true when the cell has specs).") }, ["action"]),
    async run(server, a) {
      const em = server.experiments;
      switch (a.action) {
        case "fork": {
          if (!a.name) throw new ToolError("fork needs a name.");
          const src = a.from ? em.get(a.from).project : server.store.read();
          const e = em.fork(a.name, src, a.note, a.from ?? "live");
          return { json: { forked: e.name, parent: e.parent, cells: e.project.cells.map((c) => c.name), hint: `Pass experiment: "${e.name}" to patch_schematic, run_sim, optimize_circuit... then compare and promote.` } };
        }
        case "list":
          return { json: { experiments: em.list() } };
        case "compare": {
          if (!a.name) throw new ToolError("compare needs a name.");
          const live = server.store.read();
          const cell = findCell(em.get(a.name).project, a.cell) ?? findCell(live, a.cell);
          const hasSpecs = !!cell?.specs?.measurements.length;
          let ma: Record<string, number | null> | undefined;
          let mb: Record<string, number | null> | undefined;
          if (a.simulate ?? hasSpecs) {
            ma = await nominalMetrics(live, cell?.name);
            mb = await nominalMetrics(em.get(a.name).project, cell?.name);
            em.setMetrics(a.name, mb);
          }
          const c = em.compare(live, a.name, cell?.name, ma, mb);
          return { json: { ...c, metrics: c.metrics.map((m) => ({ ...m, a: sig(m.a), b: sig(m.b), delta: sig(m.delta), pct: sig(m.pct, 3) })) } };
        }
        case "promote": {
          if (!a.name) throw new ToolError("promote needs a name.");
          const p = em.promote(a.name);
          server.store.write(p);
          for (const k of [...server.runtime.keys()]) if (k.startsWith("live:")) server.runtime.delete(k);
          return { json: { promoted: a.name, cells: p.cells.map((c) => c.name), pdk: p.pdk.id, store: server.store.kind } };
        }
        case "drop":
          if (!a.name) throw new ToolError("drop needs a name.");
          return { json: { dropped: em.drop(a.name) } };
        default:
          throw new ToolError("action must be fork, list, compare, promote or drop.");
      }
    },
  },
  {
    name: "diff_versions",
    title: "Diff versions",
    description: "Structural schematic diff between two cells or versions: cellA/cellB of the live project, or the same cell in experimentA vs experimentB (either may be omitted for live). Reports added/removed/changed parts with field changes and rewired pins.",
    inputSchema: S.obj({ cellA: S.str("Cell (A)."), cellB: S.str("Cell (B), default the same name."), experimentA: S.str("Experiment for A (default live)."), experimentB: S.str("Experiment for B (default live).") }),
    run(server, a) {
      const pa = a.experimentA ? server.experiments.get(a.experimentA).project : server.store.read();
      const pb = a.experimentB ? server.experiments.get(a.experimentB).project : server.store.read();
      const ca = cellArg(pa, a.cellA);
      const cb = cellArg(pb, a.cellB ?? ca.name);
      const d = diffCells(ca, cb, { pdk: pdkOf(pa.pdk.id), project: pa }, { pdk: pdkOf(pb.pdk.id), project: pb });
      const s = summariseDiff(d, ca, cb);
      return { json: { a: `${a.experimentA ?? "live"}:${ca.name}`, b: `${a.experimentB ?? "live"}:${cb.name}`, ...s, rewired: d.pins.slice(0, 20).map((p) => `${p.label}: ${p.from ?? "—"} → ${p.to ?? "—"}`) } };
    },
  },
];

function outDirOf(server: McpServer): string {
  if (server.opts.outDir) return resolve(server.opts.outDir);
  if (server.opts.projectDir) return join(resolve(server.opts.projectDir), "tapeout");
  const d = join(tmpdir(), "latchworks-mcp");
  mkdirSync(d, { recursive: true });
  return d;
}

// ---------- resources and prompts ----------

function listResources(server: McpServer) {
  const p = server.store.read();
  return [
    { uri: "latchworks://project/digest", name: "Project digest", description: "Token-efficient digest of every cell (devices, nets, motifs, specs, checks).", mimeType: "text/markdown" },
    { uri: "latchworks://pdks", name: "Installed PDKs", description: "PDKs with supplies, corners and device counts.", mimeType: "application/json" },
    { uri: "latchworks://templates", name: "Starter templates", description: "Circuit templates for insert_template.", mimeType: "application/json" },
    ...p.cells.flatMap((c) => [
      { uri: `latchworks://cell/${encodeURIComponent(c.name)}/netlist`, name: `${c.name} netlist`, description: `SPICE netlist of ${c.name}.`, mimeType: "text/x-spice" },
      { uri: `latchworks://cell/${encodeURIComponent(c.name)}/schematic.svg`, name: `${c.name} schematic`, description: `SVG schematic of ${c.name}.`, mimeType: "image/svg+xml" },
    ]),
  ];
}

async function readResource(server: McpServer, uri: string) {
  const p = server.store.read();
  const pdk = pdkOf(p.pdk.id);
  const env: Env = { pdk, project: p };
  if (uri === "latchworks://project/digest") {
    const text = p.cells.map((c) => formatDigestText(describeCircuit(p, c, env, { op: server.runtime.get(`live:${c.name}`)?.op?.devices ?? null }))).join("\n\n---\n\n") || "(empty project)";
    return { uri, mimeType: "text/markdown", text: `Project ${p.name} · PDK ${pdk.manifest.name} · corner ${p.corner}\n\n${text}` };
  }
  if (uri === "latchworks://pdks") return { uri, mimeType: "application/json", text: JSON.stringify((await TOOLS[0].run(server, {})).json, null, 1) };
  if (uri === "latchworks://templates") return { uri, mimeType: "application/json", text: JSON.stringify(STARTER_TEMPLATES.map((t) => ({ id: t.id, name: t.name, category: t.category, description: t.description, analyses: t.analyses })), null, 1) };
  const m = /^latchworks:\/\/cell\/([^/]+)\/(netlist|schematic\.svg)$/.exec(uri);
  if (m) {
    const cell = cellArg(p, decodeURIComponent(m[1]));
    if (m[2] === "netlist") return { uri, mimeType: "text/x-spice", text: buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: p.corner }) };
    return { uri, mimeType: "image/svg+xml", text: renderSchematicSvg(cell, env, { op: server.runtime.get(`live:${cell.name}`)?.op?.devices ?? null }) };
  }
  throw new RpcError(-32002, `Resource not found: ${uri}`);
}

const PROMPTS = [
  {
    name: "design-from-spec",
    title: "Design from spec",
    description: "Design an analog block from a written specification with the Latchworks tools, closing the loop on simulation.",
    arguments: [
      { name: "spec", description: "The specification (e.g. 'OTA, 60 dB gain, 50 MHz UGF, PM > 60°, 2 pF load, 1.8 V').", required: true },
      { name: "cell", description: "Cell name to create.", required: false },
    ],
    build: (a: Record<string, string>) =>
      `Design ${a.cell ? `cell "${a.cell}"` : "a new cell"} for this specification:\n\n${a.spec}\n\nWorkflow:\n1. list_pdks / describe_circuit to learn the PDK and project.\n2. Pick a topology (insert_template if one fits: ${STARTER_TEMPLATES.map((t) => t.id).join(", ")}), otherwise build it with patch_schematic add_device ops (connections by net name).\n3. Encode every requirement with set_specs (limits = the spec) and enable the analyses with set_analyses.\n4. Size critical devices with size_with_gmid (gm/ID 8–12 for speed, 15–20 for gain/efficiency; L ≥ 2–4× Lmin for analog).\n5. run_sim with op=true: check every MOSFET is in saturation in the OP table; fix bias first.\n6. Fork an experiment, optimize_circuit against the specs, compare, promote the winner.\n7. run_specs_matrix over corners/temperatures; run_analog_lint; render_view_svg to inspect.\nReport the final sizing, the spec table with margins and anything still failing.`,
  },
  {
    name: "debug-failing-spec",
    title: "Debug failing spec",
    description: "Find why a spec fails and fix it with minimal changes.",
    arguments: [
      { name: "spec", description: "Name of the failing spec (default: whatever fails).", required: false },
      { name: "cell", description: "Cell name.", required: false },
    ],
    build: (a: Record<string, string>) =>
      `The spec ${a.spec ? `"${a.spec}"` : "results"} of ${a.cell ? `cell "${a.cell}"` : "the design"} fail. Debug systematically:\n1. describe_circuit and run_sim (op=true): read the failing value, the reason text, and the OP table — devices out of saturation, cutoff or near the edge (Vds < Vdsat + 100 mV) are prime suspects.\n2. run_analog_lint for SOA, matching and bulk problems.\n3. analyze_sensitivity_and_noise to find the 2–3 parameters that move the failing metric most.\n4. render_view_svg (plot) to look at the waveform or Bode plot.\n5. Fork an experiment, change only the top-ranked parameters (optimize_circuit with tight bounds), re-verify with run_specs_matrix, then compare and promote.\nExplain the root cause in one paragraph, the fix, and the before/after numbers.`,
  },
  {
    name: "tapeout-readiness-review",
    title: "Tapeout readiness review",
    description: "Checklist review before submitting a design to a shuttle.",
    arguments: [
      { name: "cell", description: "Top cell.", required: false },
      { name: "shuttle", description: "Shuttle id (tinytapeout, efabless, ihp-mpw, ...).", required: false },
    ],
    build: (a: Record<string, string>) =>
      `Review ${a.cell ? `cell "${a.cell}"` : "the top cell"} for tapeout${a.shuttle ? ` on ${a.shuttle}` : ""}. Produce a go/no-go table:\n1. describe_circuit: zero check errors, all ports named with directions.\n2. run_specs_matrix across all corners, -40/27/125 °C and min/nom/max supply: every spec passes, report yield and Cpk (≥ 1.33).\n3. run_analog_lint: no SOA errors, matched devices really matched, bulks tied.\n4. generate_and_verify_layout with simulate=true: DRC clean, LVS clean, post-layout spec deltas acceptable.\n5. build_tapeout_bundle${a.shuttle ? ` with shuttle ${a.shuttle}` : ""}: precheck passes, list the bundle files and SHA-256.\nFlag every blocker with the tool output that shows it and the fix.`,
  },
];

// ---------- JSON-RPC ----------

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: unknown;
  error?: { code: number; message: string };
}

function toolResult(out: ToolOutput) {
  const content: unknown[] = [];
  if (out.text !== undefined) content.push({ type: "text", text: out.text });
  if (out.json !== undefined) content.push({ type: "text", text: JSON.stringify(out.json, null, 1) });
  for (const img of out.images ?? []) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
  return { content, ...(out.json !== undefined && typeof out.json === "object" && !Array.isArray(out.json) ? { structuredContent: out.json } : {}), isError: false };
}

/** Handles one JSON-RPC message (or batch); returns the response, or null for notifications. */
export async function handleJsonRpc(server: McpServer, msg: JsonRpcMessage | JsonRpcMessage[]): Promise<JsonRpcMessage | JsonRpcMessage[] | null> {
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => handleJsonRpc(server, m)))).filter((x): x is JsonRpcMessage => !!x);
    return out.length ? out : null;
  }
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && (msg.result !== undefined || msg.error !== undefined)) return null; // a response to us
    return { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid request" } };
  }
  try {
    const result = await dispatch(server, msg.method, msg.params ?? {});
    return isNotification ? null : { jsonrpc: "2.0", id, result };
  } catch (e) {
    if (isNotification) return null;
    const code = e instanceof RpcError ? e.code : -32603;
    return { jsonrpc: "2.0", id, error: { code, message: (e as Error).message } };
  }
}

async function dispatch(server: McpServer, method: string, params: any): Promise<unknown> {
  switch (method) {
    case "initialize": {
      server.initialized = true;
      // Without --name, people see the agent by the name of its client ("Claude", "Codex", ...).
      server.opts.name ??= agentNameOf(params.clientInfo);
      await ensureAppLink(server);
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOLS[0];
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, logging: {} },
        serverInfo: { name: SERVER_NAME, title: "Latchworks IC design", version: SERVER_VERSION },
        instructions:
          "Latchworks: analog/mixed-signal IC design on open PDKs (sky130, gf180mcu, ihp-sg13g2). Start with describe_circuit. Edit schematics semantically with patch_schematic (devices + pin→net maps, never coordinates). Set analyses and specs, run_sim (check the OP table), size with size_with_gmid, optimize_circuit, verify with run_specs_matrix and run_analog_lint, then generate_and_verify_layout and build_tapeout_bundle. Use experiment fork/compare/promote for risky changes.",
      };
    }
    case "notifications/initialized":
    case "notifications/cancelled":
    case "notifications/roots/list_changed":
      return {};
    case "ping":
      return {};
    case "logging/setLevel":
      return {};
    case "tools/list":
      return { tools: server.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })) };
    case "tools/call": {
      await ensureAppLink(server);
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) throw new RpcError(-32602, `Unknown tool "${params.name}". Tools: ${server.tools.map((t) => t.name).join(", ")}.`);
      try {
        const out = await tool.run(server, (params.arguments ?? {}) as Record<string, any>);
        return toolResult(out);
      } catch (e) {
        server.opts.log?.(`tool ${tool.name} failed: ${(e as Error).stack ?? e}`);
        return { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true };
      }
    }
    case "resources/list":
      return { resources: listResources(server) };
    case "resources/templates/list":
      return { resourceTemplates: [{ uriTemplate: "latchworks://cell/{name}/netlist", name: "Cell netlist", mimeType: "text/x-spice" }, { uriTemplate: "latchworks://cell/{name}/schematic.svg", name: "Cell schematic", mimeType: "image/svg+xml" }] };
    case "resources/read":
      await ensureAppLink(server);
      if (typeof params.uri !== "string") throw new RpcError(-32602, "resources/read needs a uri.");
      return { contents: [await readResource(server, params.uri)] };
    case "prompts/list":
      return { prompts: PROMPTS.map(({ build: _b, ...p }) => p) };
    case "prompts/get": {
      const p = PROMPTS.find((x) => x.name === params.name);
      if (!p) throw new RpcError(-32602, `Unknown prompt "${params.name}". Prompts: ${PROMPTS.map((x) => x.name).join(", ")}.`);
      const args = (params.arguments ?? {}) as Record<string, string>;
      for (const r of p.arguments) if (r.required && !args[r.name]) throw new RpcError(-32602, `Prompt "${p.name}" needs argument "${r.name}".`);
      return { description: p.description, messages: [{ role: "user", content: { type: "text", text: p.build(args) } }] };
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// ---------- stores ----------

function memoryStore(project: Project): Store {
  let p = project;
  return { kind: "memory", read: () => p, write: (n) => void (p = n) };
}

/** Names, sizes and times of the project's files: changes when anyone else writes them. */
function folderSignature(abs: string): string {
  const rows: string[] = [];
  const add = (rel: string) => {
    try {
      const st = statSync(join(abs, rel));
      rows.push(`${rel}:${st.size}:${st.mtimeMs}`);
    } catch {}
  };
  add("project.json");
  try {
    for (const name of readdirSync(join(abs, "cells")).sort()) if (name.endsWith(".json")) add(`cells/${name}`);
  } catch {}
  return rows.join("|");
}

function dirStore(dir: string, fallbackPdk: string): Store {
  const abs = resolve(dir);
  let p: Project;
  if (existsSync(join(abs, "project.json"))) p = readProjectDir(abs);
  else {
    mkdirSync(abs, { recursive: true });
    p = newProject(fallbackPdk);
    writeProjectDir(abs, p);
  }
  let seen = folderSignature(abs);
  return {
    kind: "project",
    // Someone else (the app, git, an editor) may have changed the folder since: read it again.
    read: () => {
      const now = folderSignature(abs);
      if (now !== seen && existsSync(join(abs, "project.json"))) {
        p = readProjectDir(abs);
        seen = now;
      }
      return p;
    },
    write: (n) => {
      p = n;
      writeProjectDir(abs, n);
      seen = folderSignature(abs);
    },
  };
}

// ---------- live session (Yjs peer) ----------

const COLORS = ["#7048e8", "#0ca678", "#e8590c", "#1c7ed6", "#d6336c", "#c2255c", "#5f3dc4", "#2b8a3e"];

/** "ws://host:port#room.key" -> its parts, or null. */
export function parseSessionLink(link: string): { relay: string; room: string; key: string } | null {
  const m = /^\s*(wss?:\/\/[^#\s]+)#([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{16,200})\s*$/.exec(link);
  return m ? { relay: m[1], room: m[2], key: m[3] } : null;
}

/** What a live session needs of a connection: a browser WebSocket, or an AppSocket to the app. */
interface SocketLike {
  readyState: number;
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
  onclose: (() => void) | null;
  onerror: ((e: never) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
}

async function connectSession(link: string, name: string, seed: () => Project, log: (s: string) => void): Promise<{ store: Store; live: Live }> {
  const parsed = parseSessionLink(link);
  if (!parsed) throw new Error(`Not a session link: ${link} (expected ws://host:port#room.key).`);
  return joinPeer(() => new WebSocket(parsed.relay) as unknown as SocketLike, { t: "hello", v: 1, room: parsed.room, key: parsed.key }, { where: parsed.relay, room: parsed.room, kind: "session" }, name, seed, log);
}

/** Joins the project open in the Latchworks app on this computer. */
async function connectApp(app: AppInstance, projectDir: string | undefined, name: string, log: (s: string) => void): Promise<{ store: Store; live: Live }> {
  // findApp matched the folders with links and short names resolved: send the app's own spelling.
  void projectDir;
  return joinPeer(() => new AppSocket(app.port), { t: "hello", v: 1, key: app.key, project: app.project, name }, { where: `the Latchworks app (process ${app.pid})`, room: "app", kind: "app" }, name, null, log);
}

const REFUSALS: Record<string, string> = {
  "wrong-key": "the key does not match",
  "other-project": "the app has a different project open",
  "no-project": "the app has no project open",
  "project-closed": "the project was closed",
};

async function joinPeer(open: () => SocketLike, hello: Record<string, unknown>, at: { where: string; room: string; kind: "session" | "app" }, name: string, seed: (() => Project) | null, log: (s: string) => void): Promise<{ store: Store; live: Live }> {
  const { Y, syncProtocol, awarenessProtocol, encoding, decoding } = await loadYjs();
  const { SharedProject, writeProject } = await import("../app/src/collab/shared.ts");

  const doc = new Y.Doc();
  const shared = new SharedProject(doc);
  const awareness = new awarenessProtocol.Awareness(doc);
  const REMOTE = "remote";
  const ws = open();
  ws.binaryType = "arraybuffer";
  let accepted = false;
  let synced = false;
  let refused = "";
  const send = (type: number, write: (enc: import("lib0/encoding").Encoder) => void) => {
    if (ws.readyState !== 1) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, type);
    write(enc);
    ws.send(encoding.toUint8Array(enc));
  };
  const sendAwareness = (ids: number[]) => send(1, (enc) => encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, ids)));
  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE && accepted) send(0, (enc) => syncProtocol.writeUpdate(enc, update));
  });
  awareness.on("update", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
    if (origin === REMOTE) return;
    const mine = [...added, ...updated, ...removed].filter((id) => id === doc.clientID);
    if (mine.length && accepted) sendAwareness(mine);
  });
  const waiters: (() => void)[] = [];
  const wake = () => waiters.splice(0).forEach((f) => f());
  ws.onopen = () => ws.send(JSON.stringify(hello));
  ws.onmessage = (e) => {
    if (typeof e.data === "string") {
      let msg: { t?: string; reason?: string } = {};
      try {
        msg = JSON.parse(e.data);
      } catch {}
      if (msg.t === "ok") {
        accepted = true;
        send(0, (enc) => syncProtocol.writeSyncStep1(enc, doc));
        const me = awareness.getLocalState();
        if (me) sendAwareness([doc.clientID]);
      } else if (msg.t === "error") {
        refused = msg.reason ?? "refused";
        wake();
      }
      return;
    }
    const dec = decoding.createDecoder(new Uint8Array(e.data as ArrayBuffer));
    const type = decoding.readVarUint(dec);
    if (type === 0) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      const kind = syncProtocol.readSyncMessage(dec, enc, doc, REMOTE);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      if (kind === syncProtocol.messageYjsSyncStep2 && !synced) {
        synced = true;
        wake();
      }
    } else if (type === 1) {
      awarenessProtocol.applyAwarenessUpdate(awareness, decoding.readVarUint8Array(dec), REMOTE);
    }
  };
  let live: Live | null = null;
  ws.onclose = () => {
    if (!synced) {
      refused ||= "closed";
      wake();
    } else {
      log(`${at.kind === "app" ? "app" : "session"}: connection to ${at.where} closed${refused ? ` (${REFUSALS[refused] ?? refused})` : ""}`);
      live?.onClosed?.();
    }
  };
  ws.onerror = () => {};
  const discard = () => {
    awareness.destroy();
    shared.destroy();
    try {
      ws.close();
    } catch {}
    doc.destroy();
  };
  await new Promise<void>((resolveWait, reject) => {
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      reject(new Error(`Could not join ${at.where} (no answer in 10 s).`));
    }, 10_000);
    const check = () => {
      if (synced) (clearTimeout(timer), resolveWait());
      else if (refused) (clearTimeout(timer), reject(new Error(`${at.kind === "app" ? "The app" : "The relay"} refused the connection: ${REFUSALS[refused] ?? refused}.`)));
      else waiters.push(check);
    };
    check();
  }).catch((e) => {
    discard();
    throw e;
  });
  // Someone else's project arrives with the first sync; an empty room gets ours.
  if (!shared.ready()) {
    if (!seed) {
      discard();
      throw new Error(`${at.where} sent no project.`);
    }
    doc.transact(() => writeProject(doc, null, seed()), "agent");
  }
  const color = COLORS[doc.clientID % COLORS.length];
  awareness.setLocalState({ name, color, cell: shared.read().cells[0]?.id ?? "", pointer: null, selection: { parts: [], wires: [] }, tool: "select", agent: true });
  const beat = setInterval(() => ws.readyState === 1 && ws.send('{"t":"ping"}'), 25_000);
  beat.unref?.();
  log(at.kind === "app" ? `app: editing the project open in ${at.where} live, as "${name}"` : `session: joined room ${at.room} as "${name}" (client ${doc.clientID})`);

  const store: Store = {
    kind: at.kind,
    read: () => shared.read(),
    write: (next) => doc.transact(() => writeProject(doc, shared.read(), next), "agent"),
  };
  live = {
    doc,
    awareness,
    ws,
    room: at.room,
    presence(cellId, partIds, tool = "place") {
      const cell = shared.read().cells.find((c) => c.id === cellId);
      let pointer: { x: number; y: number } | null = null;
      const parts = cell?.parts.filter((p) => partIds.includes(p.id)) ?? [];
      if (parts.length) pointer = { x: Math.round(parts.reduce((s, p) => s + p.x, 0) / parts.length) + 30, y: Math.round(parts.reduce((s, p) => s + p.y, 0) / parts.length) + 30 };
      awareness.setLocalState({ ...(awareness.getLocalState() ?? {}), name, color, cell: cellId, pointer, selection: { parts: partIds.slice(0, 50), wires: [] }, tool });
    },
    close() {
      clearInterval(beat);
      try {
        awarenessProtocol.removeAwarenessStates(awareness, [doc.clientID], "leave");
      } catch {}
      awareness.destroy();
      shared.destroy();
      try {
        ws.close();
      } catch {}
      doc.destroy();
    },
  };
  return { store, live };
}

/**
 * Looks for the app with this server's project open and, when it is there, switches to
 * editing it live. When the app goes away the server goes back to the folder.
 */
export async function ensureAppLink(server: McpServer): Promise<void> {
  const o = server.opts;
  if (!o.appLink || o.session || o.project || server.live) return;
  const now = Date.now();
  if (now - server.appLookedAt < 1000) return;
  server.appLookedAt = now;
  const app = findApp(o.projectDir);
  if (!app) return;
  const log = o.log ?? (() => {});
  try {
    const { store, live } = await connectApp(app, o.projectDir, o.name ?? DEFAULT_NAME, log);
    server.store = store;
    server.live = live;
    live.onClosed = () => {
      if (server.live !== live) return;
      live.close();
      server.live = null;
      // Back to the folder, which the app has been saving: read it afresh.
      const dir = o.projectDir ?? app.project;
      server.store = dir ? dirStore(dir, o.pdk ?? "sky130") : memoryStore(store.read());
      server.appLookedAt = Date.now();
      log(`working on ${dir ? `the folder ${resolve(dir)}` : "a copy in memory"} until the app has the project open again`);
    };
  } catch (e) {
    log(`app: ${(e as Error).message} Working on the folder instead.`);
  }
}

const DEFAULT_NAME = "Latchworks AI";

/** A friendly name for the MCP client that started this server. */
export function agentNameOf(clientInfo: unknown): string | undefined {
  const info = (clientInfo ?? {}) as { name?: unknown; title?: unknown };
  const name = `${typeof info.title === "string" ? info.title : ""} ${typeof info.name === "string" ? info.name : ""}`;
  for (const [re, friendly] of [[/claude/i, "Claude"], [/codex/i, "Codex"], [/cursor/i, "Cursor"], [/antigravity|gemini/i, "Gemini"], [/copilot|vscode/i, "Copilot"]] as const) if (re.test(name)) return friendly;
  const plain = (typeof info.title === "string" && info.title.trim()) || (typeof info.name === "string" && info.name.trim());
  return plain ? plain.slice(0, 40) : undefined;
}

// ---------- server ----------

/** Creates a server over a project folder, an in-memory project, or a live session. */
export async function createMcpServer(opts: McpServerOptions = {}): Promise<McpServer> {
  const log = opts.log ?? ((s: string) => process.stderr.write(`[latchworks-mcp] ${s}\n`));
  const o = { ...opts, log };
  const pdkId = opts.pdk ?? "sky130";
  let store: Store;
  let live: Live | null = null;
  if (opts.session) {
    const seed = () => opts.project ?? (opts.projectDir && existsSync(join(resolve(opts.projectDir), "project.json")) ? readProjectDir(resolve(opts.projectDir)) : newProject(pdkId));
    const s = await connectSession(opts.session, opts.name ?? DEFAULT_NAME, seed, log);
    store = s.store;
    live = s.live;
  } else if (opts.projectDir) store = lazyStore(() => dirStore(opts.projectDir!, pdkId));
  else store = memoryStore(opts.project ?? newProject(pdkId));
  const server: McpServer = {
    opts: o,
    store,
    experiments: new ExperimentManager(pdkOf),
    runtime: new Map(),
    live,
    initialized: false,
    appLookedAt: 0,
    tools: TOOLS,
    async close() {
      // Cleared first, so the link closing does not send a closed server back to the folder
      // (which would write the project there again).
      const was = server.live;
      server.live = null;
      was?.close();
    },
  };
  // The app has the project open: edit it there rather than behind its back. Over stdio this
  // waits for `initialize`, which says what to call the agent.
  if (opts.name) await ensureAppLink(server);
  return server;
}

/** A folder store opened on first use, so a server that attaches to the app never creates files. */
function lazyStore(open: () => Store): Store {
  let s: Store | null = null;
  const get = () => (s ??= open());
  return {
    kind: "project",
    read: () => get().read(),
    write: (n) => get().write(n),
  };
}

/** Tool names, for documentation and tests. */
export const TOOL_NAMES = TOOLS.map((t) => t.name);
export { detectAnalogMotifs };

// ---------- stdio transport ----------

type Argv = McpServerOptions & { help?: boolean; relay?: boolean; port?: number; host?: string; exitWithStdin?: boolean };

function parseArgv(argv: string[]): Argv {
  const o: Argv = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [k, inline] = a.startsWith("--") ? a.slice(2).split(/=(.*)/s, 2) : [a, undefined];
    const val = () => inline ?? argv[++i];
    if (k === "project") o.projectDir = val();
    else if (k === "session") o.session = val();
    else if (k === "name") o.name = val();
    else if (k === "pdk") o.pdk = val();
    else if (k === "out") o.outDir = val();
    else if (k === "no-app") o.appLink = false;
    else if (k === "relay") o.relay = true;
    else if (k === "port") o.port = Number(val());
    else if (k === "host") o.host = val();
    else if (k === "exit-with-stdin") o.exitWithStdin = true;
    else if (k === "help" || k === "h") o.help = true;
  }
  o.appLink ??= true;
  return o;
}

/** Serves JSON-RPC over stdin/stdout until stdin closes. */
export async function serveStdio(server: McpServer, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();
  const reply = (res: unknown, framed: boolean) => {
    if (!res) return;
    const body = JSON.stringify(res);
    output.write(framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`);
  };
  const handle = (text: string, framed: boolean) => {
    let msg: JsonRpcMessage | JsonRpcMessage[];
    try {
      msg = JSON.parse(text);
    } catch {
      queue = queue.then(() => reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, framed));
      return;
    }
    // Requests are answered in order; each waits for the previous one.
    queue = queue.then(async () => reply(await handleJsonRpc(server, msg), framed)).catch((e) => server.opts.log?.(String(e)));
  };
  const pump = () => {
    for (;;) {
      // Skip blank lines between messages.
      while (buf.length && (buf[0] === 0x0a || buf[0] === 0x0d || buf[0] === 0x20)) buf = buf.subarray(1);
      if (!buf.length) return;
      const head = buf.subarray(0, 15).toString("latin1").toLowerCase();
      if (head.startsWith("content-length")) {
        const end = buf.indexOf("\r\n\r\n");
        const endLf = buf.indexOf("\n\n");
        const sepAt = end >= 0 ? end : endLf;
        if (sepAt < 0) return;
        const sepLen = end >= 0 ? 4 : 2;
        const headers = buf.subarray(0, sepAt).toString("latin1");
        const len = Number(/content-length:\s*(\d+)/i.exec(headers)?.[1] ?? NaN);
        if (!Number.isFinite(len)) {
          buf = buf.subarray(sepAt + sepLen);
          continue;
        }
        if (buf.length < sepAt + sepLen + len) return;
        const body = buf.subarray(sepAt + sepLen, sepAt + sepLen + len).toString("utf8");
        buf = buf.subarray(sepAt + sepLen + len);
        handle(body, true);
      } else {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line) handle(line, false);
      }
    }
  };
  await new Promise<void>((resolveDone) => {
    input.on("data", (chunk: Buffer | string) => {
      buf = Buffer.concat([buf, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      pump();
    });
    input.on("end", () => resolveDone());
    input.on("close", () => resolveDone());
  });
  await queue;
}

/** How this server is started: `node <checkout>/tools/mcp-server.ts`, or the app's bundled executable. */
function launchCommand(): string {
  if (process.env.LATCHWORKS_MCP_EXECUTABLE) return process.env.LATCHWORKS_MCP_EXECUTABLE;
  return `node ${resolve(import.meta.dirname, "mcp-server.ts")}`;
}

const usage = () => `Latchworks MCP server: lets an AI agent (Claude Code, Codex, Cursor, ...) design with Latchworks.
It speaks MCP (JSON-RPC 2.0) on stdin and stdout; your agent starts it, you do not run it yourself.

Usage:
  ${launchCommand()} [--project <dir>] [--name <agent name>] [options]

  --project <dir>   The project folder to work on. When the Latchworks app has it open, edits
                    appear live in the app window (and its undo takes them back); otherwise the
                    folder is read and written directly, and the app reloads it.
                    Without --project: the project open in the app, else a scratch project.
  --name <name>     Name shown in the app's Live peers list (default: your agent's, e.g. "Claude").
  --session <link>  Join a remote live session instead: ws://host:port#room.key.
  --no-app          Never attach to the running app; work on the folder only.
  --pdk <id>        PDK of a new project (default sky130).
  --out <dir>       Where tapeout bundles and GDS files go.
  --relay [--host 0.0.0.0] [--port 5245]
                    Host a relay for live sessions on this computer instead.
  --help            Show this help.

Claude Code:  claude mcp add latchworks -- ${launchCommand()} --project ./my-chip --name Claude
In the app, the "Connect AI agent" dialog gives the exact command for this computer.
`;

/**
 * `--relay`: host a relay for live sessions instead (relay/relay.js), e.g. for the app's "Host a
 * relay on this computer" button, which passes --exit-with-stdin so the relay stops with the app.
 */
async function hostRelay(o: Argv): Promise<never> {
  try {
    const { startRelay } = await import("../relay/relay.js");
    const relay = await startRelay({ port: Number.isFinite(o.port) ? o.port : 5245, host: o.host ?? "127.0.0.1" });
    process.stdout.write(`Latchworks relay listening on ${relay.url}\n`);
    const stop = async () => {
      await relay.close();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    if (o.exitWithStdin) {
      process.stdin.on("end", stop);
      process.stdin.on("close", stop);
      process.stdin.resume();
    }
    return await new Promise<never>(() => {});
  } catch (e) {
    process.stderr.write(`[latchworks-mcp] Could not host a relay: ${(e as Error).message}\n`);
    process.exit(2);
  }
}

/** Runs the server on stdio with command-line arguments (without the program name). */
export async function main(argv: string[]): Promise<never> {
  const o = parseArgv(argv);
  if (o.help) {
    process.stdout.write(usage());
    process.exit(0);
  }
  if (o.relay) return hostRelay(o);
  try {
    const server = await createMcpServer(o);
    server.opts.log?.(`ready (${server.live && server.store.kind === "app" ? "live in the app" : server.store.kind}${o.projectDir ? ` ${resolve(o.projectDir)}` : ""}${o.session ? ` ${parseSessionLink(o.session)?.room}` : ""}), ${server.tools.length} tools`);
    await serveStdio(server);
    await server.close();
    process.exit(0);
  } catch (e) {
    process.stderr.write(`[latchworks-mcp] ${(e as Error).message}\n`);
    process.exit(2);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
