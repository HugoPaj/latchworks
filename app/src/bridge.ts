// The only file that talks to the backend. Inside the desktop app it calls Rust;
// in a plain browser (development) it calls tools/dev-backend.ts over HTTP.

import type { PcellRecord } from "../../core/pcell.ts";
import { plainLauncherPath } from "./ui/agent-brief.ts";
import type { GmidSizing, GmidTable } from "../../core/gmid.ts";
import type { Pdk } from "../../core/pdk.ts";
import type { SignoffJob, SignoffRun } from "../../core/signoff.ts";
import type { EmJob, EmRun, EmTool, EmToolInfo } from "../../core/em-job.ts";
import type { AddonResult, AddonsReport } from "../../core/addons.ts";
import type { PluginResult, PluginsReport } from "../../core/plugins.ts";
import { normalizeVacaskPlots, vacaskAnalyses } from "../../core/simulator-vacask.ts";
import { normalizeXycePlots, xyceAnalysisNetlists, xyceAnalysisOf } from "../../core/simulator-xyce.ts";
import { adaptForVacask, adaptForXyce, ENGINE_CAPABILITIES, SIMULATOR_META, xyceIgnoredParameters, xyceTextPlots, type SimulatorEngine, type SimulatorInfo } from "../../core/simulators.ts";
import { decodeFrame, type FrameColumn, type ResultHeader } from "../../core/wire.ts";
import type { LocalMacroInfo, MacroManifest, MacroSignoffRecord } from "../../core/digital-macro.ts";
import {
  importMacroFromSource,
  type HardenDigitalReply,
  type HardenDigitalRequest,
  type ImportMacroRequest,
  type MacroFileData,
  type MacroImportReply,
} from "./model/macros.ts";

export type { HardenDigitalReply, HardenDigitalRequest, ImportMacroRequest, MacroFileData, MacroImportReply };

/** What `pcells` answers: each cell with its GDS as base64, each one that cannot be drawn with why, the folder's notes. */
export interface PcellsForApp {
  cells: { record: PcellRecord; gdsBase64: string }[];
  failed: { file: string; error: string; missingRuntime?: boolean }[];
  notes: string[];
}
/** Why the desktop app draws a PCell device with Latchworks' own generator (core/pcell.ts `fix` follows it). */
export const PCELLS_NOT_IN_DESKTOP = "the desktop app does not run foundry PCells yet";

/** A macro's manifest and the text views its folder has (`read_macro` / `readMacro`). */
export interface MacroViews {
  manifest: MacroManifest;
  views: Partial<Record<"lef" | "cdl" | "lib" | "spef" | "sdf" | "xspice" | "verilog", string>>;
  /** `<cell>.gds` as base64, only when read with `includeGds`. */
  gdsBase64?: string;
}

export type { SimulatorEngine, SimulatorInfo };
export type SimulatorId = SimulatorEngine;

export interface PdkInfo {
  pdk: Pdk;
  installed: boolean;
  /** True for user-installed custom PDKs persisted on disk. */
  custom?: boolean;
}

export interface CharacterizeGmidRequest {
  pdkId: string;
  device: string;
  length?: number;
  vds?: number;
  corner?: string;
  temp?: number;
  w?: number;
  steps?: number;
  targetGmid?: number;
  targetId?: number;
  targetGm?: number;
}

export interface CharacterizeGmidResponse {
  table: GmidTable;
  sizing?: GmidSizing;
}

export type PhysicalToolName = "klayout" | "magic" | "netgen" | "yosys" | "openroad";
export type PhysicalToolAction = "drc" | "lvs" | "pex" | "synth";

export interface PhysicalToolInfo {
  name: PhysicalToolName;
  available: boolean;
  version: string | null;
  path: string | null;
  role: string;
  /** Where it was found: the copy bundled with the app, LATCHWORKS_<TOOL>, or PATH. */
  source?: "bundled" | "env" | "path" | null;
}

export interface RunPhysicalToolRequest {
  tool: PhysicalToolName;
  action: PhysicalToolAction;
  pdkId: string;
  cellName: string;
  gdsBase64?: string;
  spice?: string;
  verilog?: string;
}

export interface PhysicalToolFinding {
  rule: string;
  message: string;
  severity: "error" | "warning" | "info";
  layer?: string;
}

export interface RunPhysicalToolResult {
  ok: boolean;
  tool: PhysicalToolName;
  available: boolean;
  findings: PhysicalToolFinding[];
  log: string;
  artifacts?: Record<string, string>;
}

const DEFAULT_SIMULATORS: SimulatorInfo[] = [
  {
    id: "ngspice",
    label: SIMULATOR_META.ngspice.label,
    description: SIMULATOR_META.ngspice.description,
    capabilities: ENGINE_CAPABILITIES.ngspice,
    available: true,
    version: "47",
  },
];

const UNAVAILABLE_PHYSICAL_TOOLS: Record<PhysicalToolName, PhysicalToolInfo> = {
  klayout: { name: "klayout", available: false, version: null, path: null, role: "DRC / layout viewing" },
  netgen: { name: "netgen", available: false, version: null, path: null, role: "LVS" },
  magic: { name: "magic", available: false, version: null, path: null, role: "DRC / PEX" },
  yosys: { name: "yosys", available: false, version: null, path: null, role: "Synthesis" },
  openroad: { name: "openroad", available: false, version: null, path: null, role: "Place and route" },
};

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
  run?: { index: number; value: number; label: string; /** A nested sweep's outer value. */ outer?: { value: number; label: string } };
  /** Large results only: where the columns that were not sent can be fetched from. */
  pending?: { result: number; plot: number; missing: number[] };
}

export type SimOutput =
  | { ok: true; plots: PlotData[]; log: string; seconds: number; /** Stopped part-way: the plots hold what had been calculated. */ partial?: boolean }
  | { ok: false; message: string; log: string; cancelled?: boolean };

/** What the Plug-ins dialog asks a backend to do (core/plugins-node.ts; the desktop app's bundled CLI). */
export type PluginAction = "install" | "update" | "remove" | "add-marketplace" | "remove-marketplace";
/** A Tcl script an enabled plug-in provides, listed under Layout → Run script. */
export interface PluginScript {
  plugin: string;
  pluginName: string;
  name: string;
  rel: string;
}

/** How far a running job has got. `value` is the latest sweep value written (time, for a transient run). */
export interface JobProgress {
  seconds: number;
  plot: string | null;
  value: number | null;
}

/**
 * A binary reply as an ArrayBuffer. Tauri hands one over when its IPC goes through the custom
 * protocol; when that is blocked (a content security policy without `ipc:`), it falls back to
 * messages, where the same bytes arrive as an array of numbers.
 */
export function asArrayBuffer(reply: unknown): ArrayBuffer {
  if (reply instanceof ArrayBuffer) return reply;
  if (ArrayBuffer.isView(reply)) return new Uint8Array(reply.buffer, reply.byteOffset, reply.byteLength).slice().buffer;
  if (Array.isArray(reply)) return Uint8Array.from(reply as number[]).buffer;
  throw new Error("The desktop backend sent a reply that is not binary data. Restart Latchworks; if it happens again, reinstall it.");
}

/** Splits a binary result message (core/wire.ts) into plots. */
export function decodeResult(buffer: ArrayBuffer): SimOutput {
  const { header, columns } = decodeFrame<ResultHeader & { columns?: FrameColumn[]; files?: Record<string, string> }>(buffer);
  if (!header.ok) return header;
  // Xyce's text tables (harmonic balance, noise, Touchstone) travel as text beside the raw file (desktop backend).
  let textPlots: PlotData[] = [];
  if (header.files) {
    try {
      textPlots = xyceTextPlots(header.files).map((p) => ({ name: p.name, vars: p.variables.map((v) => ({ name: v.name, type: v.type })), points: p.points, data: p.data.map((d) => Float64Array.from(d)), ...(p.imag ? { imag: p.imag.map((d) => Float64Array.from(d)) } : {}) }));
    } catch (e) {
      return { ok: false, message: `Xyce wrote a result table Latchworks could not read: ${(e as Error).message}`, log: header.log };
    }
  }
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
  plots.push(...textPlots);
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
  /** Validates and persists a custom pdk.json on disk so it survives reload. */
  saveCustomPdk(json: string): Promise<PdkInfo>;
  /** Deletes a persisted custom PDK by id. */
  deleteCustomPdk(id: string): Promise<{ deleted: boolean }>;
  /** Lists all supported simulator engines with availability and capabilities. */
  listSimulators(): Promise<SimulatorInfo[]>;
  /** `job` names the run so `progress` and `cancel` can refer to it while it is going. */
  simulate(pdkId: string, netlist: string, job?: string, engine?: SimulatorEngine): Promise<SimOutput>;
  /** Runs live ngspice gm/ID characterization (and optional width-refinement sizing) on the backend. */
  characterizeGmid(req: CharacterizeGmidRequest): Promise<CharacterizeGmidResponse | null>;
  /** Detects native physical signoff tools (KLayout, Magic, Netgen, Yosys, OpenROAD) on PATH. */
  detectPhysicalTools(): Promise<Record<PhysicalToolName, PhysicalToolInfo>>;
  /** Runs a native physical signoff tool in an isolated temp directory. */
  runPhysicalTool(req: RunPhysicalToolRequest): Promise<RunPhysicalToolResult>;
  /**
   * Runs one sign-off job (the PDK's own deck in Magic, KLayout or Netgen) and returns the
   * programs' outputs for `readSignoffRun`. Never rejects: a missing program or missing
   * decks are reported in the result.
   */
  runSignoff(job: SignoffJob): Promise<SignoffRun>;
  /** Which EM solvers are here (FastHenry bundled with the app, openEMS when installed). */
  detectEmTools(): Promise<Record<EmTool, EmToolInfo>>;
  /**
   * Runs one EM job (core/em-job.ts) and returns the solver's outputs for `readEmRun`. Never
   * rejects; `cancel([job.job])` stops it (the result then says `cancelled`).
   */
  runEmJob(job: EmJob): Promise<EmRun>;
  /** The on-demand add-ons (core/addons.ts: openEMS, Xyce): offered, installed, and what would run. */
  addonsStatus(): Promise<AddonsReport>;
  /**
   * Downloads an add-on's pinned archive, checks its SHA-256 and size, and installs it; `archive`
   * installs a local build while the pin is unpublished. Never rejects.
   */
  installAddon(id: string, archive?: string): Promise<AddonResult>;
  removeAddon(id: string): Promise<AddonResult>;
  /** Plug-ins on this computer and the marketplaces' (core/plugins.ts); `refresh` fetches the marketplaces first. */
  pluginsStatus(refresh: boolean): Promise<PluginsReport>;
  /** Installs, updates or removes a plug-in, or adds or removes a marketplace. Never rejects. */
  pluginAction(action: PluginAction, arg: string, marketplace?: string): Promise<PluginResult[]>;
  /** The Tcl scripts enabled plug-ins provide (Layout → Run script). */
  pluginScripts(): Promise<PluginScript[]>;
  readPluginScript(plugin: string, rel: string): Promise<string>;
  /** A foundry cell's GDS file (under `cells/` in the PDK's installed tech folder), for export. */
  readPdkCellFile(pdkId: string, file: string): Promise<Uint8Array>;
  /**
   * Foundry PCell cells (core/pcell-node.ts `pcellsForApp`): the project's `pcells/` read first, then
   * each requested cell drawn or read from this computer's cache, and each named file. Rejects where
   * the backend cannot run them (the desktop app, for now).
   */
  pcells(pdkId: string, o: { dir?: string | null; requests?: { device: string; params: Record<string, number> }[]; files?: string[] }): Promise<PcellsForApp>;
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
  /** The run history's files in `.latchworks/runs/` of the project (model/run-history.ts). */
  listRunFiles(dir: string): Promise<string[]>;
  /** A run-history file's bytes, or null when it is not there. */
  readRunFile(dir: string, name: string): Promise<Uint8Array | null>;
  /** Writes a run-history file; null removes it. */
  writeRunFile(dir: string, name: string, bytes: Uint8Array | null): Promise<void>;
  /** Lets the user choose a file and returns its text; null when cancelled. */
  pickTextFile(title: string, startAt?: string): Promise<{ name: string; text: string } | null>;
  /** Crash-recovery snapshots of unsaved changes (model/recovery.ts), kept outside the project folders. */
  writeRecovery(key: string, text: string): Promise<void>;
  /** Every stored snapshot's text. */
  listRecovery(): Promise<string[]>;
  clearRecovery(key: string): Promise<void>;
  /** The project's `macros/<cell>/` folders with their manifests and the hash of their files as they are. */
  listMacros(dir: string): Promise<LocalMacroInfo[]>;
  /** A macro's manifest and text views; null when the project has no such macro. */
  /** A macro's manifest and text views; `includeGds` also returns its GDS (off by default, so metadata reads stay fast). */
  readMacro(dir: string, cellName: string, opts?: { includeGds?: boolean }): Promise<MacroViews | null>;
  /** Writes `macros/<cell>/` atomically; refused unless the files hash to the manifest's contentHash. Resolves to the folder. */
  writeMacro(dir: string, cellName: string, files: Record<string, MacroFileData>): Promise<string>;
  /** Writes a macro's sign-off record, `macros/<cell>/signoff.json` (merged with the old one by the caller, `mergeMacroSignoff`); refused unless it is of the folder's files. */
  writeMacroSignoff(dir: string, cellName: string, record: MacroSignoffRecord): Promise<void>;
  /** Imports a macro hardened elsewhere from a folder into `macros/<cell>/`. Never rejects. */
  importMacro(req: ImportMacroRequest): Promise<MacroImportReply>;
  /**
   * Hardens RTL onto the package's standard cells into `macros/<top>/` (the desktop app runs its
   * bundled `latchworks-mcp --harden`, the dev backend `node tools/mcp-server.ts --harden`).
   * `cancel([req.job])` stops it; the reply then has `cancelled`. Never rejects.
   */
  hardenDigital(req: HardenDigitalRequest): Promise<HardenDigitalReply>;
  /** AI agents on this computer (collab/agent-link.ts); absent where the backend cannot host them. */
  agentLink?(): AgentLinkBackend | null;
}

/** What the backend reports about agents on this computer. */
export type AgentLinkEvent =
  | { conn: number; kind: "open"; name?: string | null; project?: string | null }
  | { conn: number; kind: "text"; text: string }
  | { conn: number; kind: "bin"; data: Uint8Array }
  | { conn: number; kind: "close" };

export interface AgentLinkBackend {
  /** Agent connections and messages, and changes other programs made to the open project's folder. */
  listen(onAgent: (e: AgentLinkEvent) => void, onFolderChanged: (dir: string) => void): Promise<void>;
  /** The project folder this window has open (null on the start screen), so agents can find it. */
  project(dir: string | null): Promise<void>;
  send(conn: number, data: string | Uint8Array): void;
  close(conn: number, reason: string): void;
}

/** Error text of a save refused because another program changed the folder first. */
export const CHANGED_ON_DISK = "CHANGED_ON_DISK";

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

type RawAgentEvent = { conn: number; kind: "open" | "text" | "bin" | "close"; name?: string | null; project?: string | null; text?: string; data?: string };
const agentEvent = (e: RawAgentEvent): AgentLinkEvent =>
  e.kind === "bin" ? { conn: e.conn, kind: "bin", data: fromBase64(e.data ?? "") } : e.kind === "text" ? { conn: e.conn, kind: "text", text: e.text ?? "" } : e.kind === "open" ? { conn: e.conn, kind: "open", name: e.name, project: e.project } : { conn: e.conn, kind: "close" };

export interface Versions {
  snapshots: { name: string; at: number }[];
  /** Null when the project is not in a git repository (or git is not installed). */
  commits: { sha: string; at: string; author: string; subject: string; path: string }[] | null;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const invokeBytes = async (cmd: string, args?: Record<string, unknown>) => asArrayBuffer(await invoke<unknown>(cmd, args));
  const dialog = await import("@tauri-apps/plugin-dialog");
  const agentLink: AgentLinkBackend = {
    async listen(onAgent, onFolderChanged) {
      const { listen } = await import("@tauri-apps/api/event");
      await listen<RawAgentEvent>("agent-link", (e) => onAgent(agentEvent(e.payload)));
      await listen<{ dir: string }>("project-files-changed", (e) => onFolderChanged(e.payload.dir));
    },
    project: (dir) => invoke("agent_link_project", { dir }),
    send: (conn, data) => void invoke("agent_link_send", typeof data === "string" ? { conn, text: data } : { conn, data: toBase64(data) }).catch(() => {}),
    close: (conn, reason) => void invoke("agent_link_close", { conn, reason }).catch(() => {}),
  };
  return {
    agentLink: () => agentLink,
    listPdks: () => invoke("list_pdks"),
    saveCustomPdk: async (json) => {
      try {
        return await invoke<PdkInfo>("save_custom_pdk", { json });
      } catch (e) {
        throw new Error(`Could not persist custom PDK in this desktop build: ${(e as Error).message}`);
      }
    },
    deleteCustomPdk: async (id) => {
      try {
        return await invoke<{ deleted: boolean }>("delete_custom_pdk", { id });
      } catch (e) {
        throw new Error(`Could not delete custom PDK in this desktop build: ${(e as Error).message}`);
      }
    },
    listSimulators: async () => {
      // The bundled ngspice, plus the user's own Xyce / VACASK when on PATH (or LATCHWORKS_XYCE / LATCHWORKS_VACASK).
      const list: SimulatorInfo[] = [...DEFAULT_SIMULATORS];
      try {
        const x = await invoke<{ available: boolean; command?: string; version?: string | null }>("find_xyce");
        list.push({
          id: "xyce",
          label: SIMULATOR_META.xyce.label,
          description: SIMULATOR_META.xyce.description,
          capabilities: ENGINE_CAPABILITIES.xyce,
          available: x.available,
          ...(x.command ? { command: x.command } : {}),
          ...(x.version ? { version: x.version } : {}),
          ...(x.available ? {} : { install: "Install Xyce from https://xyce.sandia.gov/downloads/ and put Xyce on PATH (or set LATCHWORKS_XYCE to the program), then restart Latchworks." }),
        });
      } catch {
        // Desktop backend without find_xyce.
      }
      try {
        const v = await invoke<{ available: boolean; command?: string; version?: string | null }>("find_vacask");
        list.push({
          id: "vacask",
          label: SIMULATOR_META.vacask.label,
          description: SIMULATOR_META.vacask.description,
          capabilities: ENGINE_CAPABILITIES.vacask,
          available: v.available,
          ...(v.command ? { command: v.command } : {}),
          ...(v.version ? { version: v.version } : {}),
          ...(v.available ? {} : { install: "Install VACASK from https://codeberg.org/arpadbuermen/VACASK and put vacask on PATH (or set LATCHWORKS_VACASK to the program), then restart Latchworks." }),
        });
      } catch {
        // Desktop backend without find_vacask.
      }
      return list;
    },
    simulate: async (pdkId, netlist, job, engine) => {
      if (engine === "xyce") {
        // Rewritten here for Xyce, one run per analysis (Xyce runs one), its results under
        // ngspice's names (core/simulator-xyce.ts); the desktop backend runs the user's Xyce on each.
        const warnings = new Set<string>();
        const plots: PlotData[] = [];
        const logs: string[] = [];
        let seconds = 0;
        for (const piece of xyceAnalysisNetlists(netlist)) {
          const adapted = adaptForXyce(piece);
          adapted.warnings.forEach((w) => warnings.add(w));
          const out = decodeResult(await invokeBytes("simulate", { pdkId, netlist: adapted.netlist, job: job ?? null, engine }));
          const notes = warnings.size ? `Warnings (xyce):\n${[...warnings].join("\n")}\n\n` : "";
          if (!out.ok) return { ...out, log: notes + [...logs, out.log].join("\n") };
          logs.push(out.log);
          const ignored = xyceIgnoredParameters(out.log);
          if (ignored) warnings.add(ignored);
          seconds += out.seconds ?? 0;
          plots.push(
            ...normalizeXycePlots(out.plots, xyceAnalysisOf(piece), (p) => p.vars, (p, name, vars, data) =>
              data === p.data ? { ...p, name, vars } : { name, vars, points: data[0]?.length ?? 0, data },
            ),
          );
        }
        const notes = warnings.size ? `Warnings (xyce):\n${[...warnings].join("\n")}\n\n` : "";
        return { ok: true, plots, log: notes + logs.join("\n"), seconds };
      }
      if (engine === "vacask") {
        // Rewritten here for VACASK; fall back gracefully if this desktop build lacks VACASK support.
        const adapted = adaptForVacask(netlist);
        try {
          const out = decodeResult(await invokeBytes("simulate", { pdkId, netlist: adapted.netlist, job: job ?? null, engine }));
          const notes = adapted.warnings.length ? `Warnings (vacask):\n${adapted.warnings.join("\n")}\n\n` : "";
          if (!out.ok) return { ...out, log: notes + out.log };
          // VACASK's names and units as ngspice writes them (core/simulator-vacask.ts).
          const plots = normalizeVacaskPlots(out.plots, vacaskAnalyses(adapted.netlist), (p) => p.vars, (p, name, vars, data) =>
            data === p.data ? { ...p, name, vars } : { name, vars, points: data[0]?.length ?? 0, data },
          );
          return { ...out, plots, log: notes + out.log };
        } catch (e) {
          return {
            ok: false,
            message: `This desktop build could not run vacask (${(e as Error).message ?? e}). Choose ngspice or Xyce under Simulate → Analyses → Advanced → Engine, or run Latchworks in the browser (npm run backend) or the CLI with --engine vacask.`,
            log: "",
          };
        }
      }
      if (engine && engine !== "ngspice") {
        return { ok: false, message: `Unknown simulator "${engine}". Choose ngspice, Xyce or VACASK under Simulate → Analyses → Advanced → Engine.`, log: "" };
      }
      return decodeResult(await invokeBytes("simulate", { pdkId, netlist, job: job ?? null }));
    },
    characterizeGmid: async (req) => {
      try {
        return await invoke<CharacterizeGmidResponse>("characterize_gmid", { req });
      } catch {
        return null;
      }
    },
    detectPhysicalTools: async () => {
      try {
        return { ...UNAVAILABLE_PHYSICAL_TOOLS, ...(await invoke<Partial<Record<PhysicalToolName, PhysicalToolInfo>>>("detect_physical_tools")) };
      } catch {
        return { ...UNAVAILABLE_PHYSICAL_TOOLS };
      }
    },
    runPhysicalTool: async (req) => {
      try {
        return await invoke<RunPhysicalToolResult>("run_physical_tool", { req });
      } catch (e) {
        return {
          ok: false,
          tool: req.tool,
          available: false,
          findings: [],
          log: `Native physical tool execution is not available in this desktop build (${(e as Error).message}).`,
        };
      }
    },
    runSignoff: async (job) => {
      try {
        return await invoke<SignoffRun>("run_signoff", { job });
      } catch (e) {
        return { steps: [{ tool: job.steps[0]?.tool ?? "magic", code: null, stdout: "", stderr: String((e as Error)?.message ?? e) }], outputs: {} };
      }
    },
    detectEmTools: () => invoke("detect_em_tools"),
    addonsStatus: () => invoke<AddonsReport>("addons_status"),
    installAddon: async (id, archive) => {
      try {
        return await invoke<AddonResult>("addons_install", { id, archive: archive ?? null });
      } catch (e) {
        return { ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." };
      }
    },
    removeAddon: async (id) => {
      try {
        return await invoke<AddonResult>("addons_remove", { id });
      } catch (e) {
        return { ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." };
      }
    },
    pluginsStatus: (refresh) => invoke<PluginsReport>("plugins_status", { refresh }),
    pluginAction: async (action, arg, marketplace) => {
      try {
        return await invoke<PluginResult[]>("plugins_action", { action, arg, marketplace: marketplace ?? null });
      } catch (e) {
        return [{ ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." }];
      }
    },
    pluginScripts: () => invoke<PluginScript[]>("plugin_scripts"),
    readPluginScript: (plugin, rel) => invoke<string>("read_plugin_script", { plugin, rel }),
    runEmJob: async (job) => {
      try {
        return await invoke<EmRun>("run_em_job", { job });
      } catch (e) {
        return { steps: [{ tool: job.steps[0]?.tool ?? "fasthenry", code: null, stdout: "", stderr: String((e as Error)?.message ?? e) }], outputs: {} };
      }
    },
    readPdkCellFile: async (pdkId, file) => new Uint8Array(await invokeBytes("read_pdk_cell_file", { pdkId, file })),
    // Not in the desktop backend yet: it would run the bundled latchworks-mcp as it hardens (docs/ecosystem-plan.md, C3).
    pcells: async () => {
      throw new Error(PCELLS_NOT_IN_DESKTOP);
    },
    columns: async (plot, vars) => withColumns(plot, await invokeBytes("result_columns", { result: plot.pending!.result, plot: plot.pending!.plot, vars })),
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
    writeRecovery: (key, text) => invoke("write_recovery", { key, text }),
    listRecovery: () => invoke("list_recovery"),
    clearRecovery: (key) => invoke("clear_recovery", { key }),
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
    listRunFiles: (dir) => invoke("list_run_files", { dir }),
    readRunFile: async (dir, name) => {
      const bytes = new Uint8Array(await invokeBytes("read_run_file", { dir, name }));
      return bytes.length ? bytes : null;
    },
    // The values go as the request's raw body, not as JSON numbers; the folder and name as headers.
    writeRunFile: async (dir, name, bytes) => {
      if (!bytes) return invoke("remove_run_file", { dir, name });
      await invoke("write_run_file", bytes, { headers: { "x-dir": encodeURIComponent(dir), "x-name": name } });
    },
    listMacros: (dir) => invoke<LocalMacroInfo[]>("list_macros", { projectDir: dir }),
    readMacro: (dir, cellName, opts) => invoke<MacroViews | null>("read_macro", { projectDir: dir, cellName, includeGds: opts?.includeGds === true }),
    writeMacro: (dir, cellName, files) => invoke<string>("write_macro", { projectDir: dir, cellName, files }),
    writeMacroSignoff: async (dir, cellName, record) => void (await invoke<string>("write_macro_signoff", { projectDir: dir, cellName, record })),
    // The Node flow does not run in the window: the folder is read by Rust, checked by
    // core/digital-macro.ts here, and written by write_macro.
    importMacro: async (req) => {
      try {
        const pdk = ((await invoke<PdkInfo[]>("list_pdks")) ?? []).find((p) => p.pdk.id === req.pdkId)?.pdk ?? null;
        const source = await invoke<Record<string, MacroFileData>>("read_macro_source", { dir: req.source });
        const { reply, write } = importMacroFromSource(source, pdk, { pdkId: req.pdkId, ...(req.cell ? { cell: req.cell } : {}), ...(req.parentGroundNet ? { parentGroundNet: req.parentGroundNet } : {}) });
        if (!reply.ok || !write) return reply;
        return { ...reply, saved: await invoke<string>("write_macro", { projectDir: req.dir, cellName: reply.manifest.cellName, files: write }) };
      } catch (e) {
        return { ok: false, error: String((e as Error)?.message ?? e), fix: "Pick the folder holding the macro's GDS, LEF, CDL and Liberty, then import again." };
      }
    },
    // The bundled MCP server executable hardens (`latchworks-mcp --harden`, macros.rs); `cancel([req.job])` kills it.
    hardenDigital: async ({ dir, job, ...rest }) => {
      try {
        return await invoke<HardenDigitalReply>("harden_digital", { req: { ...rest, projectDir: dir }, job: job ?? null });
      } catch (e) {
        return { ok: false, step: "backend", error: String((e as Error)?.message ?? e), fix: "Harden again; if it keeps failing, reinstall Latchworks." };
      }
    },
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
  // The dev backend (tools/dev-backend.ts) hosts agents like the desktop app, with its events
  // on a server-sent event stream. Messages go out one at a time, in order.
  let outbox = Promise.resolve();
  const post = (method: string, args: unknown) => void (outbox = outbox.then(() => call(method, args)).catch(() => {}));
  const agentLink: AgentLinkBackend = {
    async listen(onAgent, onFolderChanged) {
      if (typeof EventSource === "undefined") return;
      const events = new EventSource("/api/agentEvents");
      events.addEventListener("agent-link", (e) => onAgent(agentEvent(JSON.parse((e as MessageEvent).data))));
      events.addEventListener("project-files-changed", (e) => onFolderChanged(JSON.parse((e as MessageEvent).data).dir));
    },
    project: (dir) => call("agentLinkProject", { dir }),
    send: (conn, data) => post("agentLinkSend", typeof data === "string" ? { conn, text: data } : { conn, data: toBase64(data) }),
    close: (conn, reason) => post("agentLinkClose", { conn, reason }),
  };
  const binary = async (method: string, args: unknown) => {
    const res = await fetch(`/api/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(await res.text());
    return res.arrayBuffer();
  };
  return {
    agentLink: () => agentLink,
    listPdks: () => call("listPdks", {}),
    saveCustomPdk: (json) => call("saveCustomPdk", { json }),
    deleteCustomPdk: (id) => call("deleteCustomPdk", { id }),
    listSimulators: () => call("listSimulators", {}),
    simulate: async (pdkId, netlist, job, engine) => decodeResult(await binary("simulate", { pdkId, netlist, job, ...(engine ? { engine } : {}) })),
    characterizeGmid: (req) => call("characterizeGmid", req),
    detectPhysicalTools: () => call("detectPhysicalTools", {}),
    runPhysicalTool: (req) => call("runPhysicalTool", req),
    runSignoff: async (job) => {
      try {
        return (await call("runSignoff", { job })) as SignoffRun;
      } catch (e) {
        return { steps: [{ tool: job.steps[0]?.tool ?? "magic", code: null, stdout: "", stderr: String((e as Error)?.message ?? e) }], outputs: {} };
      }
    },
    detectEmTools: () => call("detectEmTools", {}) as Promise<Record<EmTool, EmToolInfo>>,
    addonsStatus: () => call("addonsStatus", {}) as Promise<AddonsReport>,
    installAddon: async (id, archive) => {
      try {
        return (await call("installAddon", { id, archive })) as AddonResult;
      } catch (e) {
        return { ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." };
      }
    },
    removeAddon: async (id) => {
      try {
        return (await call("removeAddon", { id })) as AddonResult;
      } catch (e) {
        return { ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." };
      }
    },
    pluginsStatus: (refresh) => call("pluginsStatus", { refresh }) as Promise<PluginsReport>,
    pluginAction: async (action, arg, marketplace) => {
      try {
        return (await call("pluginAction", { action, arg, marketplace })) as PluginResult[];
      } catch (e) {
        return [{ ok: false, message: String((e as Error)?.message ?? e), fix: "Try again." }];
      }
    },
    pluginScripts: () => call("pluginScripts", {}) as Promise<PluginScript[]>,
    readPluginScript: (plugin, rel) => call("readPluginScript", { plugin, rel }) as Promise<string>,
    runEmJob: async (job) => {
      try {
        return (await call("runEmJob", { job })) as EmRun;
      } catch (e) {
        return { steps: [{ tool: job.steps[0]?.tool ?? "fasthenry", code: null, stdout: "", stderr: String((e as Error)?.message ?? e) }], outputs: {} };
      }
    },
    readPdkCellFile: async (pdkId, file) => new Uint8Array(await binary("readPdkCellFile", { pdkId, file })),
    pcells: (pdkId, o) => call("pcells", { pdkId, dir: o.dir ?? null, requests: o.requests ?? [], files: o.files ?? [] }) as Promise<PcellsForApp>,
    columns: async (plot, vars) => withColumns(plot, await binary("columns", { result: plot.pending!.result, plot: plot.pending!.plot, vars })),
    release: (results) => call("release", { results }),
    cancel: (jobs) => call("cancel", { jobs }),
    progress: (job) => call("progress", { job }),
    defaultProjectsDir: () => call("defaultProjectsDir", {}),
    // Loaded on demand: the picker pulls in zustand, which the headless test runs don't install.
    pickFolder: async (title, startAt) => (await import("./ui/folder-picker.ts")).requestFolder(title, startAt),
    readProject: (dir) => call("readProject", { dir }),
    writeProject: (dir, files) => call("writeProject", { dir, files }),
    writeRecovery: (key, text) => call("writeRecovery", { key, text }),
    listRecovery: () => call("listRecovery", {}),
    clearRecovery: (key) => call("clearRecovery", { key }),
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
    listRunFiles: (dir) => call("listRunFiles", { dir }),
    readRunFile: async (dir, name) => {
      const bytes = new Uint8Array(await binary("readRunFile", { dir, name }));
      return bytes.length ? bytes : null;
    },
    writeRunFile: async (dir, name, bytes) => {
      await call("writeRunFile", { dir, name, data: bytes ? toBase64(bytes) : null });
    },
    listMacros: (dir) => call("listMacros", { dir }) as Promise<LocalMacroInfo[]>,
    readMacro: (dir, cellName, opts) => call("readMacro", { dir, cellName, includeGds: opts?.includeGds === true }) as Promise<MacroViews | null>,
    writeMacro: async (dir, cellName, files) => ((await call("writeMacro", { dir, cellName, files })) as { dir: string }).dir,
    writeMacroSignoff: async (dir, cellName, record) => void (await call("writeMacroSignoff", { dir, cellName, record })),
    importMacro: async (req) => {
      try {
        return (await call("importMacro", req)) as MacroImportReply;
      } catch (e) {
        return { ok: false, error: String((e as Error)?.message ?? e), fix: "Pick the folder holding the macro's GDS, LEF, CDL and Liberty, then import again." };
      }
    },
    hardenDigital: async (req) => {
      try {
        return (await call("hardenDigital", req)) as HardenDigitalReply;
      } catch (e) {
        return { ok: false, step: "backend", error: String((e as Error)?.message ?? e), fix: "Start the dev backend (cd app && npm run backend), then harden again." };
      }
    },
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


/**
 * The Latchworks checkout the dev backend runs from, so the browser build can fill in where
 * tools/mcp-server.ts lives. Null in the desktop app or when no dev backend answers.
 */
export async function devCheckoutPath(): Promise<string | null> {
  if (isTauri) return null;
  try {
    const res = await fetch("/api/checkoutPath", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    if (!res.ok) return null;
    const path: unknown = await res.json();
    return typeof path === "string" && path ? path : null;
  } catch {
    return null;
  }
}

/**
 * Starts (or reuses) a relay on this computer that others on its network can reach, and
 * returns its address, e.g. ws://192.168.1.20:5245. It stops when the app does.
 */
export async function hostLocalRelay(): Promise<string> {
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke<string>("host_relay");
  }
  const res = await fetch("/api/hostRelay", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/**
 * The program AI agent configs start as `<path> mcp ...` to reach the MCP server shipped with
 * the desktop app: the app itself, or the AppImage file when it runs from one. Null in a plain
 * browser or a build without the server, where it runs from the checkout with Node instead.
 */
export async function bundledMcpServer(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return plainLauncherPath(await invoke<string>("mcp_launcher")) || null;
  } catch {
    return null;
  }
}

/**
 * The project folder the desktop app was started with (`latchworks <folder>`, or a project.json
 * opened with it), handed out once. Null in a browser or when none was given.
 */
export async function takeLaunchProject(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return (await invoke<string | null>("take_launch_project")) ?? null;
}

/**
 * The bytes of a file dropped on the desktop window (a GDS/OASIS or xschem file); null in a
 * browser, where drops come as File objects instead.
 */
export async function readDroppedFile(path: string): Promise<Uint8Array | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const data = await invoke<ArrayBuffer | number[]>("read_dropped_file", { path });
  return data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
}

// ---------- project windows ----------

export interface ProjectWindowOptions {
  dir: string;
  title?: string;
  /** Where the window goes (screen px, its top-left corner near the drop point). */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

/** The query parameter a window is told which project to open with (`index.html?project=<folder>`). */
export const PROJECT_PARAM = "project";

/** `base` (a page URL) asking for the project in `dir`; other query parameters and the hash are dropped. */
export function projectWindowUrl(base: string, dir: string): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set(PROJECT_PARAM, dir);
  return u.toString();
}

/** The project folder a window's URL asks for (`?project=`), or null. */
export function projectFromUrl(search: string): string | null {
  try {
    const dir = new URLSearchParams(search).get(PROJECT_PARAM);
    return dir && dir.trim() ? dir : null;
  } catch {
    return null;
  }
}

/**
 * Opens a project in a window of its own, a peer of this one: in the desktop app a new app
 * window (`open_project_window`), in a browser a new browser window on the same page. False when
 * it could not be opened (a pop-up blocker).
 */
export async function openProjectWindow(opts: ProjectWindowOptions): Promise<boolean> {
  const width = Math.round(opts.width ?? (typeof window !== "undefined" ? Math.max(980, window.outerWidth) : 1360));
  const height = Math.round(opts.height ?? (typeof window !== "undefined" ? Math.max(640, window.outerHeight) : 860));
  // The drop point is where the pointer let go: the window's title bar goes under it.
  const x = Number.isFinite(opts.x) ? Math.round((opts.x as number) - Math.min(200, width / 4)) : undefined;
  const y = Number.isFinite(opts.y) ? Math.round((opts.y as number) - 16) : undefined;
  if (isTauri) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_project_window", { dir: opts.dir, title: opts.title ?? null, x: x ?? null, y: y ?? null, width, height });
    return true;
  }
  if (typeof window === "undefined") return false;
  const pos = x !== undefined && y !== undefined ? `,left=${x},top=${y}` : "";
  const name = `lw-project-${Math.random().toString(36).slice(2, 10)}`;
  const child = window.open(projectWindowUrl(window.location.href, opts.dir), name, `popup=yes,resizable=yes,width=${width},height=${height}${pos}`);
  return !!child;
}

/** The desktop app's windows that show projects (labels), for handing a tab to another window. */
export async function listProjectWindows(): Promise<string[]> {
  if (!isTauri) return [];
  const { invoke } = await import("@tauri-apps/api/core");
  return (await invoke<string[]>("list_project_windows")) ?? [];
}

/** Brings one of the desktop app's windows to the front. */
export async function focusProjectWindow(label: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("focus_project_window", { label });
}

/** True when running inside the Tauri desktop app rather than a plain browser. */
export const isDesktopApp = isTauri;

/** Claims the native label of the pop-out window just opened via `window.open` (desktop app only). */
export async function claimPopoutWindow(): Promise<string | null> {
  if (!isTauri) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return (await invoke<string | null>("claim_popout_window")) ?? null;
}

/** Closes a native pop-out window owned by this window (desktop app only). */
export async function closeNativePopoutWindow(label: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("close_popout_window", { label });
}
