// Latchworks headless CLI, for CI and automation:
//
//   node tools/cli.ts new     <projectDir> --pdk <pdkId> [--name n]
//   node tools/cli.ts check   <projectDir> [--cell name] [--json]
//   node tools/cli.ts sim     <projectDir> [--cell name] [--corner id] [--engine ngspice|xyce|vacask] [--post-layout [--pex distributed|lumped|magic]] [--raw dir] [--json]
//   node tools/cli.ts verify  <projectDir> [--cell name] [--testbench name] [--engine ngspice|xyce|vacask] [--json]
//   node tools/cli.ts signoff <projectDir> [--cell name] [--check drc-magic|drc-klayout|lvs-netgen|lvs-klayout|antenna-magic|antenna-klayout|density-klayout,...] [--fill] [--die µm] [--timeout minutes] [--no-cache] [--json]
//   node tools/cli.ts signoff <projectDir> --macro name [--check id,...] [--timeout minutes] [--no-cache] [--json]
//   node tools/cli.ts density <projectDir> [--cell name] [--die µm] [--fill [--save]] [--out dir] [--json]
//   node tools/cli.ts export  <projectDir> --format spice|xschem|cace|gds|oasis|lef|lib|lyp|librelane|tapeout --out <dir> [--cell name] [--shuttle id] [--unpack] [--signoff [--timeout minutes] [--no-cache]] [--top name] [--title t] [--author a] [--description d] [--uses pin=what,...] [--clock MHz] [--util 0.5] [--die WxH]
//   node tools/cli.ts migrate <projectDir> --to <pdkId> --out <dir> [--no-scale-voltages] [--keep-widths]
//   node tools/cli.ts import-gds <file.gds|file.oas> --pdk <pdkId> [--cell name] [--map 81/4=MET2,...] [--json]
//   node tools/cli.ts padring <projectDir> [--cell name] [--pads S:analog:in,E:vdd,...] [--die WxH] [--supply net] [--ground net] [--no-seal] [--check id,...] [--no-cache] [--out dir] [--save | --remove] [--json]
//   node tools/cli.ts harness <projectDir> [--cell name] [--harness id] [--pins ua[0]=in,...] [--power VPWR=vdd,VGND=0] [--check id,...] [--no-cache] [--out dir] [--save | --remove] [--json]
//   node tools/cli.ts route   <projectDir> [--cell name] [--nets a,b,...] [--layers MET2,MET3,...] [--save] [--json]
//   node tools/cli.ts place   <projectDir> [--cell parent] (--child name [--at x,y] [--id name] [--rot 0|90|180|270] [--mirror] [--nets a=b,...] | --id name --array RxC [--pitch x,y] [--nets a=b{i},...] [--names pattern] | --delete name) [--save] [--json]
//   node tools/cli.ts diff-layout <projectBefore> <projectAfter> [--cell name] [--include-fill] [--svg out.svg] [--json]
//   node tools/cli.ts addons  [list|status|install <id>|remove <id>] [--archive file.tar.gz] [--json]
//   node tools/cli.ts em      <projectDir> [--cell name] [--solver openems|palace|fasthenry|rlc] [--fstart GHz] [--fstop GHz] [--points n] [--out dir] [--export-only] [--no-substrate-c] [--insert cell [--model physical|sparam] [--connect pin=net,...]] [--json]
//   node tools/cli.ts rf      <projectDir> [--cell name] [--kind inductor|transformer|line|momcap] [--turns n] [--inner µm] [--width µm] [--spacing µm] [--topology t] [--pgs] [--guard-ring] [--line cpw|microstrip] [--length µm] [--gap µm] [--via-fence] [--bend] [--fingers n] [--freq GHz] | --probe-frame [--signals-w a,b] [--signals-e c] [--ground net] [--save] [--json]
//   node tools/cli.ts script  <file.tcl> [--project dir] [--cell name] [--pdk id] [--save] [--json]
//   node tools/cli.ts import-macro <projectDir> (--dir <macroDir> | --librelane <runDir>) [--cell name] [--ground net] [--save] [--json]
//   node tools/cli.ts harden  <projectDir> [--verilog file.v] [--top name] [--sdc file.sdc] [--clock MHz] [--util 0.55] [--max-layer MET4] [--no-eco]
//                             [--isolate-ground [--dnwell-tie net] [--ground net]] [--xspice] [--sdf] [--out dir] [--save] [--json]
//   node tools/cli.ts view    <projectDir> --cell name [--add spice|extracted|behavioral [--from file] [--id id] [--name n] [--subckt s] | --macro name | --delete id] [--json]
//   node tools/cli.ts pins    <projectDir> [--freeze | --clear] [--json]
//   node tools/cli.ts pcells  <projectDir> [--json]
//   node tools/cli.ts pdk check <pdkId | packageDir> [--json]
//   node tools/cli.ts pdk import <packageDir> [--lyt file.lyt] [--lyp file.lyp] [--map file.map] [--symbols dir] [--models dir] [--id id] [--name n] [--supply V] [--force] [--json]
//   node tools/cli.ts plugins [list|add-marketplace <url|dir>|remove-marketplace <name>|install <id>|update [id]|remove <id>] [--marketplace name] [--offline] [--json]
//   node tools/cli.ts plugin check <pluginDir> [--json]
//   node tools/cli.ts plugin test <pluginDir> [--devices a,b] [--no-sim] [--json]
//
// Exit codes: 0 success, 1 a check, spec or simulation failed, 2 bad usage or setup.

import { describeSimFailure, simLogExcerpt } from "./sim-failure.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { ADDONS, ADDONS_RELEASE, formatAddonStatus, formatBytes } from "../core/addons.ts";
import { addonsDir, installAddon, listAddons, removeAddon } from "../core/addons-node.ts";
import { addMarketplace, installPlugin, isFolder, missingPdk, pluginsReport, removeMarketplace, removePlugin, updatePlugins } from "../core/plugins-node.ts";
import { checkPlugin } from "../core/plugin-check-node.ts";
import { formatInstalledPlugin, type PluginResult } from "../core/plugins.ts";
import { defaultShuttle } from "../core/digital-flow.ts";
import { hbAmplitude, hbThd } from "../core/harmonic-balance.ts";
import { arrayRef, defaultRefPitch, placeMacro, placementBeside, placeSubcell, removeRef } from "../core/layout-hierarchy.ts";
import { addSupplyPins, dieSizeProblem, layoutExtentProblem, MAX_DIE_UM, routeOpenNets, diffLayouts, exportGds, exportOasis, extractLayout, flattenLayout, formatCapDelta, formatResDelta, generateLayoutFromCell, layoutDiffJson, renderLayoutDiffSvg, runDrc, runLvs, supplyNets, type LayerName, type LayoutCell } from "../core/layout.ts";
import { importGds, type GdsImport } from "../core/gds-import.ts";
import { checkPdkPackage, pdkJsonOf } from "../core/pdk-check-node.ts";
import { PdkImportError, runPdkImport } from "../core/pdk-import-node.ts";
import { densityReport, densityScopeNote, dieAround } from "../core/density.ts";
import { addFill } from "../core/fill.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty } from "../core/macro-char.ts";
import { acMeasures, bode, stbMeasures } from "../core/measure.ts";
import { buildNetlist } from "../core/netlist.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt, observedNets } from "../core/pex.ts";
import { runNetlist } from "../core/ngspice.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { listPdkIds, loadPdk, readTechFile, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { pcellsReport, readProjectPcells, writeProjectPcells } from "../core/pcell-node.ts";
import { PCELL_DIR } from "../core/pcell.ts";
import { emToolLaunch, runEmJob, runSignoffJob, runSignoffJobs } from "../core/physical-tools.ts";
import { calibrateRfToFastHenry, EM_TOOL_INFO, emReportJson, readEmRun } from "../core/em-job.ts";
import { buildRfCell, emModelIntoCell, rfModelIntoProject, rfRequestFromArgs } from "../core/rf-cell.ts";
import { parseQuantity, patchProject, type PatchOp } from "../core/agent-ops.ts";
import { generateRfProbeFrame } from "../core/pad-ring-rf.ts";
import { readPoleZero } from "../core/pole-zero.ts";
import { buildMagicPexJob, buildSignoffJob, buildSignoffJobs, magicPexUnavailableReason, readMagicPexRun, readSignoffRun, signoffCellName, signoffChecks, signoffCoverageNote, signoffFindingLine, type SignoffJob, type SignoffReport } from "../core/signoff.ts";
import { writeRaw, type Plot } from "../core/rawfile.ts";
import { runOnEngine, SIMULATOR_ENGINES, type SimulatorEngine } from "../core/simulators.ts";
import type { Circuit, StabilityNetlists } from "../core/netlist.ts";
import { tianLoopGain } from "../core/stability.ts";
import { buildTapeoutBundle, cellPinDirections } from "../core/tapeout.ts";
import { buildEmJob, EM_SOLVERS, parseFastHenryImpedance, type EmCellModel, type EmSolver } from "../core/em-extract.ts";
import { extractRfParasitics, type RfParasitics } from "../core/pex-rf.ts";
import { chipFinishing, generatePadRing, PAD_SIDES, removePadRing, suggestPads, type PadRequest, type PadSide } from "../core/pad-ring.ts";
import { harnessCore, harnessesOf, harnessNote, placeInHarness, suggestHarnessConnections } from "../core/harness.ts";
import { coreForWrapper, layoutCore, wrapperName, wrapsCore } from "../core/layout-core.ts";
import { harnessSubmissionProblems, pinUsesProblem } from "../core/harness-submission.ts";
import { emptyCell, runMagicScript } from "../core/tcl-magic.ts";
import { hardenRtl, importLibrelaneRun, importMacroFolder, stdCellsMissing } from "../core/digital-harden-node.ts";
import { klayoutLayerProperties } from "../core/klayout-lyp.ts";
import { librelaneCommand, librelaneDesign } from "../core/librelane.ts";
import { macroModelView, projectMacroCells, projectMacroPrechecks, provideMacroFiles, writeMacroDir } from "../core/digital-macro-node.ts";
import { signoffMacro } from "./macro-signoff.ts";
import { VIEW_KIND_LABEL, defaultCellView, spicePorts, verilogPorts } from "../core/model/cell-views.ts";
import type { MacroFiles, MacroManifest } from "../core/digital-macro.ts";
import { TclError, type TclFs } from "../core/tcl.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { runChecks, undrivenInputsNote, type Issue } from "../core/model/checks.ts";
import { baseSubcktName, benchSources, layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import { blockViewRows, configuredForRun, isEmptyViewConfig } from "../core/model/view-config.ts";
import { readProjectFiles, toFiles } from "../app/src/model/files.ts";
import { migrationNotice, NewerFormatError } from "../core/model/project-format.ts";
import { describeVersions, frozenPins, pinProblems, type PinProblem, type RunVersions } from "../core/version-pins.ts";
import { runningVersions, signoffVersions, simulationVersions } from "../core/versions-node.ts";
import { projectHardenInput, RTL_DIR } from "../app/src/model/digital-files.ts";
import { pruneStaleRtl, rtlFolderFiles } from "./rtl-folder.ts";
import { plotKind } from "../app/src/model/results.ts";
import { icKickWarning, phaseNoiseOfRun, planRuns, type PlannedRun } from "../app/src/model/run.ts";
import { loadPullOfPlots, loadPullSummary, phaseNoiseSummary } from "../app/src/model/rf-results.ts";
import type { TransientPhaseNoise } from "../core/rf-phase-noise.ts";
import { caceTemplateName, contextOf, finishRun, formatValue, keepsSweepPlots, measureAll, passes, pendingRun, planMatrix, sourcesOf, summarise, sweepWideSpecs, toCaceYaml, unitOf, type Measured, type RunResult } from "../app/src/model/specs.ts";
import { cellPerTestbench, listTestbenches } from "../app/src/model/testbenches.ts";
import type { Env } from "../core/model/symbols.ts";
import { defaultSim, uid, type Cell, type Project } from "../core/model/types.ts";
import { exportXschem, xschemLeftOut } from "../core/model/xschem.ts";
import { importXschemInto, readXschemFiles, type XschemImportResult } from "./xschem-import.ts";

// ---------- project folders ----------

/** Reads a project folder (project.json and the cell files it lists). */
export function readProjectDir(dir: string): Project {
  const root = resolve(dir);
  const index = join(root, "project.json");
  if (!existsSync(index)) throw new UsageError(`No Latchworks project in ${dir} (no project.json). Start one with the CLI command: new ${dir} --pdk <id>`);
  const realRoot = realpathSync(root);
  const files: Record<string, string> = { "project.json": readFileSync(index, "utf8") };
  const listed = JSON.parse(files["project.json"]) as { cells?: { file: string }[] };
  for (const c of listed.cells ?? []) {
    if (typeof c?.file !== "string" || !c.file || c.file.includes("\0") || isAbsolute(c.file)) {
      throw new UsageError(`Refusing unsafe cell file path in project.json: ${String(c?.file ?? "")}`);
    }
    const f = resolve(root, c.file);
    const rel = relative(root, f);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new UsageError(`Refusing to read cell file outside project directory: ${c.file}`);
    }
    if (existsSync(f)) {
      const realFile = realpathSync(f);
      const realRel = relative(realRoot, realFile);
      if (!realRel || realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
        throw new UsageError(`Refusing to read cell file outside project directory: ${c.file}`);
      }
      files[c.file] = readFileSync(f, "utf8");
    }
  }
  // The digital workspace's RTL and constraints (rtl/<name>, app/src/model/digital-files.ts).
  for (const [name, path] of rtlFolderFiles(root)) files[`${RTL_DIR}/${name}`] = readFileSync(path, "utf8");
  let read: ReturnType<typeof readProjectFiles>;
  try {
    read = readProjectFiles(files);
  } catch (e) {
    // A project from a newer Latchworks is a setup problem (exit 2), said with the version it needs.
    if (e instanceof NewerFormatError) throw new UsageError(e.message);
    throw e;
  }
  // An older format read in: the first save of this folder keeps the old files (core/model/project-format.ts).
  if (read.backup && read.migration) pendingBackups.set(root, { files: read.backup, from: read.migration.from });
  else pendingBackups.delete(root);
  // The cells foundry PCells drew for it (pcells/): it opens, checks and signs off without Python.
  if (existsSync(join(root, PCELL_DIR))) {
    let pdk: LoadedPdk | null = null;
    try {
      pdk = loadPdk(read.project.pdk.id);
    } catch {
      // A missing package is said by the command that needs it.
    }
    for (const n of pdk ? readProjectPcells(root, pdk) : []) {
      if (pcellNoticesSaid.has(`${root}\n${n}`)) continue;
      pcellNoticesSaid.add(`${root}\n${n}`);
      saveNotices.push(n);
    }
  }
  return read.project;
}

/** The notes on a project's PCell cells already passed on (each once per folder). */
const pcellNoticesSaid = new Set<string>();

/** Folders read in an older format and not saved since: the backup their first save writes. */
const pendingBackups = new Map<string, { files: Record<string, string>; from: number }>();
/** What saves said that the caller has not passed on yet (the backup of a migrated project). */
const saveNotices: string[] = [];

/** The notices of the saves since the last call (once each): the CLI prints them, the MCP server adds them to its reply. */
export function takeSaveNotices(): string[] {
  return saveNotices.splice(0);
}

export function writeProjectDir(dir: string, project: Project, opts: { prune?: boolean } = {}): string[] {
  // The first save of a folder read in an older format keeps its old files first, then says so once.
  const pending = pendingBackups.get(resolve(dir));
  if (pending) {
    for (const [name, text] of Object.entries(pending.files)) {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    pendingBackups.delete(resolve(dir));
    saveNotices.push(migrationNotice(pending.from));
  }
  const files = toFiles(project);
  // Each cell a foundry PCell drew for a saved layout is kept beside it (pcells/<device>-<key>.gds and .json),
  // before the cell files that place it.
  const pcells = writeProjectPcells(dir, project.pdk.id, project.cells.flatMap((c) => (c.layout ? [c.layout] : [])));
  // project.json last: a cell file that cannot be written leaves the folder as it was, not listing a file it lacks.
  for (const [name, text] of Object.entries(files).sort(([a], [b]) => Number(a === "project.json") - Number(b === "project.json"))) {
    const path = join(dir, name);
    // Unchanged files are left alone, so their times stay put and watchers see only real edits.
    if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  // A deleted or renamed RTL file goes from rtl/, as the app's save does.
  if (opts.prune !== false) pruneStaleRtl(dir, files);
  return [...Object.keys(files), ...pcells.flatMap((f) => [f, f.replace(/\.gds$/, ".json")])];
}

class UsageError extends Error {}

// ---------- running headless ----------

const toPlotData = (p: Plot): PlotData => ({ name: p.name, vars: p.variables, points: p.points, data: p.data, ...(p.imag ? { imag: p.imag } : {}) });

function columnOf(p: Plot, name: string): { re: Float64Array; im?: Float64Array } | null {
  const i = p.variables.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
  return i >= 0 ? { re: p.data[i], im: p.imag?.[i] } : null;
}

/** The loop-gain plot from the two Tian passes, as the app builds it. */
function stabilityPlot(stb: StabilityNetlists, p1: Plot, p2: Plot): PlotData {
  const vb1 = columnOf(p1, `v(${stb.nodeB})`);
  const iv1 = columnOf(p1, stb.iInj);
  const vb2 = columnOf(p2, `v(${stb.nodeB})`);
  const iv2 = columnOf(p2, stb.iInj);
  if (!vb1?.im || !iv1?.im || !vb2?.im || !iv2?.im) throw new Error("Stability analysis did not return the required AC vectors.");
  const t = tianLoopGain({ vbRe: vb1.re, vbIm: vb1.im, ivRe: iv1.re, ivIm: iv1.im }, { vbRe: vb2.re, vbIm: vb2.im, ivRe: iv2.re, ivIm: iv2.im });
  const freq = p1.data[0];
  return { name: "Stability Analysis", vars: [{ name: "frequency", type: "frequency" }, { name: "loop_gain", type: "ratio" }], points: freq.length, data: [freq, t.re], imag: [new Float64Array(freq.length), t.im] };
}

export interface HeadlessRun {
  plots: PlotData[];
  log: string;
  seconds: number;
  netlist: string;
  warnings: string[];
  /** Phase noise from the transient, when the run had `sim.pnoise` on. */
  phaseNoise?: TransientPhaseNoise;
}

/** Runs one planned netlist (and its stability passes) on the chosen engine. */
export async function runPlannedHeadless(planned: { netlist: string; stability?: StabilityNetlists; pnoise?: PlannedRun["pnoise"] }, pdk: LoadedPdk, engine: SimulatorEngine = "ngspice"): Promise<HeadlessRun> {
  const plots: PlotData[] = [];
  let log = "";
  let seconds = 0;
  const warnings: string[] = [];
  const once = async (netlist: string): Promise<Plot[]> => {
    if (engine === "ngspice") {
      const out = runNetlist(netlist, pdk);
      log ||= out.log;
      seconds += out.seconds;
      return out.plots;
    }
    const out = await runOnEngine(engine, netlist, pdk);
    warnings.push(...out.warnings);
    if (!out.ok) {
      const err = new Error(out.install ?? out.message) as Error & { log?: string; install?: boolean };
      // A run refused before it started has no log, and its message is the whole story.
      if (out.log) err.log = out.log;
      err.install = !!out.install;
      throw err;
    }
    log ||= out.log;
    seconds += out.seconds;
    return out.plots;
  };
  let phaseNoise: TransientPhaseNoise | undefined;
  if (planned.netlist) plots.push(...(await once(planned.netlist)).map(toPlotData));
  if (planned.netlist && planned.pnoise) {
    const pn = await phaseNoiseOfRun(plots, planned.pnoise);
    if ("plot" in pn) {
      plots.push(pn.plot);
      phaseNoise = pn.result;
    } else warnings.push(pn.error);
  }
  if (planned.netlist) {
    const kick = await icKickWarning(planned.netlist, plots);
    if (kick) warnings.push(kick.message);
  }
  if (planned.stability) {
    const [a, b] = [await once(planned.stability.pass1), await once(planned.stability.pass2)];
    const p1 = a.find((p) => p.name.toLowerCase().startsWith("ac")) ?? a[0];
    const p2 = b.find((p) => p.name.toLowerCase().startsWith("ac")) ?? b[0];
    plots.push(stabilityPlot(planned.stability, p1, p2));
  }
  return { plots, log, seconds, netlist: planned.netlist || planned.stability?.pass1 || "", warnings, ...(phaseNoise ? { phaseNoise } : {}) };
}

/** Figures worth printing after a run when the cell has no measurements of its own. */
function quickFigures(plots: PlotData[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of plots) {
    const kind = plotKind(p);
    if (kind === "op") {
      p.vars.forEach((v, i) => {
        if (/^v\(/.test(v.name) && !v.name.includes(".") && !v.name.includes("#")) out[`op ${v.name}`] = p.data[i][0];
        if (/^i\(vsupply_/.test(v.name)) out[`op ${v.name}`] = p.data[i][0];
      });
    } else if (kind === "stb" || p.name === "Stability Analysis") {
      const b = bode(p.data[1], p.imag![1]);
      const m = stbMeasures(p.data[0], b.db, b.phase);
      if (m) {
        out["stb loop gain (dB)"] = m.lowGain;
        if (m.unityFreq !== null) out["stb UGF (Hz)"] = m.unityFreq;
        if (m.phaseMargin !== null) out["stb phase margin (deg)"] = m.phaseMargin;
      }
    } else if (kind === "tran") {
      out["tran points"] = p.points;
    } else if (kind === "ac") {
      out["ac points"] = p.points;
    } else if (kind === "sp") {
      out["sp points"] = p.points;
    } else if (kind === "dc") {
      out["dc points"] = p.points;
    } else if (kind === "pz") {
      const pz = readPoleZero([p]);
      pz?.poles.forEach((r, i) => {
        out[`pz pole ${i + 1} (Hz)`] = r.hz;
        if (r.im !== 0) out[`pz pole ${i + 1} Q`] = r.q;
        if (r.rhp) out[`pz pole ${i + 1} unstable`] = 1;
      });
      pz?.zeros.forEach((r, i) => (out[`pz zero ${i + 1} (Hz)`] = r.hz));
    } else if (kind === "hb") {
      out["hb points"] = p.points;
      const freqs = p.data[0];
      let f0: number | undefined;
      for (let k = 0; k < freqs.length; k++) {
        if (freqs[k] > 0) {
          f0 = freqs[k];
          break;
        }
      }
      if (f0 !== undefined) {
        out["hb f0 (Hz)"] = f0;
        const hasV = p.vars.some((v, j) => j > 0 && /^v\(/i.test(v.name));
        for (let i = 1; i < p.vars.length; i++) {
          if (!p.imag?.[i]) continue;
          const vName = p.vars[i].name;
          if (hasV && !/^v\(/i.test(vName)) continue;
          const sigObj = { freq: freqs, re: p.data[i], im: p.imag[i] };
          const fund = hbAmplitude(sigObj, f0);
          const thd = hbThd(sigObj, f0);
          if (fund !== null) out[`hb ${vName} fund (V)`] = fund;
          if (thd !== null) out[`hb ${vName} THD (%)`] = thd.ratio * 100;
        }
      }
    }
  }
  return out;
}

// ---------- commands ----------

interface Args {
  cmd: string;
  dir: string;
  /** Positional arguments after the folder (diff-layout's second project). */
  rest: string[];
  flags: Record<string, string | true>;
}

const VALUE_FLAGS = new Set(["lib", "into", "project", "archive", "svg", "cell", "corner", "engine", "format", "out", "to", "testbench", "check", "shuttle", "pdk", "map", "die", "pads", "supply", "ground", "child", "at", "id", "rot", "nets", "array", "pitch", "delete", "names", "dir", "verilog", "top", "sdc", "clock", "util", "max-layer", "dnwell-tie", "kind", "turns", "inner", "width", "spacing", "topology", "length", "gap", "fingers", "line", "signals-w", "signals-e", "insert", "model", "connect", "freq", "add", "from", "macro", "subckt", "name", "marketplace", "devices", "raw", "lyt", "lyp", "symbols", "models"]);
const BOOL_FLAGS = new Set(["no-cache", "include-fill", "json", "no-scale-voltages", "keep-widths", "help", "post-layout", "fill", "no-seal", "save", "remove", "export-only", "no-substrate-c", "mirror", "unpack", "signoff", "no-eco", "isolate-ground", "xspice", "sdf", "pgs", "guard-ring", "probe-frame", "via-fence", "bend", "offline", "no-sim", "force"]);

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const k = eq >= 0 ? a.slice(2, eq) : a.slice(2);
      const v = eq >= 0 ? a.slice(eq + 1) : undefined;
      if (v !== undefined) {
        if (VALUE_FLAGS.has(k) && v === "") throw new UsageError(`--${k} requires a value.`);
        flags[k] = v;
      } else if (VALUE_FLAGS.has(k)) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          throw new UsageError(`--${k} requires a value.`);
        }
        flags[k] = argv[++i];
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && !BOOL_FLAGS.has(k)) {
        flags[k] = argv[++i];
      } else {
        flags[k] = true;
      }
    } else pos.push(a);
  }
  return { cmd: pos[0] ?? "", dir: pos[1] ?? "", rest: pos.slice(2), flags };
}

const USAGE = `Latchworks CLI

  new     <projectDir> --pdk <pdkId> [--name n]
          starts an empty project (one empty cell, top) in the folder, for harden, the MCP server or the app
  check   <projectDir> [--cell name] [--json]
  sim     <projectDir> [--cell name] [--corner id] [--engine ${SIMULATOR_ENGINES.join("|")}] [--post-layout [--pex distributed|lumped|magic]] [--raw dir] [--json]
  verify  <projectDir> [--cell name] [--testbench name] [--engine ${SIMULATOR_ENGINES.join("|")}] [--json]
  signoff <projectDir> [--cell name] [--check drc-magic|drc-klayout|lvs-netgen|lvs-klayout|antenna-magic|antenna-klayout|density-klayout,...] [--fill] [--die µm] [--timeout minutes] [--no-cache] [--json]
  signoff <projectDir> --macro name [--check id,...] [--timeout minutes] [--no-cache] [--json]
          a deck whose inputs (layout, schematic, decks, program) are those of an earlier finished run is not run again:
          that run's result is reused and says so; --no-cache runs every deck (LATCHWORKS_SIGNOFF_CACHE=0 for every command)
          a saved hardened macro alone (macros/<name>/, its GDS as saved) through the package's DRC and LVS decks (or
          --check), LVS against the standard cells' netlist and the macro's CDL; the result is kept in macros/<name>/signoff.json
  density <projectDir> [--cell name] [--die µm] [--fill [--save]] [--out dir] [--json]
  export  <projectDir> --format spice|xschem|cace|gds|oasis|lef|lib|lyp|librelane|tapeout --out <dir> [--cell name] [--shuttle id] [--unpack] [--signoff [--timeout minutes] [--no-cache]] [--top name] [--title t] [--author a] [--description d] [--uses pin=what,...] [--clock MHz] [--util 0.5] [--die WxH] [--json]
          lyp: the package's layers as KLayout layer properties (<pdk>.lyp, colours and names for a GDS export);
          librelane: the Digital workspace's RTL as a LibreLane design folder (config.json, src/, the SDC, pin_order.cfg)
          with --top, --clock MHz and the outline, --util (share of the core) or --die WxH µm
  migrate <projectDir> --to <pdkId> --out <dir> [--no-scale-voltages] [--keep-widths] [--json]
  import-gds <file.gds|file.oas> --pdk <pdkId> [--cell name] [--map 81/4=MET2,...] [--json]
  import-gds <file.gds|file.oas> --project <dir> --into <cell> [--cell name] [--map ...] [--save] [--json]
          reads a layout onto the package's layers; with --project and --into, as that cell's layout (--save keeps it)
  import-xschem <projectDir> <file.sch|folder>... [--lib dir,...] [--pdk <pdkId>] [--json]
          adds xschem schematics (and the .sym files beside them) to the project as cells, with their nets as xschem
          has them; --lib names xschem library folders to find the other symbols in (a standard cell's), --pdk starts
          a new project; a netlist an instance includes in place of its schematic (spice_sym_def, an author's
          extraction) is read from beside the schematics and becomes a view of the cell that instance runs
  padring <projectDir> [--cell name] [--pads S:analog:in,E:vdd,...] [--die WxH µm] [--supply net] [--ground net] [--no-seal]
          [--check drc-klayout,lvs-klayout,...] [--no-cache] [--out dir] [--save | --remove] [--json]
  harness <projectDir> [--cell name] [--harness id] [--pins ua[0]=in,...] [--power VPWR=vdd,VGND=0]
          [--check drc-klayout,lvs-klayout,...] [--no-cache] [--out dir] [--save | --remove] [--json]
  place <projectDir> [--cell parent] --child name [--at x,y µm] [--id name] [--rot 0|90|180|270] [--mirror] [--nets a=b,...]
        | --id name --array RxC [--pitch x,y µm] [--nets a=b{i},...] [--names pattern]  | --delete name    [--save] [--json]
  route   <projectDir> [--cell name] [--nets a,b,...] [--layers MET2,MET3,...] [--save] [--json]
          routes the layout's open connections (placed blocks after place) with the assisted router
  diff-layout <projectBefore> <projectAfter> [--cell name] [--include-fill] [--svg out.svg] [--json]
  em      <projectDir> [--cell name] [--solver openems|palace|fasthenry|rlc] [--fstart GHz] [--fstop GHz] [--points n] [--out dir] [--export-only] [--no-substrate-c] [--insert cell [--model physical|sparam] [--connect pin=net,...]] [--json]
          FastHenry runs here when it is installed (bundled, on PATH or LATCHWORKS_FASTHENRY): L(f), R(f), Q(f), SRF,
          and with --out the Touchstone network, the SPICE model and a summary JSON. --export-only writes the deck only.
          openEMS runs here too when installed (the openEMS add-on, PATH or LATCHWORKS_OPENEMS): S-parameters, L, Q, the model.
  rf      <projectDir> [--cell name] [--kind inductor|transformer|line|momcap] [--turns n] [--inner µm] [--width µm] [--spacing µm] [--topology t] [--pgs] [--guard-ring] [--line cpw|microstrip] [--length µm] [--gap µm] [--via-fence] [--bend] [--fingers n] [--freq GHz] | --probe-frame [--signals-w a,b] [--signals-e c] [--ground net] [--save] [--json]
  addons  [list|status|install <id>|remove <id>] [--archive file.tar.gz] [--json]
          On-demand programs (openEMS, Xyce): pinned archives checked by SHA-256 before anything is unpacked.
  script  <file.tcl> [--project dir] [--cell name] [--pdk id] [--save] [--json]
          runs a Tcl script with Magic's layout commands (def read, box, paint, label, port, save, gds write,
          lef write, ...) on the cell's layout, or on an empty cell; relative paths start from the current folder
  import-macro <projectDir> (--dir <macroDir> | --librelane <runDir>) [--cell name] [--ground net] [--save] [--json]
          checks a macro hardened elsewhere (<cell>.gds, .lef, .cdl, .lib, optional .v) against the project's PDK;
          --librelane reads a LibreLane run's final views (GDS, LEF, Liberty, SPEF, the powered netlist as CDL);
          --save writes it to macros/<cell>/ with its manifest and content hash; --ground is the parent layout's ground
  harden  <projectDir> [--verilog file.v] [--top name] [--sdc file.sdc] [--clock MHz] [--util 0.55] [--max-layer MET4]
          [--no-eco] [--isolate-ground [--dnwell-tie net] [--ground net]] [--xspice] [--sdf] [--out dir] [--save] [--json]
          RTL to a foundry macro on the PDK's standard cells (Yosys add-on, place, clock tree, route, sign-off timing,
          equivalence); the RTL defaults to the Digital workspace's. --save writes macros/<top>/, --out the files and reports.
          --isolate-ground puts the macro's ground in a deep N-well (ring on --dnwell-tie, default the supply; --ground
          is the parent layout's ground), --xspice adds <top>.xspice.cir (with --save also the view "xspice" of the cell
          <top>, so a block of it simulates through the model), --sdf writes <top>.sdf beside <top>.spef in --out
  view    <projectDir> --cell name [--add spice|extracted|behavioral [--from file] [--id id] [--name n] [--subckt s] | --macro name | --delete id] [--json]
          lists a cell's views, or adds one (replacing the one of that id): a .subckt, a post-layout netlist or a Verilog
          module from a file, or with --macro the hardened macro's XSPICE model (view "xspice"); a cell with no schematic
          netlists its view, so a block of it simulates through it. The cell is created when it does not exist.
  pins    <projectDir> [--freeze | --clear] [--json]
          the versions the project is pinned to and what differs here (exit 1 when something does); --freeze
          ("Tapeout freeze") pins this Latchworks, the installed PDK, simulators and sign-off programs; --clear unpins
  pcells  <projectDir> [--json]
          the Python and KLayout that draw the package's foundry PCells, its PCell devices and the project's cells
          in pcells/ (exit 1 when a cell is damaged or from another library version)
  pdk check <pdkId | packageDir> [--json]
          checks a PDK package (pdk.json): its fields, the references between devices, layers, rules, cells and decks,
          and, when installed, the files it names; exit 1 on any error
  pdk import <packageDir> [--lyt file.lyt] [--lyp file.lyp] [--map file.map] [--symbols dir] [--models dir] [--id id] [--name n] [--supply V] [--force] [--json]
          starts a package from the foundry's files: layers from KLayout's .lyp (and .lyt, .map beside it), devices from an
          xschem symbol folder, pins, corners and model sets from its SPICE models; says what it filled and what is left
          (rules, decks, how devices are drawn), then checks it as pdk check does (exit 1 until what is left is written)
  plugins [list|add-marketplace <url|dir>|remove-marketplace <name>|install <id>|update [id]|remove <id>] [--marketplace name] [--offline] [--json]
          plug-ins (PDKs, symbols, tools, skills, scripts) from marketplaces: list shows what is installed and what each
          marketplace offers (--offline: as last read); install and update check the pinned SHA-256 and the plug-in's
          requires before anything is moved into place; a marketplace other than the official one is not reviewed by us
  plugin check <pluginDir> [--json]
          checks a plug-in folder: its manifest, every file it names, each kind as Latchworks reads it (a PDK as pdk check
          does), and prints the SHA-256 a marketplace pins for it; exit 1 on any error
  plugin test <pluginDir> [--devices a,b] [--no-sim] [--json]
          plugin check, then each device of its PDKs laid out (built-in DRC and LVS clean) and simulated before and after
          layout when ngspice and the models are here (what cannot run is skipped and said); exit 1 on a failure
`;

/** Each command's flags, as its lines in USAGE give them (the one list: a flag a command reads is written there). */
export const COMMAND_FLAGS: Map<string, Set<string>> = (() => {
  const out = new Map<string, Set<string>>();
  let cmd = "";
  for (const line of USAGE.split("\n")) {
    const head = /^  ([a-z][a-z-]*)(?: check| test| import)?\s+[<[]/.exec(line);
    if (head) cmd = head[1];
    else if (!/^\s{3,}/.test(line)) cmd = "";
    if (!cmd) continue;
    const set = out.get(cmd) ?? new Set<string>(["help"]);
    for (const m of line.matchAll(/--([a-z0-9-]+)/g)) set.add(m[1]);
    out.set(cmd, set);
  }
  return out;
})();

const editDistance = (a: string, b: string): number => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

/** A flag the command does not take is refused, as an MCP tool refuses an argument it does not take: a typo would otherwise do nothing, silently. */
function checkFlags(a: Args): void {
  const allowed = COMMAND_FLAGS.get(a.cmd);
  if (!allowed) return;
  const extra = Object.keys(a.flags).filter((k) => !allowed.has(k));
  if (!extra.length) return;
  const takes = [...allowed].filter((f) => f !== "help");
  const near = extra.map((k) => [...takes].sort((x, y) => editDistance(k, x) - editDistance(k, y))[0]).filter((f, i) => f && editDistance(extra[i], f) <= 2);
  throw new UsageError(`"${a.cmd}" does not take ${extra.map((k) => `--${k}`).join(", ")}.${near.length ? ` Did you mean ${near.map((f) => `--${f}`).join(", ")}?` : ""} It takes ${takes.map((f) => `--${f}`).join(" ")}.`);
}

interface Io {
  out: string[];
  err: string[];
}

/** An empty project in a folder: the PDK's default corner and one empty cell, as the app and the MCP server start one. */
function cmdNew(a: Args, io: Io): number {
  const dir = resolve(a.dir);
  if (existsSync(join(dir, "project.json"))) throw new UsageError(`${dir} already holds a Latchworks project. Pick another folder.`);
  const id = a.flags.pdk;
  if (typeof id !== "string" || !listPdkIds().includes(id)) throw new UsageError(`Name the project's PDK with --pdk: ${listPdkIds().join(", ")}.`);
  const pdk = loadPdk(id);
  const name = typeof a.flags.name === "string" ? a.flags.name : dir.split(/[\\/]/).pop() || "design";
  const project: Project = { format: "latchworks.project/0", name, pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ id: uid("c"), name: "top", parts: [], wires: [], sim: { ...defaultSim(), tran: false, op: true } }] };
  mkdirSync(dir, { recursive: true });
  // RTL already in the folder's rtl/ is the project's (read back with it), never pruned here.
  writeProjectDir(dir, project, { prune: false });
  io.out.push(`${name}: a new ${pdk.manifest.name} project in ${dir}`);
  return 0;
}

function load(dir: string) {
  const project = readProjectDir(resolve(dir));
  if (!listPdkIds().includes(project.pdk.id)) {
    const need = missingPdk(project.pdk.id, { refresh: false });
    throw new UsageError(`${need.message} ${need.plugin ? `Install it: plugins install ${need.plugin}.` : "Add the marketplace that has it (plugins add-marketplace <url>), then install it."}`);
  }
  const pdk = loadPdk(project.pdk.id);
  return { project, pdk, env: { pdk, project } as Env };
}

/**
 * The foundry PCells of the project's package: the Python and KLayout that draw them here (or why
 * none, with the fix), the devices the package draws with them, and the cells in the project's
 * pcells/ with any note (a damaged file, a cell from another library version).
 */
function cmdPcells(a: Args, io: Io): number {
  const { pdk } = load(a.dir);
  const r = pcellsReport(pdk, resolve(a.dir));
  // Said here as warnings, not again as the folder's read notes.
  for (const n of r.notes) if (saveNotices.includes(n)) saveNotices.splice(saveNotices.indexOf(n), 1);
  const flagged = r.notes.length + r.cells.filter((c) => c.note).length;
  if (a.flags.json) io.out.push(JSON.stringify({ ok: flagged === 0, pdk: pdk.id, ...r }, null, 2));
  else {
    io.out.push(r.runtime.found ? `PCell runtime: Python ${r.runtime.python}, KLayout ${r.runtime.klayout} (${r.runtime.source}: ${r.runtime.program})` : `PCell runtime: none (${r.runtime.reason}). ${r.runtime.fix}`);
    if (!r.devices.length) io.out.push(`${pdk.id} draws every device with Latchworks' own generator.`);
    for (const d of r.devices) io.out.push(`  ${d.device.padEnd(10)} ${d.library}/${d.cell}${d.installed ? "" : ` (not installed: run npm run setup ${pdk.id})`}`);
    io.out.push(r.cells.length ? `Cells in ${PCELL_DIR}/:` : `No cells in ${PCELL_DIR}/.`);
    for (const c of r.cells) io.out.push(`  ${c.file}  ${c.device} ${Object.entries(c.params).map(([k, v]) => `${k}=${v}`).join(" ")}  (Python ${c.python}, KLayout ${c.klayout})${c.note ? `\n    note: ${c.note}` : ""}`);
    for (const n of r.notes) io.out.push(`warning: ${n}`);
  }
  return flagged ? 1 : 0;
}

/** The project's pins (core/version-pins.ts) that what is installed here does not meet; empty when it pins nothing. */
async function pinsHere(project: Project, pdk: LoadedPdk): Promise<PinProblem[]> {
  return project.pins ? pinProblems(project, await runningVersions(project, pdk)) : [];
}

function pickCells(project: Project, name: string | true | undefined): Cell[] {
  if (typeof name !== "string") return project.cells;
  const cell = project.cells.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!cell) throw new UsageError(`No cell called "${name}". Cells: ${project.cells.map((c) => c.name).join(", ")}.`);
  return [cell];
}

/**
 * The cell a tapeout bundle is of when none is named: the one in a pad ring or a shuttle harness,
 * else the one laid-out cell no other cell places. Refused, naming the cells, when that is not one.
 */
/** The sign-off checks `--check` names (one, or several separated by commas), each one the package has; empty without the flag. */
function wantedChecks(a: Args, pdk: LoadedPdk): string[] {
  if (a.flags.check === undefined) return [];
  if (typeof a.flags.check !== "string") throw new UsageError("--check needs a check id, like --check drc-klayout (several separated by commas).");
  const all = signoffChecks(pdk);
  const want = a.flags.check.split(",").map((c) => c.trim()).filter(Boolean);
  const bad = want.filter((w) => !all.some((c) => c.check === w));
  if (bad.length) throw new UsageError(`The ${pdk.manifest.name} package has no ${bad.map((b) => `"${b}"`).join(", ")} check. Its sign-off checks: ${all.map((c) => c.check).join(", ") || "none (add a layout.signoff section to its pdk.json)"}.`);
  return want;
}

function tapeoutTopCell(project: Project): Cell {
  if (project.cells.length === 1) return project.cells[0];
  const finished = project.cells.filter((c) => c.layout && wrapsCore(c.layout));
  if (finished.length === 1) return finished[0];
  const placed = new Set(project.cells.flatMap((c) => c.parts.flatMap((p) => (p.kind === "block" ? [p.cell] : []))));
  const roots = (finished.length ? finished : project.cells).filter((c) => !placed.has(c.id) && (finished.length || c.layout));
  if (roots.length === 1) return roots[0];
  throw new UsageError(`A tapeout bundle is of one top cell, and ${roots.length ? roots.map((c) => c.name).join(", ") : "no cell"} could be it. Name it with --cell.`);
}

async function cmdCheck(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const cells = pickCells(project, a.flags.cell);
  const result = cells.map((cell) => ({ cell: cell.name, issues: runChecks(cell, env) }));
  // The project's pinned versions against what is installed here: warnings, never errors.
  const pins = await pinsHere(project, pdk);
  const errors = result.reduce((n, r) => n + r.issues.filter((i) => i.severity === "error").length, 0);
  const warnings = result.reduce((n, r) => n + r.issues.filter((i) => i.severity === "warning").length, 0) + pins.length;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: errors === 0, project: project.name, pdk: project.pdk.id, errors, warnings, ...(pins.length ? { pins } : {}), cells: result.map((r) => ({ cell: r.cell, issues: r.issues.map((i: Issue) => ({ id: i.id, severity: i.severity, title: i.title, fix: i.fix })) })) }, null, 2));
  } else {
    for (const p of pins) io.out.push(`project: warning ${p.title}\n          ${p.fix}`);
    for (const r of result) {
      io.out.push(`${r.cell}: ${r.issues.length ? `${r.issues.filter((i) => i.severity === "error").length} errors, ${r.issues.filter((i) => i.severity === "warning").length} warnings` : "OK"}`);
      for (const i of r.issues) io.out.push(`  ${i.severity === "error" ? "ERROR  " : "warning"} ${i.title}\n          ${i.fix}`);
    }
    io.out.push(`${errors} errors, ${warnings} warnings in ${result.length} ${result.length === 1 ? "cell" : "cells"}`);
  }
  return errors ? 1 : 0;
}

/**
 * The project's version pins (core/version-pins.ts): shown with what differs here, set from what is
 * installed now (--freeze, "Tapeout freeze"), or removed (--clear). Exit 1 when shown pins differ.
 */
async function cmdPins(a: Args, io: Io): Promise<number> {
  const { project, pdk } = load(a.dir);
  if (a.flags.freeze && a.flags.clear) throw new UsageError("--freeze sets the pins and --clear removes them: give one.");
  let next = project;
  if (a.flags.freeze) {
    const running = await runningVersions(project, pdk, { everything: true });
    // The PDK's own pin is the project's pdk.version: frozen to the installed package too.
    next = { ...project, pdk: { id: project.pdk.id, version: pdk.version }, pins: frozenPins(running, new Date().toISOString()) };
  } else if (a.flags.clear) {
    const { pins: _gone, ...rest } = project;
    next = rest;
  }
  if (next !== project) writeProjectDir(resolve(a.dir), next);
  const problems = a.flags.freeze || a.flags.clear ? [] : await pinsHere(next, pdk);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: problems.length === 0, pdk: next.pdk, pins: next.pins ?? null, problems, ...(a.flags.freeze ? { frozen: true } : a.flags.clear ? { cleared: true } : {}) }, null, 2));
  else {
    const p = next.pins;
    if (!p) io.out.push(`${next.name}: no versions pinned${a.flags.clear ? " (cleared)" : ""}. Pin them with --freeze before a tapeout.`);
    else {
      io.out.push(`${next.name}: ${a.flags.freeze ? "frozen to" : "pinned to"} Latchworks ${p.app ?? "(any)"}, ${next.pdk.id} ${next.pdk.version}${p.frozenAt ? ` (frozen ${p.frozenAt})` : ""}`);
      for (const [k, v] of Object.entries({ ...p.simulators, ...p.tools })) io.out.push(`  ${k.padEnd(10)} ${v}`);
    }
    for (const x of problems) io.out.push(`warning: ${x.title} ${x.fix}`);
  }
  return problems.length ? 1 : 0;
}

/**
 * The built-in extraction, each net as an RC network (distributed, the default) or as one R and
 * C (lumped), or the package's Magic deck (magic). `builtin` is lumped's older name, so a script
 * written before distributed became the default simulates as it did.
 */
export const PEX_KINDS = ["distributed", "lumped", "magic"] as const;
export type PexKind = (typeof PEX_KINDS)[number];
const pexKindOf = (asked: string): PexKind | null => (asked === "builtin" ? "lumped" : (PEX_KINDS as readonly string[]).includes(asked) ? (asked as PexKind) : null);

export interface PostLayout {
  /** The cell's layout the extraction ran on. */
  layout: LayoutCell;
  transform: (c: Circuit) => Circuit;
  summary: {
    /** Where the layout came from: the cell's saved layout, the core of the one placed in a harness, or a fresh one from the generator. */
    layout: "saved" | "harness core" | "pad ring core" | "probe frame core" | "generated";
    extraction: PexKind;
    /** Loop probes kept as a break, so the loop-gain analysis runs on the laid-out circuit. */
    loopBreaks: string[];
    text: string;
  };
}

/**
 * The extraction a post-layout run simulates in place of the laid-out devices: of the cell's
 * saved layout (the core of one placed in a harness or inside a pad ring), else of
 * a generated one, by the built-in extraction (which keeps a loop-gain analysis's probe as a
 * break; `distributed` draws each net as an RC network instead of one R) or by the package's
 * Magic deck. Throws with what to do when Magic cannot run.
 */
export function postLayout(cell: Cell, env: Env, opts: { pex?: PexKind; runJob?: typeof runSignoffJob; dir?: string } = {}): PostLayout {
  const pdk = env.pdk as LoadedPdk;
  const saved = cell.layout;
  // A block the run simulates on an extracted view is after layout already (an author's own
  // extraction): a generated layout leaves it out, and it keeps its view.
  const asExtracted = saved
    ? []
    : configuredForRun(cell, env).cell.parts.filter((p) => p.kind === "block" && p.view && env.project.cells.find((c) => c.id === p.cell)?.views?.find((v) => v.id === p.view)?.kind === "extracted").map((p) => p.name);
  const drop = new Set(asExtracted.map((n) => n.toLowerCase()));
  const full = layoutCircuit(cell, env).circuit;
  const circuit = drop.size ? { ...full, instances: full.instances.filter((i) => !drop.has(i.id.toLowerCase())) } : full;
  // Every block on an author's extraction and nothing else to lay out: the run is after layout as it stands.
  if (drop.size && !circuit.instances.length) {
    return {
      layout: generateLayoutFromCell(circuit, { pdk }),
      transform: (c) => c,
      summary: { layout: "generated", extraction: opts.pex ?? "distributed", loopBreaks: [], text: `${asExtracted.join(", ")} on ${asExtracted.length > 1 ? "their" : "its"} extracted view, with nothing else to lay out` },
    };
  }
  // The pads, the seal ring, a shuttle's frame and RF probe pads carry no device of the cell: the core is simulated.
  const coreOf = layoutCore;
  // A cell with no layout of its own (a testbench around a block) is generated with each block's
  // saved layout in place (its core), so the run sees the layout that block is signed off with.
  const blocks = saved ? [] : env.project.cells.filter((c) => c.id !== cell.id && c.layout && circuit.subcircuits?.some((x) => x.name === baseSubcktName(c)));
  // A block that is a hardened macro of the project (its folder's macros/) is placed as the macro.
  const macros = !saved && opts.dir ? projectMacroCells(opts.dir, pdk).cells : {};
  const blockLayouts = { ...macros, ...Object.fromEntries(blocks.map((c) => [baseSubcktName(c), coreOf(c.layout!)])) };
  const layout = saved ? coreOf(saved) : generateLayoutFromCell(circuit, { pdk }, { ...constraintsOf(cell), ...(Object.keys(blockLayouts).length ? { blockLayouts } : {}) });
  // The macros it places hand their GDS and CDL to Magic's extraction.
  if (opts.dir) provideMacroFiles(opts.dir, layout, pdk);
  const from: PostLayout["summary"]["layout"] = saved ? (saved.chip ? "pad ring core" : saved.harness ? "harness core" : saved.rfProbe ? "probe frame core" : "saved") : "generated";
  // A block placed with other parameters (`<cell>_p<n>`) has other devices than the saved layout: it is generated.
  const resized = blocks.filter((c) => circuit.subcircuits?.some((x) => x.name.startsWith(`${baseSubcktName(c)}_p`) && /^_p\d+$/.test(x.name.slice(baseSubcktName(c).length))));
  const where = from === "generated" ? `a generated layout (the cell has none saved)${blocks.length ? `, with the saved layout${blocks.length > 1 ? "s" : ""} of ${blocks.map((c) => c.name).join(", ")}${resized.length ? ` (${resized.map((c) => c.name).join(", ")} placed with other parameters generated)` : ""}` : ""}${asExtracted.length ? `; ${asExtracted.join(", ")} kept on ${asExtracted.length > 1 ? "their" : "its"} extracted view` : ""}` : from === "saved" ? "the saved layout" : from === "pad ring core" ? "the core of the saved layout (inside its pad ring)" : from === "probe frame core" ? "the core of the saved layout (inside its RF probe frame)" : "the core of the saved layout (in its harness)";
  if (opts.pex === "magic") {
    const job = buildMagicPexJob({ pdk, layout });
    const run = (opts.runJob ?? runSignoffJob)(job, { techDir: techDir(pdk) });
    const { report, pex } = readMagicPexRun(job, run, pdk, signoffCellName(layout));
    if (!pex) {
      // The fix points at the tool's output: give its last lines with the message.
      const step = run.steps.find((x) => x.code !== 0) ?? run.steps[run.steps.length - 1];
      const tail = step ? `${step.stdout}\n${step.stderr}`.trim().split("\n").slice(-8).join("\n") : "";
      throw Object.assign(new Error(`${report.summary} ${report.fix ?? ""}`.trim() + (tail && report.status !== "missing" ? `\nMagic's last output:\n${tail}` : "")), report.status === "missing" ? { install: true } : {});
    }
    const stb = circuit.analyses.some((x) => x.type === "stb");
    return {
      layout,
      transform: (c) => backAnnotate(c, pex),
      summary: { layout: from, extraction: "magic", loopBreaks: [], text: `Magic's extraction of ${where} (${pex.stats.resistors} R, ${pex.stats.capacitors} C)${report.note?.startsWith("Magic's resistance extraction crashed") ? "; Magic's resistance extraction crashed on this layout, so it has the wiring capacitance only" : ""}${stb ? "; Magic's netlist has a loop probe's two nets as one wire, so the loop-gain analysis is left out (run it with the built-in extraction, the default)" : ""}` },
    };
  }
  const distributed = opts.pex !== "lumped";
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit, { observe: observedNets(cell.specs?.measurements ?? []) }), ...(distributed ? { mode: "distributed" as const } : {}) });
  const breaks = (pex.loopBreaks ?? []).map((b) => b.probe);
  return {
    layout,
    transform: (c) => backAnnotate(c, pex),
    summary: { layout: from, extraction: distributed ? "distributed" : "lumped", loopBreaks: breaks, text: `the built-in ${distributed ? "distributed" : "lumped"} extraction of ${where} (${pex.stats.resistors} R, ${pex.stats.capacitors} C)${breaks.length ? `; loop probe ${breaks.join(", ")} kept as the loop's break` : ""}` },
  };
}

/** What the cell's saved view configuration does to its blocks, for the report: each configured block's view, and any view a cell lacks. */
export function viewConfigNotes(cell: Cell, env: Env): string[] {
  if (isEmptyViewConfig(cell.viewConfig)) return [];
  const { missing } = configuredForRun(cell, env);
  const rows = blockViewRows(cell, env.project, cell.viewConfig);
  const set = rows.filter((r) => r.from !== "schematic").map((r) => `${r.instance} (${r.cellName}): ${r.label}`);
  return [
    ...(set.length ? [`block views from the testbench's view configuration: ${set.join(", ")}`] : []),
    ...missing.map((m) => `${m.instance} has no "${m.choice}" view in ${m.cell}, so it keeps its own. Add that view to ${m.cell} or change the view configuration.`),
  ];
}

async function cmdSim(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const engine = (typeof a.flags.engine === "string" ? a.flags.engine : "ngspice") as SimulatorEngine;
  if (!SIMULATOR_ENGINES.includes(engine)) throw new UsageError(`Unknown engine "${engine}". Choose ${SIMULATOR_ENGINES.join(", ")}.`);
  const corner = typeof a.flags.corner === "string" ? a.flags.corner : project.corner;
  const asked = typeof a.flags.pex === "string" ? a.flags.pex : "distributed";
  const pexKind = pexKindOf(asked);
  if (!pexKind) throw new UsageError(`Unknown extraction "${asked}". Choose ${PEX_KINDS.slice(0, -1).join(", ")} or ${PEX_KINDS[PEX_KINDS.length - 1]} (with --post-layout).`);
  if (a.flags.pex !== undefined && !a.flags["post-layout"]) throw new UsageError("--pex chooses the extraction of a post-layout run: add --post-layout.");
  if (pexKind === "magic") {
    const why = magicPexUnavailableReason(pdk, "Leave out --pex magic to simulate the built-in distributed extraction.");
    if (why) throw new UsageError(why);
  }
  if (!pdk.simulator.ngspice.corners[corner]) throw new UsageError(`${pdk.manifest.name} has no corner "${corner}". Corners: ${Object.keys(pdk.simulator.ngspice.corners).join(", ")}.`);
  const cells = typeof a.flags.cell === "string" ? pickCells(project, a.flags.cell) : [project.cells[0]];
  // --raw: every plot of each cell's runs as a SPICE raw file, <dir>/<cell>.raw (the Python package reads them).
  const rawDir = typeof a.flags.raw === "string" ? resolve(a.flags.raw) : null;
  if (rawDir) mkdirSync(rawDir, { recursive: true });
  const report: { cell: string; ok: boolean; raw?: string; postLayout?: PostLayout["summary"]; engine?: SimulatorEngine; seconds?: number; runs?: number; figures?: Record<string, number>; measurements?: Record<string, Measured & { name: string; unit: string; limits?: { min?: number; max?: number }; pass?: boolean }>; message?: string; reason?: string; fix?: string; log?: string[]; warnings?: string[]; phaseNoise?: ReturnType<typeof phaseNoiseSummary>; loadPull?: ReturnType<typeof loadPullSummary> }[] = [];
  let failed = false;
  let missingEngine = false;
  for (const cell of cells) {
    try {
      // --engine wins; otherwise the engine the cell's settings choose.
      const cellEngine: SimulatorEngine = typeof a.flags.engine === "string" ? engine : (cell.sim.engine ?? "ngspice");
      // --post-layout: the layout's extraction in place of the laid-out devices: the cell's saved
      // layout (the core of one placed in a harness), else a generated one.
      let transform: ((c: Circuit) => Circuit) | undefined;
      let post: PostLayout | undefined;
      if (a.flags["post-layout"]) {
        post = postLayout(cell, env, { pex: pexKind, dir: a.dir });
        transform = post.transform;
      }
      // The testbench's saved view configuration is applied by planRuns, as in the app.
      const undriven = undrivenInputsNote(cell, env);
      const views = [...(undriven ? [undriven] : []), ...viewConfigNotes(cell, env)];
      const plan = planRuns(cell, env, { corner, engine: cellEngine, ...(transform ? { transform } : {}) });
      const runs: HeadlessRun[] = [];
      for (const planned of plan.runs) runs.push(await runPlannedHeadless(planned, pdk, cellEngine));
      const plots = runs.flatMap((r, i) => r.plots.map((p) => (plan.runs[i].run ? { ...p, run: plan.runs[i].run } : p)));
      const ms = cell.specs?.measurements ?? [];
      const measured = ms.length ? measureAll(ms, contextOf(plots, cell.sim, sourcesOf(cell, env))) : undefined;
      // Keyed by the spec's id (it survives renames), each with its name, unit and verdict, as MCP run_sim gives them.
      const measurements = measured && Object.fromEntries(ms.map((m) => [m.id, { name: m.name, unit: unitOf(m), ...measured[m.id], ...(m.min !== undefined || m.max !== undefined ? { limits: { min: m.min, max: m.max }, pass: passes(m, measured[m.id]?.value ?? null) } : {}) }]));
      const pn = runs[0].phaseNoise;
      const lp = cell.sim.loadPull?.on ? loadPullSummary(await loadPullOfPlots(plots, cell, env)) : undefined;
      let raw: string | undefined;
      if (rawDir) {
        raw = join(rawDir, `${cell.name.replace(/[^A-Za-z0-9_.-]/g, "_")}.raw`);
        writeFileSync(raw, writeRaw(plots.map((p) => ({ title: p.run ? `${cell.name} ${p.run.label}` : cell.name, name: p.name, variables: p.vars, points: p.points, data: p.data, ...(p.imag ? { imag: p.imag } : {}) }))));
      }
      report.push({ cell: cell.name, ok: true, ...(raw ? { raw } : {}), ...(post ? { postLayout: post.summary } : {}), ...(cellEngine !== engine ? { engine: cellEngine } : {}), seconds: runs.reduce((s, r) => s + r.seconds, 0), runs: runs.length, figures: quickFigures(runs[0].plots), ...(measurements ? { measurements } : {}), ...(pn ? { phaseNoise: phaseNoiseSummary(pn) } : {}), ...(lp ? { loadPull: lp } : {}), warnings: [...new Set([...views, ...runs.flatMap((r) => r.warnings)])] });
    } catch (e) {
      failed = true;
      if ((e as { install?: boolean }).install) missingEngine = true;
      const f = describeSimFailure(e);
      report.push({ cell: cell.name, ok: false, message: (e as Error).message, ...(f ? { reason: f.reason, fix: f.fix, log: f.log } : {}) });
    }
  }
  // What made the runs (core/version-pins.ts), and the pins they do not meet.
  const versions = await simulationVersions(project, pdk, typeof a.flags.engine === "string" ? engine : (cells[0].sim.engine ?? "ngspice"));
  const pins = await pinsHere(project, pdk);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failed, engine, corner, pdk: pdk.id, versions, ...(pins.length ? { pins } : {}), cells: report }, null, 2));
  else {
    for (const p of pins) io.out.push(`warning: ${p.title} ${p.fix}`);
    for (const r of report) {
      if (!r.ok) {
        io.out.push(`${r.cell}: FAILED — ${r.message}${r.reason ? `: ${r.reason}` : ""}`);
        if (r.fix) io.out.push(`  fix: ${r.fix}`);
        for (const l of r.log ?? []) io.out.push(`  | ${l}`);
        continue;
      }
      io.out.push(`${r.cell}: ${r.runs} ${r.runs === 1 ? "run" : "runs"} on ${r.engine ?? engine} (${pdk.manifest.name}, corner ${corner}) in ${r.seconds!.toFixed(2)} s`);
      if (r.postLayout) io.out.push(`  after layout: ${r.postLayout.text}`);
      if (r.raw) io.out.push(`  raw file: ${r.raw}`);
      for (const w of r.warnings ?? []) io.out.push(`  note: ${w}`);
      for (const [k, v] of Object.entries(r.figures ?? {})) io.out.push(`  ${k.padEnd(28)} ${Number(v.toPrecision(5))}`);
      if (r.phaseNoise) {
        const pn = r.phaseNoise;
        io.out.push(`  ${"oscillation frequency".padEnd(28)} ${formatValue(pn.fOscHz, "Hz")}`);
        if (pn.modelled) io.out.push(`  ${"noise modelled".padEnd(28)} ${pn.modelled.text}`);
        for (const a of pn.modelled?.assumed ?? []) io.out.push(`  note: ${a}`);
        for (const a of pn.modelled?.skipped ?? []) io.out.push(`  note: ${a}`);
        for (const w of pn.warnings) io.out.push(`  note: ${w}`);
        io.out.push(`  ${"period jitter (rms)".padEnd(28)} ${formatValue(pn.jitter.periodRmsS, "s")}`);
        for (const a of pn.phaseNoiseDbcHz) io.out.push(`  ${`phase noise at ${formatValue(a.offsetHz, "Hz")}`.padEnd(28)} ${a.dbcHz} dBc/Hz`);
        for (const f of pn.fomDb ?? []) io.out.push(`  ${`FoM at ${formatValue(f.offsetHz, "Hz")}`.padEnd(28)} ${f.dB} dB`);
      }
      if (r.loadPull) {
        const show = (what: string, p: NonNullable<typeof r.loadPull.optimumPout>) =>
          io.out.push(`  ${what.padEnd(28)} Γ ${p.gamma.mag}∠${p.gamma.angleDeg}° (Z ${p.zOhm.re}${(p.zOhm.im ?? 0) < 0 ? "−" : "+"}j${Math.abs(p.zOhm.im ?? 0)} Ω): Pout ${p.poutDbm} dBm, gain ${p.gainDb} dB${p.paePct !== null ? `, PAE ${p.paePct} %, η ${p.drainEffPct} %` : ""}`);
        if (r.loadPull.optimumPout) show("load-pull best Pout", r.loadPull.optimumPout);
        if (r.loadPull.optimumPae) show("load-pull best PAE", r.loadPull.optimumPae);
      }
      const ms = cells.find((c) => c.name === r.cell)?.specs?.measurements ?? [];
      for (const m of ms) {
        const got = r.measurements?.[m.id];
        const verdict = got?.pass === undefined ? "" : got.pass ? "  pass" : `  FAIL (${[m.min !== undefined ? `min ${formatValue(m.min, unitOf(m))}` : "", m.max !== undefined ? `max ${formatValue(m.max, unitOf(m))}` : ""].filter(Boolean).join(", ")})`;
        io.out.push(`  ${m.name.padEnd(28)} ${got?.value === null || got === undefined ? `— (${got?.why ?? "not measured"})` : formatValue(got.value, unitOf(m))}${verdict}${got?.note ? ` (${got.note})` : ""}`);
      }
    }
  }
  return missingEngine ? 2 : failed ? 1 : 0;
}

/** The package's decks on their jobs, side by side (`runSignoffJobs`), read back in the jobs' order. */
async function runDecks(jobs: SignoffJob[], pdk: LoadedPdk, timeoutMs: number, a: Args): Promise<SignoffReport[]> {
  if (!jobs.length) return [];
  const runs = await runSignoffJobs(jobs, { techDir: techDir(pdk), timeoutMs, cache: !a.flags["no-cache"] });
  return jobs.map((job, i) => readSignoffRun(job, runs[i]));
}

/** A finding on one line: its rule, its message, where, and what to do. */
function findingText(v: SignoffReport["findings"][number]): string {
  const msg = v.message.trim().replace(/\.$/, "");
  return `${v.rule}: ${msg}${v.bbox ? ` at (${(v.bbox.x1 / 1000).toFixed(3)}, ${(v.bbox.y1 / 1000).toFixed(3)}) µm` : ""}. ${v.fix}`;
}

/**
 * Physical sign-off of each cell's generated layout: the built-in DRC and LVS, then the PDK's
 * own decks in Magic, KLayout and Netgen. Exit 1 on a violation or a deck that stopped,
 * 2 when a program or the decks are not installed (and nothing else failed).
 */
async function cmdSignoff(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const all = signoffChecks(pdk);
  // --timeout minutes per deck step: a whole chip with fill takes Magic far longer than a block.
  const minutes = a.flags.timeout === undefined ? 60 : Number(a.flags.timeout);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`--timeout takes the minutes each deck may run, like --timeout 120 (got "${String(a.flags.timeout)}").`);
  if (typeof a.flags.macro === "string") return signoffMacroCmd(a, io, pdk, minutes);
  const want = wantedChecks(a, pdk);
  const cells = pickCells(project, a.flags.cell);
  const out: { cell: string; devices: number; builtin: { drc: number; lvs: boolean; lvsVerdict: string; lvsSummary: string; noLayout: { id: string; what: string; fix: string }[] }; note: string | null; reports: SignoffReport[] }[] = [];
  let failing = false, missing = false;
  for (const cell of cells) {
    const { circuit } = layoutCircuit(cell, env);
    const layout = finishLayout(cellLayout(cell, circuit, pdk, a.dir), pdk, a);
    // Devices in placed sub-cells count: a cell of blocks has none of its own. A layout read from
    // GDS has mask shapes only: its devices are the ones extraction finds.
    const flat = flattenLayout(layout);
    const devices = flat.devices.length || (flat.shapes.length ? extractLayout(flat, pdk).devices.length : 0);
    if (!devices && !wrapsCore(layout)) continue;
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk });
    // Density limits are the whole chip's: a cell alone would always fail them, so they are checked
    // on a die (--die), on fill (--fill, or fill saved with the layout) and on a chip with its pad ring.
    const wholeChip = a.flags.die !== undefined || !!a.flags.fill || !!layout.chip || layout.shapes.some((s) => s.role === "fill");
    const checks = all.filter((c) => (want.length ? want.includes(c.check) : c.kind !== "density" || wholeChip));
    const reports = await runDecks(buildSignoffJobs(checks.map((c) => c.check), { pdk, layout, circuit }), pdk, minutes * 60_000, a);
    if (drc.length || !lvs.clean || reports.some((r) => r.status === "failed" || (r.status === "ran" && !r.clean))) failing = true;
    if (reports.some((r) => r.status === "missing")) missing = true;
    // A die short of a density minimum with no fill: the deck's fix names the app's Fill; here it is a flag.
    const unfilled = !a.flags.fill && !layout.shapes.some((s) => s.role === "fill") && reports.some((r) => all.find((c) => c.check === r.check)?.kind === "density" && r.status === "ran" && !r.clean);
    const note = [signoffCoverageNote(pdk, layout), unfilled ? `The layout has no dummy fill: run again with --fill, or "density <project> --fill --save" to keep the fill in the layout.` : null].filter(Boolean).join(" ") || null;
    out.push({ cell: cell.name, devices, builtin: { drc: drc.length, lvs: lvs.clean, lvsVerdict: lvs.verdict, lvsSummary: lvs.summary, noLayout: lvs.unlaid.chip.map((p) => ({ id: p.id, what: p.what, fix: p.fix })) }, note, reports });
    if (!a.flags.json) {
      io.out.push(`${cell.name}: ${devices} devices`);
      io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "clean"}`);
      for (const v of drc.slice(0, 10)) io.out.push(`    ${v.message} ${v.fix}`);
      io.out.push(`  Built-in LVS: ${lvs.summary}`);
      for (const p of lvs.unlaid.chip) io.out.push(`    ${p.id} (${p.what}) has no layout. ${p.fix}`);
      for (const r of reports) {
        io.out.push(`  ${r.summary}${r.fix ? ` ${r.fix}` : ""}`);
        if (r.note) io.out.push(`    ${r.note}`);
        // A run that failed: the tool's own words (the fix points at them).
        if (r.status === "failed" && r.log) for (const l of simLogExcerpt(r.log, 15)) io.out.push(`    | ${l}`);
        for (const v of r.findings.slice(0, 10)) io.out.push(`    ${findingText(v)}`);
        if (r.findings.length > 10) io.out.push(`    and ${r.findings.length - 10} more; use --json for all of them`);
      }
      if (note) io.out.push(`  Note: ${note}`);
    }
  }
  if (!out.length) throw new UsageError("No cell has devices to lay out. Draw a schematic with transistors first.");
  if (!all.length && !a.flags.json) io.out.push(`The ${pdk.manifest.name} package declares no sign-off decks, so only the built-in checks ran.`);
  // What made the reports (each report lists its own programs too), and the pins they do not meet.
  const versions = signoffVersions(pdk, out.flatMap((c) => c.reports.flatMap((r) => r.tools ?? [])));
  const pins = await pinsHere(project, pdk);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failing && !missing, pdk: pdk.id, versions, ...(pins.length ? { pins } : {}), cells: out.map((c) => ({ ...c, reports: c.reports.map(({ log, ...r }) => (r.status === "failed" && log ? { ...r, log: simLogExcerpt(log, 15) } : r)) })) }, null, 2));
  else {
    for (const p of pins) io.out.push(`warning: ${p.title} ${p.fix}`);
  }
  return failing ? 1 : missing ? 2 : 0;
}

/** `signoff --macro`: a saved hardened macro alone, its GDS as saved, through the package's DRC and LVS decks (or --check). */
async function signoffMacroCmd(a: Args, io: Io, pdk: LoadedPdk, minutes: number): Promise<number> {
  const name = a.flags.macro as string;
  let r: Awaited<ReturnType<typeof signoffMacro>>;
  try {
    r = await signoffMacro(resolve(a.dir), name, pdk, { ...(typeof a.flags.check === "string" ? { checks: a.flags.check.split(",").map((c) => c.trim()).filter(Boolean) } : {}), timeoutMs: minutes * 60_000, cache: !a.flags["no-cache"] });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const failing = r.reports.some((x) => x.status === "failed" || (x.status === "ran" && !x.clean));
  const missing = r.reports.some((x) => x.status === "missing");
  if (a.flags.json) io.out.push(JSON.stringify({ ok: r.clean, pdk: pdk.id, macro: r.cell, stale: r.stale, recorded: r.recorded, reports: r.reports.map(({ log, ...x }) => (x.status === "failed" && log ? { ...x, log: simLogExcerpt(log, 15) } : x)) }, null, 2));
  else {
    io.out.push(`macros/${r.cell}: ${r.clean ? "clean" : failing ? "fails sign-off" : "not every deck ran"}`);
    if (r.stale) io.out.push(`  The files were changed after the macro was saved (its hash no longer matches), so the result is not recorded. Harden or import it again.`);
    for (const x of r.reports) {
      io.out.push(`  ${x.summary}${x.fix ? ` ${x.fix}` : ""}`);
      if (x.note) io.out.push(`    ${x.note}`);
      if (x.status === "failed" && x.log) for (const l of simLogExcerpt(x.log, 15)) io.out.push(`    | ${l}`);
      for (const v of x.findings.slice(0, 10)) io.out.push(`    ${findingText(v)}`);
      if (x.findings.length > 10) io.out.push(`    and ${x.findings.length - 10} more; use --json for all of them`);
    }
    if (r.recorded) io.out.push(`  recorded in ${relative(resolve(a.dir), r.recorded)}`);
  }
  return failing ? 1 : missing ? 2 : 0;
}

/** --die µm: the cell stands for a die of that side; --fill: dummy fill on it (the density checks need both). */
function dieOf(a: Args, layout: LayoutCell) {
  if (a.flags.die === undefined) return undefined;
  const side = Number(a.flags.die);
  if (!Number.isFinite(side) || side <= 0) throw new UsageError(`--die takes the die's side in µm, like --die 500 (got "${String(a.flags.die)}").`);
  const size = dieSizeProblem(Math.round(side * 1000));
  if (size) throw new UsageError(size);
  return dieAround(layout, Math.round(side * 1000));
}

function finishLayout(layout: LayoutCell, pdk: LoadedPdk, a: Args): LayoutCell {
  const area = dieOf(a, layout);
  if (a.flags.fill) return addFill(layout, pdk, area ? { area } : {}).layout;
  if (!area) return layout;
  return { ...layout, shapes: [...layout.shapes.filter((s) => s.layer !== "BOUNDARY"), { id: "die", layer: "BOUNDARY", ...area, role: "cell" }] };
}

/**
 * Layer density of each cell's layout (its saved one, else a generated one) against the package's
 * limits (the built-in window estimate), optionally after dummy fill (--fill), with the filled GDS
 * written to --out and, with --save, the filled layout kept as the cell's layout (sign-off and
 * export then use it). A chip with its pad ring is filled over its die.
 * Exit 1 when a layer is outside its limits on a chip or with --die; a block (no pad ring, no die) reports them with a note that they are the chip's, and exits 0.
 */
function cmdDensity(a: Args, io: Io): number {
  const { project, pdk, env } = load(a.dir);
  const cells = pickCells(project, a.flags.cell);
  if (a.flags.out !== undefined && typeof a.flags.out !== "string") throw new UsageError("--out <dir> needs a folder.");
  if (a.flags.save && !a.flags.fill) throw new UsageError("--save keeps the filled layout: add --fill (density <project> --fill --save).");
  const out: Record<string, unknown>[] = [];
  const saved = new Map<Cell, LayoutCell>();
  let failing = false;
  for (const cell of cells) {
    const { circuit } = layoutCircuit(cell, env);
    const drawn = cellLayout(cell, circuit, pdk, a.dir);
    if (!drawn.devices.length && !drawn.refs?.length) continue;
    const area = dieOf(a, drawn);
    const filled = a.flags.fill ? addFill(drawn, pdk, area ? { area } : {}) : null;
    const report = filled ? filled.after : densityReport(drawn, pdk, area ? { area } : {});
    const scope = report.findings.length ? densityScopeNote(drawn, cell.name, !!area) : undefined;
    if (report.findings.length && !scope) failing = true;
    if (filled && a.flags.save) saved.set(cell, filled.layout);
    let file: string | undefined;
    if (typeof a.flags.out === "string") {
      const root = resolve(a.flags.out);
      mkdirSync(root, { recursive: true });
      file = safeExportPath(root, `${cell.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "cell"}${filled ? "-filled" : ""}.gds`);
      writeFileSync(file, exportGds(filled?.layout ?? finishLayout(drawn, pdk, a), { pdk }));
    }
    out.push({ cell: cell.name, area: report.area, layers: report.layers, findings: report.findings, summary: report.summary, ...(scope ? { note: scope } : {}), ...(report.unread.length ? { unread: report.unread } : {}), ...(filled ? { fill: { added: filled.added, notes: filled.notes, summary: filled.summary } } : {}), ...(file ? { file } : {}), saved: saved.has(cell) });
    if (!a.flags.json) {
      io.out.push(`${cell.name}: ${((report.area.x2 - report.area.x1) / 1000).toFixed(1)} × ${((report.area.y2 - report.area.y1) / 1000).toFixed(1)} µm`);
      if (filled) {
        io.out.push(`  ${filled.summary}`);
        for (const n of filled.notes) io.out.push(`  note: ${n}`);
      }
      for (const l of report.layers) io.out.push(`  ${l.title.padEnd(30)} ${(l.global * 100).toFixed(1).padStart(5)}%  window ${(l.low * 100).toFixed(1)}–${(l.high * 100).toFixed(1)}%  limits ${l.min !== undefined ? `≥${(l.min * 100).toFixed(0)}%` : ""}${l.max !== undefined ? ` ≤${(l.max * 100).toFixed(0)}%` : ""}${l.rule ? ` (${l.rule})` : ""}`);
      for (const f of report.findings.slice(0, 20)) io.out.push(`    ${f.message} ${f.fix}`);
      if (report.findings.length > 20) io.out.push(`    and ${report.findings.length - 20} more; use --json for all of them`);
      io.out.push(`  ${report.summary}`);
      if (scope) io.out.push(`  note: ${scope}`);
      if (file) io.out.push(`  wrote ${file}`);
      if (saved.has(cell)) io.out.push(`  saved the filled layout as the layout of ${cell.name}; signoff and export use it`);
    }
  }
  if (!out.length) throw new UsageError("No cell has devices to lay out. Draw a schematic with transistors first.");
  if (saved.size) writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (saved.has(c) ? { ...c, layout: saved.get(c)! } : c)) });
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failing, pdk: pdk.id, cells: out }, null, 2));
  return failing ? 1 : 0;
}

async function cmdVerify(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const flagEngine = typeof a.flags.engine === "string" ? (a.flags.engine as SimulatorEngine) : undefined;
  if (flagEngine && !SIMULATOR_ENGINES.includes(flagEngine)) {
    throw new UsageError(`Unknown engine "${flagEngine}". Choose ${SIMULATOR_ENGINES.join(", ")}.`);
  }
  // Every testbench of every chosen cell that has measurements (or only --testbench).
  const want = typeof a.flags.testbench === "string" ? a.flags.testbench : null;
  const picked = pickCells(project, a.flags.cell);
  if (want && !picked.some((c) => listTestbenches(c).some((t) => t.name === want))) {
    throw new UsageError(`No testbench called "${want}". Testbenches: ${[...new Set(picked.flatMap((c) => listTestbenches(c).map((t) => t.name)))].join(", ")}.`);
  }
  const benches = picked.flatMap((c) => cellPerTestbench(c).filter((t) => (!want || t.name === want) && t.cell.specs?.measurements.length).map((t) => ({ ...t, several: listTestbenches(c).length > 1 })));
  if (!benches.length) throw new UsageError("No cell has measurements to verify. Add specs to a cell first (the Specs panel in the app, set_specs for an agent), then verify again.");
  const results: { cell: string; testbench: string; engine: SimulatorEngine; verdict: string; tone: string; runs: number; yield: number; rows: unknown[]; viewConfig?: Record<string, string>; notes?: string[] }[] = [];
  let failing = false;
  let missingEngine = false;
  for (const { cell, name: tbName, several } of benches) {
    const cellEngine: SimulatorEngine = flagEngine ?? cell.sim.engine ?? "ngspice";
    const effectiveCell = flagEngine ? { ...cell, sim: { ...cell.sim, engine: flagEngine } } : cell;
    const ms = effectiveCell.specs!.measurements;
    const views = viewConfigNotes(effectiveCell, env);
    const matrix = planMatrix(effectiveCell, env);
    let runs: RunResult[] = [];
    const kept = new Map<string, PlotData[]>();
    for (const r of matrix) {
      try {
        const out = await runPlannedHeadless(r, pdk, cellEngine);
        if (keepsSweepPlots(ms, r)) kept.set(r.key, out.plots);
        runs.push(finishRun(pendingRun(r), measureAll(ms, contextOf(out.plots, r.sim, r.sources)), out.seconds));
      } catch (e) {
        if ((e as { install?: boolean }).install) missingEngine = true;
        runs.push({ ...pendingRun(r), status: "failed", message: (e as Error).message });
      }
    }
    runs = sweepWideSpecs(ms, matrix, runs, (k) => kept.get(k));
    const s = summarise(ms, runs);
    const limited = ms.filter((m) => m.min !== undefined || m.max !== undefined);
    const ok = runs.filter((r) => r.status === "ok" && limited.every((m) => !(m.id in r.values) || passes(m, r.values[m.id] ?? null))).length;
    const yieldPct = runs.length ? (100 * ok) / runs.length : 0;
    if (s.tone === "fail" || runs.some((r) => r.status === "failed")) failing = true;
    const rows = s.rows.map((row) => {
      const m = ms.find((x) => x.id === row.id)!;
      return { id: row.id, name: m.name, unit: unitOf(m), min: row.min, typ: row.typ, max: row.max, limits: { min: m.min, max: m.max }, status: row.status, passed: row.passed, failed: row.failed, worst: row.worst?.label ?? null, cpk: row.cpk, ...(row.note ? { note: `${row.note.label}: ${row.note.text}` } : {}) };
    });
    results.push({ cell: cell.name, testbench: tbName, engine: cellEngine, verdict: s.verdict, tone: s.tone, runs: runs.length, yield: yieldPct, rows, ...(effectiveCell.viewConfig ? { viewConfig: effectiveCell.viewConfig } : {}), ...(views.length ? { notes: views } : {}) });
    if (!a.flags.json) {
      io.out.push(`${cell.name}${several ? ` [${tbName}]` : ""}: ${s.verdict}`);
      for (const n of views) io.out.push(`  note: ${n}`);
      io.out.push(`  ${"spec".padEnd(24)} ${"min".padStart(11)} ${"typ".padStart(11)} ${"max".padStart(11)} ${"limits".padStart(18)} ${"Cpk".padStart(6)}  status`);
      for (const r of rows) {
        const f = (v: number | null) => (v === null ? "—" : formatValue(v, r.unit, 3)).padStart(11);
        const lim = `${r.limits.min !== undefined ? `≥${formatValue(r.limits.min, r.unit, 3)}` : ""}${r.limits.min !== undefined && r.limits.max !== undefined ? " " : ""}${r.limits.max !== undefined ? `≤${formatValue(r.limits.max, r.unit, 3)}` : ""}`;
        io.out.push(`  ${r.name.slice(0, 24).padEnd(24)} ${f(r.min)} ${f(r.typ)} ${f(r.max)} ${lim.padStart(18)} ${(r.cpk === null ? "—" : r.cpk.toFixed(2)).padStart(6)}  ${r.status.toUpperCase()}${r.status === "fail" && r.worst ? ` (worst: ${r.worst})` : ""}`);
        if (r.note) io.out.push(`    note: ${r.note}`);
      }
      io.out.push(`  yield ${yieldPct.toFixed(1)} % (${ok} of ${runs.length} runs meet every limit)`);
      for (const r of runs.filter((x) => x.status === "failed")) io.out.push(`  run failed: ${r.label}: ${r.message}`);
    }
  }
  const versions = await simulationVersions(project, pdk, flagEngine ?? benches[0].cell.sim.engine ?? "ngspice");
  const pins = await pinsHere(project, pdk);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failing, pdk: pdk.id, versions, ...(pins.length ? { pins } : {}), cells: results }, null, 2));
  else {
    for (const p of pins) io.out.push(`warning: ${p.title} ${p.fix}`);
  }
  return missingEngine && results.every((r) => r.runs > 0) && failing ? 2 : failing ? 1 : 0;
}

export function defaultShuttleForPdk(pdk: LoadedPdk, layout?: LayoutCell): string {
  return defaultShuttle(pdk, layout);
}

export function safeExportPath(outDir: string, rawName: string): string {
  const root = resolve(outDir);
  const clean = rawName
    .replace(/[/\\]+/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "") || "file";
  const target = resolve(root, clean);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new UsageError(`Refusing to write export outside output folder: ${rawName}`);
  }
  return target;
}

async function cmdExport(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const format = a.flags.format;
  const out = a.flags.out;
  if (format !== "spice" && format !== "xschem" && format !== "cace" && format !== "gds" && format !== "oasis" && format !== "lef" && format !== "lib" && format !== "lyp" && format !== "librelane" && format !== "tapeout") {
    throw new UsageError("--format must be spice, xschem, cace, gds, oasis, lef, lib, lyp, librelane or tapeout.");
  }
  if (typeof out !== "string") throw new UsageError("--out <dir> is required.");
  if ((a.flags.util !== undefined || a.flags.die !== undefined) && format !== "librelane") throw new UsageError("--util and --die set the outline LibreLane hardens to: use them with --format librelane.");
  // The package's layers for KLayout, and the Digital workspace's RTL for LibreLane: not per cell.
  if (format === "lyp" || format === "librelane") return exportProjectWide(format, a, io, project, pdk);
  if (a.flags.signoff && format !== "tapeout") throw new UsageError("--signoff runs the foundry decks for the tapeout bundle: use it with --format tapeout.");
  const minutes = a.flags.timeout === undefined ? 60 : Number(a.flags.timeout);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`--timeout takes the minutes each deck may run, like --timeout 120 (got "${String(a.flags.timeout)}").`);
  const outRoot = resolve(out);
  const cells = format === "tapeout" && typeof a.flags.cell !== "string" ? [tapeoutTopCell(project)] : pickCells(project, a.flags.cell);
  // CACE parameters are the specs: a cell without any has nothing to write (refused before the folder is made).
  const withSpecs = (c: Cell) => listTestbenches(c).some((t) => t.specs?.measurements.length);
  if (format === "cace" && !cells.some(withSpecs))
    throw new UsageError(typeof a.flags.cell === "string"
      ? `${a.flags.cell} has no specs to write as CACE parameters. Add specs to it first (the Specs panel in the app, set_specs for an agent), then export again.`
      : "No cell has specs to write as CACE parameters. Add specs to a cell first (the Specs panel in the app, set_specs for an agent), then export again.");
  const made = !existsSync(outRoot);
  mkdirSync(outRoot, { recursive: true });
  const written: string[] = [];
  const prechecks: { cell: string; pass: boolean; summary: string; failed: { id: string; label: string; detail: string }[] }[] = [];
  // What a format could not carry (a part xschem has no symbol for, an analysis it cannot run).
  const notes: string[] = [];
  const safe = (n: string) => n.replace(/[^A-Za-z0-9_-]+/g, "_") || "cell";
  // A refused export (a flag the layout cannot use, a deck that did not run) leaves no folder behind.
  try {
    for (const cell of cells) {
      if (format === "spice") {
        const text = buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: project.corner });
        const f = safeExportPath(outRoot, `${safe(cell.name)}.spice`);
        writeFileSync(f, text);
        written.push(f);
      } else if (format === "xschem") {
        for (const [name, text] of Object.entries(exportXschem(cell, env))) {
          const f = safeExportPath(outRoot, name);
          writeFileSync(f, text);
          written.push(f);
        }
        const left = xschemLeftOut(cell, env);
        if (left) notes.push(`${cell.name}: ${left}`);
      } else if (format === "gds" || format === "oasis") {
        const layout = cellLayout(cell, layoutCircuit(cell, env).circuit, pdk, a.dir);
        const f = safeExportPath(outRoot, `${safe(cell.name)}.${format === "gds" ? "gds" : "oas"}`);
        writeFileSync(f, format === "gds" ? exportGds(layout, { pdk }) : exportOasis(layout, { pdk }));
        written.push(f);
      } else if (format === "lef") {
        const layout = cellLayout(cell, layoutCircuit(cell, env).circuit, pdk, a.dir);
        const f = safeExportPath(outRoot, `${safe(cell.name)}.lef`);
        writeFileSync(f, generateLef(layout, { pdk, pinDirections: cellPinDirections(cell) }));
        written.push(f);
      } else if (format === "lib") {
        const layout = generateLayoutFromCell(layoutCircuit(cell, env).circuit, { pdk }, constraintsOf(cell));
        const lib = characterizeLibertyAnalytical({ pdk, cellName: safe(cell.name), layout });
        const f = safeExportPath(outRoot, `${safe(cell.name)}.lib`);
        writeFileSync(f, generateLiberty(lib));
        written.push(f);
      } else if (format === "tapeout") {
        const circuit = layoutCircuit(cell, env).circuit;
        const layout = cellLayout(cell, circuit, pdk, a.dir);
        const shuttle = typeof a.flags.shuttle === "string" ? a.flags.shuttle : defaultShuttleForPdk(pdk, layout);
        const str = (k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
        const uses = str("uses") ? Object.fromEntries(str("uses")!.split(",").map((kv) => kv.split("=")).map(([k, ...v]) => [k.trim(), v.join("=").trim()])) : undefined;
        const clockMHz = str("clock") !== undefined ? Number(str("clock")) : undefined;
        if (clockMHz !== undefined && !(clockMHz > 0 && Number.isFinite(clockMHz))) throw new UsageError("--clock takes the clock's frequency in MHz, a number above 0 (for example --clock 50).");
        const usesProblem = uses ? pinUsesProblem(layout, uses) : null;
        if (usesProblem) throw new UsageError(`--uses: ${usesProblem}`);
        // --signoff: the package's DRC and LVS decks on this layout, for the precheck.
        const decks = signoffChecks(pdk).filter((c) => c.kind === "drc" || c.kind === "lvs");
        const deckReports = a.flags.signoff ? await runDecks(buildSignoffJobs(decks.map((c) => c.check), { pdk, layout, circuit }), pdk, minutes * 60_000, a) : undefined;
        const signoff = deckReports
          ? deckReports.map((r, i) => {
              // A deck that could not run (its program missing, a timeout) is a setup problem, not a finding.
              if (r.status !== "ran") throw new UsageError(`${decks[i].title} did not run: ${r.summary}${r.fix ? ` ${r.fix}` : ""}`);
              return { check: r.check, status: r.status, clean: r.clean, summary: r.summary };
            })
          : undefined;
        // The design's own supply and ground (as MCP export_design and the app's tapeout dialog give them).
        const supply = (circuit.globals ?? [])[0];
        const bundle = buildTapeoutBundle({
          shuttle,
          pdk,
          layout,
          circuit,
          benchSources: benchSources(cell, env),
          ...(supply ? { powerNets: [supply, circuit.ground ?? "0"] as [string, string] } : {}),
          lvs: runLvs(circuit, layout, { pdk }),
          macroChecks: projectMacroPrechecks(a.dir, layout, pdk, circuit.ground ?? "0"),
          lefOptions: { pinDirections: cellPinDirections(cell) },
          ...(cell.specs?.measurements.length ? { caceYaml: toCaceYaml(cell, pdk) } : {}),
          ...(str("top") ? { top: str("top") } : {}),
          ...(str("title") ? { project: str("title") } : {}),
          ...(str("author") ? { author: str("author") } : {}),
          ...(str("description") ? { description: str("description") } : {}),
          ...(uses ? { pinUses: uses } : {}),
          ...(clockMHz !== undefined ? { clockHz: clockMHz * 1e6 } : {}),
          ...(signoff?.length ? { signoff } : {}),
          // What made it: this app, the PDK, the cell's simulator and the decks' programs (core/version-pins.ts).
          versions: { ...(await simulationVersions(project, pdk, cell.sim.engine ?? "ngspice")), ...(deckReports ? { tools: signoffVersions(pdk, deckReports.flatMap((r) => r.tools ?? [])).tools } : {}) },
        });
        if (a.flags.unpack) {
          // The files themselves (a shuttle's project repository takes them as they are).
          for (const [path, bytes] of Object.entries(bundle.files)) {
            const dest = resolve(outRoot, path);
            if (relative(outRoot, dest).startsWith("..") || isAbsolute(relative(outRoot, dest))) throw new UsageError(`Refusing to write ${path} outside the output folder.`);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, bytes);
            written.push(dest);
          }
        } else {
          const f = safeExportPath(outRoot, `${safe(cell.name)}-tapeout-${bundle.manifest.shuttle.id}.zip`);
          writeFileSync(f, bundle.zipBytes);
          written.push(f);
        }
        notes.push(...bundle.notes);
        if (!a.flags.json) for (const i of bundle.precheck.items.filter((x) => x.status === "fail")) io.out.push(`precheck failed: ${i.label}: ${i.detail}`);
        // The bundle is written either way; with --json a script sees the precheck too.
        prechecks.push({ cell: cell.name, pass: bundle.precheck.pass, summary: bundle.precheck.summary, failed: bundle.precheck.items.filter((x) => x.status === "fail").map(({ id, label, detail }) => ({ id, label, detail })) });
      } else {
        if (!withSpecs(cell)) continue;
        const f = safeExportPath(outRoot, cells.length === 1 ? "cace.yaml" : `${safe(cell.name)}.cace.yaml`);
        writeFileSync(f, toCaceYaml(cell, pdk));
        written.push(f);
        // The testbench each parameter names as its template: the cell's xschem schematic with that testbench's analyses.
        for (const tb of cellPerTestbench(cell)) {
          for (const [name, text] of Object.entries(exportXschem(tb.cell, env))) {
            const targetName = name === `${cell.name}.sch` ? caceTemplateName(cell, tb.name) : name;
            const target = safeExportPath(outRoot, targetName);
            writeFileSync(target, text);
            written.push(target);
          }
        }
      }
    }
  } catch (e) {
    if (made) rmSync(outRoot, { recursive: true, force: true });
    throw e;
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, format, files: [...new Set(written)], ...(prechecks.length ? { precheck: prechecks } : {}), ...(notes.length ? { notes } : {}) }, null, 2));
  else io.out.push(...[...new Set(written)].map((f) => `wrote ${f}`), ...notes.map((n) => `note: ${n}`), `${new Set(written).size} files`);
  return 0;
}

/** `export --format lyp|librelane`: files of the package or the project's RTL, written once. */
function exportProjectWide(format: "lyp" | "librelane", a: Args, io: Io, project: Project, pdk: LoadedPdk): number {
  const outRoot = resolve(a.flags.out as string);
  let files: Record<string, string>;
  const notes: string[] = [];
  let run: string | undefined;
  if (format === "lyp") files = { [`${pdk.id}.lyp`]: klayoutLayerProperties(pdk) };
  else {
    const input = projectHardenInput(project.digital);
    if (!input) throw new UsageError("The project has no RTL in its Digital workspace. Write or import the Verilog there (rtl/), then export again.");
    const top = typeof a.flags.top === "string" ? a.flags.top : input.top;
    if (!top) throw new UsageError("No top module found in the RTL. Name it with --top <module>.");
    const num = (k: string) => (a.flags[k] === undefined ? undefined : Number(a.flags[k]));
    const clockMHz = num("clock") ?? project.digital?.clockMHz;
    if (clockMHz !== undefined && !(clockMHz > 0)) throw new UsageError("--clock takes the clock's frequency in MHz, a number above 0 (for example --clock 50).");
    const util = num("util");
    if (util !== undefined && !(util > 0 && util < 1)) throw new UsageError(`--util is the cells' share of the core, between 0 and 1, like --util 0.5 (got ${String(a.flags.util)}).`);
    let dieUm: [number, number] | undefined;
    if (a.flags.die !== undefined) {
      const m = /^\s*([0-9.]+)\s*(?:[xX×]\s*([0-9.]+))?\s*$/.exec(String(a.flags.die));
      const w = m ? Number(m[1]) : NaN, h = m?.[2] ? Number(m[2]) : w;
      const problem = Number.isFinite(w) && Number.isFinite(h) ? dieSizeProblem(w, h) : "it is not a size";
      if (problem) throw new UsageError(`--die takes the outline in µm, W or WxH like --die 100x80 (${problem}).`);
      dieUm = [w, h];
    }
    if (util !== undefined && dieUm) throw new UsageError("Give the outline one way: --util (sized from the cells) or --die WxH (fixed).");
    try {
      const d = librelaneDesign({ pdk, verilog: input.verilog, top, ...(input.sdc ? { sdc: input.sdc } : {}), ...(clockMHz !== undefined ? { clockMHz } : {}), ...(util !== undefined ? { utilization: util } : {}), ...(dieUm ? { dieUm } : {}) });
      files = d.files;
      notes.push(...d.notes);
      run = librelaneCommand(d.config);
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  }
  const written: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    const dest = resolve(outRoot, path);
    const rel = relative(outRoot, dest);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new UsageError(`Refusing to write ${path} outside the output folder.`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
    written.push(dest);
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, format, files: written, ...(run ? { run } : {}), ...(notes.length ? { notes } : {}) }, null, 2));
  else io.out.push(...written.map((f) => `wrote ${f}`), ...notes.map((n) => `note: ${n}`), ...(run ? [`run it in ${outRoot}: ${run}`] : []), `${written.length} files`);
  return 0;
}

function cmdMigrate(a: Args, io: Io): number {
  const { project, pdk } = load(a.dir);
  const to = a.flags.to;
  const out = a.flags.out;
  if (typeof to !== "string") throw new UsageError("--to <pdkId> is required.");
  if (typeof out !== "string") throw new UsageError("--out <dir> is required.");
  if (!listPdkIds().includes(to)) throw new UsageError(`No installed PDK "${to}". Installed: ${listPdkIds().join(", ")}.`);
  const target = loadPdk(to);
  const res = migrateProjectPdk(project, pdk, target, { scaleVoltages: !a.flags["no-scale-voltages"], preserveAspectRatio: !a.flags["keep-widths"] });
  mkdirSync(out, { recursive: true });
  const files = writeProjectDir(out, res.project);
  writeFileSync(join(out, "migration-report.json"), JSON.stringify({ from: pdk.id, to, report: res.report, warnings: res.warnings }, null, 2) + "\n");
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, from: pdk.id, to, files, report: res.report, warnings: res.warnings }, null, 2));
  else {
    io.out.push(`Migrated "${project.name}" from ${pdk.manifest.name} to ${target.manifest.name} → ${out}`);
    for (const e of res.report.filter((x) => x.kind === "device")) io.out.push(`  ${`${e.cell}/${e.part}`.padEnd(24)} ${e.from} → ${e.to}${e.changes.length ? `  (${e.changes.join("; ")})` : ""}`);
    for (const w of res.warnings) io.out.push(`  warning: ${w}`);
  }
  return 0;
}

/** `pdk check`: a PDK package's findings, each with where in pdk.json and what to do; exit 1 on any error. `pdk import`: a package started from the foundry's files. */
function cmdPdk(a: Args, io: Io): number {
  if (a.dir === "import") return cmdPdkImport(a, io);
  if (a.dir !== "check") throw new UsageError(`Use "pdk check <pdkId | packageDir>" or "pdk import <packageDir> --lyt file.lyt".`);
  const importOnly = ["lyt", "lyp", "map", "symbols", "models", "id", "name", "supply", "force"].find((k) => a.flags[k] !== undefined);
  if (importOnly) throw new UsageError(`pdk check does not take --${importOnly}: it belongs to pdk import.`);
  const target = a.rest[0];
  if (!target) throw new UsageError(`Name the package: pdk check ${listPdkIds().join("|")}, or a folder holding pdk.json.`);
  const file = pdkJsonOf(target);
  if (!file) throw new UsageError(`No PDK package "${target}". Give an installed id (${listPdkIds().join(", ")}) or a folder holding pdk.json.`);
  const r = checkPdkPackage(file);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: r.ok, id: r.id ?? null, file: r.file, installed: r.installed, ...(r.dataDir ? { dataDir: r.dataDir } : {}), errors: r.errors, warnings: r.warnings, findings: r.findings }, null, 2));
  else {
    for (const x of r.findings) io.out.push(`${x.severity === "error" ? "error  " : "warning"} ${x.path || "(file)"}: ${x.message}\n        ${x.fix}`);
    io.out.push(`${r.id ?? file}: ${r.errors} error${r.errors === 1 ? "" : "s"}, ${r.warnings} warning${r.warnings === 1 ? "" : "s"}${r.installed ? "" : " (data not installed)"}`);
  }
  return r.ok ? 0 : 1;
}

/** `pdk import`: writes the package, prints what was filled and what is left, then the check's findings. */
function cmdPdkImport(a: Args, io: Io): number {
  const dir = a.rest[0];
  if (!dir) throw new UsageError("Name the package folder: pdk import <packageDir> --lyt file.lyt --symbols dir --models dir.");
  if (a.rest.length > 1) throw new UsageError(`pdk import takes one folder, not "${a.rest.slice(1).join(" ")}".`);
  const str = (k: string): string | undefined => {
    const v = a.flags[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new UsageError(`--${k} needs a value.`);
    return v;
  };
  const supplyText = str("supply");
  const supply = supplyText === undefined ? undefined : Number(supplyText);
  if (supplyText !== undefined && !(Number.isFinite(supply) && supply! > 0)) throw new UsageError(`--supply is the core voltage in volts, such as 1.8 (got "${supplyText}").`);
  let r;
  try {
    r = runPdkImport({ dir, lyt: str("lyt"), lyp: str("lyp"), map: str("map"), symbols: str("symbols"), models: str("models"), id: str("id"), name: str("name"), supply, force: a.flags.force === true });
  } catch (e) {
    if (e instanceof PdkImportError) throw new UsageError(e.message);
    throw e;
  }
  const { report, check } = r;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: check.ok, dir: r.dir, id: report.id, written: r.written, report, check: { errors: check.errors, warnings: check.warnings, findings: check.findings } }, null, 2));
    return check.ok ? 0 : 1;
  }
  io.out.push(`Wrote ${r.dir} (${r.written.length} files).`);
  for (const f of report.filled) io.out.push(`filled  ${f}`);
  for (const l of report.layers) io.out.push(`layer   ${l.layer.padEnd(10)} ${l.gds.join("/").padEnd(7)} ${l.from}`);
  for (const d of report.devices) io.out.push(`device  ${d.id.padEnd(18)} ${d.kind.padEnd(10)} ${d.pins.join(" ")}${d.notes.length ? `\n        ${d.notes.join("\n        ")}` : ""}`);
  for (const s of report.skipped) io.out.push(`skipped ${s.file}.sym: ${s.why}`);
  if (report.unmapped.length) io.out.push(`note: ${report.unmapped.length} drawn layers of the .lyp have no layout layer (markers, fill, …) and are left out.`);
  for (const p of report.problems) io.out.push(`note: ${p}`);
  for (const l of report.left) io.out.push(`left    ${l.what}: ${l.fix}`);
  for (const x of check.findings.filter((f) => f.severity === "error")) io.out.push(`error   ${x.path || "(file)"}: ${x.message}\n        ${x.fix}`);
  io.out.push(`${report.id}: ${check.errors} error${check.errors === 1 ? "" : "s"}, ${check.warnings} warning${check.warnings === 1 ? "" : "s"} (pdk check ${r.dir} lists them all)`);
  return check.ok ? 0 : 1;
}

/** Reads a GDS / OASIS file as the layout editor would: the layers it cannot map, with what to do, and the built-in DRC. */
function cmdImportGds(a: Args, io: Io): number {
  const file = resolve(a.dir);
  if (!existsSync(file)) throw new UsageError(`There is no file ${file}. Give the path of a .gds or .oas file.`);
  const into = typeof a.flags.project === "string" ? load(a.flags.project) : null;
  if (!into && (a.flags.into !== undefined || a.flags.save !== undefined)) throw new UsageError("--into and --save read the file into a project's cell: give --project <dir> too.");
  if (into && typeof a.flags.into !== "string") throw new UsageError(`Say which cell the layout is of: --into ${into.project.cells.map((c) => c.name).join("|")}.`);
  const target = into ? pickCells(into.project, a.flags.into)[0] : null;
  if (!into && typeof a.flags.pdk !== "string") throw new UsageError(`Say which PDK the file is for: --pdk ${listPdkIds().join("|")}, or --project <dir> --into <cell> to read it into a project.`);
  if (!into && !listPdkIds().includes(a.flags.pdk as string)) throw new UsageError(`No PDK "${a.flags.pdk}". Installed: ${listPdkIds().join(", ")}.`);
  const pdk = into ? into.pdk : loadPdk(a.flags.pdk as string);
  const map: Record<string, LayerName> = {};
  if (typeof a.flags.map === "string") {
    for (const m of a.flags.map.split(",").map((x) => x.trim()).filter(Boolean)) {
      const [from, to] = m.split("=");
      if (!from || !to) throw new UsageError(`--map takes layer/datatype=LAYER pairs, like 81/4=MET2 (got "${m}").`);
      map[from.trim()] = to.trim().toUpperCase() as LayerName;
    }
  }
  let r: GdsImport;
  try {
    r = importGds(new Uint8Array(readFileSync(file)), pdk, { ...(typeof a.flags.cell === "string" ? { cell: a.flags.cell } : {}), map });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const left = r.unmapped.reduce((n, u) => n + u.texts, 0);
  if (into && target && a.flags.save) writeProjectDir(resolve(a.flags.project as string), { ...into.project, cells: into.project.cells.map((c) => (c === target ? { ...c, layout: r.layout } : c)) });
  // Read into a cell with a schematic: compared with it, as MCP import_gds does.
  let lvs: { clean: boolean; verdict?: string; summary: string } | undefined;
  if (into && target?.parts.length) {
    try {
      const l = runLvs(layoutCircuit(target, into.env).circuit, r.layout, { pdk });
      lvs = { clean: l.clean, verdict: l.verdict, summary: l.summary };
    } catch (e) {
      lvs = { clean: false, summary: `LVS did not run: ${(e as Error).message}` };
    }
  }
  const failed = !!left || r.drc.length > 0 || lvs?.clean === false;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: !failed, cell: r.top, cells: r.cells, shapes: r.layout.shapes.length, placements: r.layout.refs?.length ?? 0, ...(r.packageCells.length ? { packageCells: r.packageCells } : {}), pins: r.layout.pins.map((p) => p.name), unmapped: r.unmapped, regenerated: r.regenerated, slanted: r.slanted, drc: r.drc.map((v) => ({ rule: v.rule, layer: v.layer, message: v.message, fix: v.fix, bbox: v.bbox })), ...(target ? { into: target.name, saved: !!a.flags.save } : {}), ...(lvs ? { lvs } : {}) }, null, 2));
  } else {
    io.out.push(r.summary);
    if (target) io.out.push(a.flags.save ? `  saved as the layout of ${target.name}` : `  not saved: add --save to keep it as the layout of ${target.name}`);
    if (lvs) io.out.push(`  LVS against ${target!.name}'s schematic: ${lvs.summary}`);
    for (const u of r.unmapped) io.out.push(`  unmapped  ${u.layer}/${u.datatype}${u.name ? ` (${u.name})` : ""}: ${u.fix}`);
    for (const u of r.regenerated) io.out.push(`  derived   ${u.layer}/${u.datatype} (${u.name}): ${u.fix}`);
    for (const v of r.drc.slice(0, 50)) io.out.push(`  DRC       ${v.message}
            ${v.fix}`);
    if (r.drc.length > 50) io.out.push(`  … and ${r.drc.length - 50} more DRC violations (use --json for all of them)`);
  }
  return failed ? 1 : 0;
}

/**
 * `import-xschem`: xschem schematics into the project as cells. The `.sym` files given (or in a
 * folder given) place the hierarchical blocks' pins; a symbol a schematic uses that was not
 * given is looked for under each `--lib` folder (as xschem's library path), so a standard cell's
 * pins are where xschem draws them. Standard cells become the package's own subcircuits.
 */
function cmdImportXschem(a: Args, io: Io): number {
  const dir = resolve(a.dir);
  const isNew = !existsSync(join(dir, "project.json"));
  if (isNew && typeof a.flags.pdk !== "string") throw new UsageError(`${dir} holds no project yet. Start one with --pdk ${listPdkIds().join("|")}.`);
  if (isNew && !listPdkIds().includes(a.flags.pdk as string)) throw new UsageError(`No PDK "${a.flags.pdk}". Installed: ${listPdkIds().join(", ")}.`);
  const { project, pdk } = isNew
    ? (() => {
        const pdk = loadPdk(a.flags.pdk as string);
        const project: Project = { format: "latchworks.project/0", name: dir.split(/[\\/]/).pop() || "design", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] };
        return { project, pdk };
      })()
    : load(dir);
  const libs = typeof a.flags.lib === "string" ? a.flags.lib.split(new RegExp(`[,${delimiter === ";" ? ";" : ":"}]`)).filter(Boolean) : [];
  let res: XschemImportResult;
  try {
    res = importXschemInto(project, pdk, readXschemFiles(a.rest, libs));
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  mkdirSync(dir, { recursive: true });
  writeProjectDir(dir, res.project, { prune: false });
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, cells: res.cells.map((c) => ({ name: c.name, parts: c.parts.filter((p) => p.kind !== "label" && p.kind !== "gnd").length })), libraries: res.libraries, warnings: res.warnings }, null, 2));
  else {
    io.out.push(`Imported ${res.cells.map((c) => c.name).join(", ")} into ${dir}${res.libraries.length ? `, with ${res.libraries.length} standard cell${res.libraries.length === 1 ? "" : "s"}` : ""}.`);
    for (const w of res.warnings) io.out.push(`  ${w}`);
  }
  return 0;
}

/**
 * The layout sign-off, density and export work on: the cell's saved one (a chip, a core in a
 * harness, blocks composed in rows, hand edits, dummy fill), else one generated from its schematic.
 */
/**
 * The cell's saved layout, else a generated one (a block that is a hardened macro of the project
 * placed as the macro). With the project folder, the files of every macro it places are handed to
 * the exporter and the decks.
 */
function cellLayout(cell: Cell, circuit: Circuit, pdk: LoadedPdk, dir?: string): LayoutCell {
  const macros = dir ? projectMacroCells(dir, pdk).cells : {};
  const layout = cell.layout ?? generateLayoutFromCell(circuit, { pdk }, { ...constraintsOf(cell), ...(Object.keys(macros).length ? { blockLayouts: macros } : {}) });
  if (dir) provideMacroFiles(dir, layout, pdk);
  return layout;
}

/** `--pads S:analog:in,S:vdd,E:output:out:c2p_en=en`: side, pad kind, the core net and other core pins. */
function parsePads(spec: string): PadRequest[] {
  return spec.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [side, kind, net, ...rest] = part.split(":");
    const S = side?.toUpperCase() as PadSide;
    if (!PAD_SIDES.includes(S) || !kind) throw new UsageError(`--pads takes side:kind[:net], like S:analog:in,E:vdd (got "${part}"). Sides: ${PAD_SIDES.join(", ")}.`);
    const nets: Record<string, string> = {};
    for (const r of rest) {
      const [pin, n] = r.split("=");
      if (!pin || !n) throw new UsageError(`--pads: "${r}" in "${part}" should be pin=net, like c2p_en=en.`);
      nets[pin] = n;
    }
    return { side: S, kind, ...(net ? { net } : {}), ...(rest.length ? { nets } : {}) };
  });
}

/**
 * Pad ring and seal ring around a cell's layout (its saved layout, else the one generated from
 * its schematic): places the package's I/O pads, corners and fillers, wires the core's pins to
 * them, draws the seal ring, checks it (built-in DRC, built-in LVS with the ring check, and the
 * foundry decks with --check), writes the GDS to --out and, with --save, stores the chip as the
 * cell's layout. --remove puts the core back. Exit 1 when a check fails.
 */
async function cmdPadring(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Draw a schematic first.");
  if (a.flags.save && a.flags.remove) throw new UsageError("Use --save or --remove, not both.");
  if (a.flags.remove) {
    if (!cell.layout?.chip) throw new UsageError(`${cell.name} has no saved pad ring to remove.`);
    const core = removePadRing(cell.layout);
    writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: core } : c)) });
    io.out.push(a.flags.json ? JSON.stringify({ ok: true, cell: cell.name, removed: true }, null, 2) : `${cell.name}: removed the pad ring and seal ring; the core layout is the cell's layout again.`);
    return 0;
  }
  const info = chipFinishing(pdk);
  if (!info.padRing) throw new UsageError(info.padRingNote!);
  const { circuit } = layoutCircuit(cell, env);
  // A core saved before layouts carried supply pins gets them on its rails (nothing redrawn).
  const inner = cell.layout ? coreForWrapper(cell.layout, "pad ring") : null;
  if (cell.layout && !inner) throw new UsageError(`${cell.name} is placed in a ${wrapperName(cell.layout)}. Take the core out first (harness --remove), then put the pad ring around it.`);
  const core = inner ? addSupplyPins(inner, supplyNets(circuit)).layout : generateLayoutFromCell(circuit, { pdk }, constraintsOf(cell));
  if (!core.devices.length && !core.refs?.length) throw new UsageError(`${cell.name} has no layout to put a pad ring around. Draw a schematic with devices first.`);
  const supplies = { ...(typeof a.flags.supply === "string" ? { supply: a.flags.supply } : {}), ...(typeof a.flags.ground === "string" ? { ground: a.flags.ground } : {}) };
  const pads = typeof a.flags.pads === "string" ? parsePads(a.flags.pads) : suggestPads(core, pdk, supplies);
  let die: { width: number; height: number } | undefined;
  if (a.flags.die !== undefined) {
    const m = /^(\d+(?:\.\d+)?)(?:x(\d+(?:\.\d+)?))?$/i.exec(String(a.flags.die));
    if (!m) throw new UsageError(`--die takes the die size in µm, like --die 1000 or --die 1200x900 (got "${String(a.flags.die)}").`);
    die = { width: Math.round(Number(m[1]) * 1000), height: Math.round(Number(m[2] ?? m[1]) * 1000) };
    const size = dieSizeProblem(die.width, die.height);
    if (size) throw new UsageError(size);
  }
  let ring;
  try {
    ring = generatePadRing(core, pdk, { pads, ...supplies, ...(die ? { die } : {}), ...(a.flags["no-seal"] ? { sealRing: false } : {}) });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const chip = ring.layout;
  const drc = runDrc(chip);
  const lvs = runLvs(circuit, chip, { pdk });
  const reports = await runDecks(buildSignoffJobs(wantedChecks(a, pdk) as Parameters<typeof buildSignoffJob>[0][], { pdk, layout: chip, circuit }), pdk, 3_600_000, a);
  let file: string | undefined;
  if (a.flags.out !== undefined) {
    if (typeof a.flags.out !== "string") throw new UsageError("--out <dir> needs a folder.");
    const root = resolve(a.flags.out);
    mkdirSync(root, { recursive: true });
    file = safeExportPath(root, `${chip.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "chip"}.gds`);
    writeFileSync(file, exportGds(chip, { pdk }));
  }
  if (a.flags.save) writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: chip } : c)) });
  const failing = drc.length > 0 || !lvs.clean || reports.some((r) => r.status === "failed" || (r.status === "ran" && !r.clean));
  const missing = reports.some((r) => r.status === "missing");
  const w = (ring.die.x2 - ring.die.x1) / 1000, h = (ring.die.y2 - ring.die.y1) / 1000;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: !failing && !missing, cell: cell.name, chip: chip.name, die: { width: w, height: h }, sealRing: chip.chip?.sealRing ?? false, pads: chip.chip?.pads.map((p) => ({ id: p.id, kind: p.kind, side: p.side, net: p.bond })) ?? [], notes: ring.notes, builtin: { drc: drc.length, lvs: lvs.clean, lvsSummary: lvs.summary }, reports: reports.map(({ log: _log, ...r }) => r), ...(file ? { file } : {}), saved: !!a.flags.save }, null, 2));
  } else {
    io.out.push(`${chip.name}: ${w} × ${h} µm die, ${chip.chip?.pads.length ?? 0} pads${chip.chip?.sealRing ? ", seal ring" : ", no seal ring"}`);
    for (const p of chip.chip?.pads ?? []) io.out.push(`  ${p.id.padEnd(8)} ${p.kind.padEnd(8)} ${p.bond}`);
    for (const n of ring.notes) io.out.push(`  note: ${n}`);
    io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "clean"}`);
    for (const v of drc.slice(0, 10)) io.out.push(`    ${v.message} ${v.fix}`);
    io.out.push(`  Built-in LVS: ${lvs.summary}`);
    for (const r of reports) {
      io.out.push(`  ${r.summary}${r.fix ? ` ${r.fix}` : ""}`);
      if (r.note) io.out.push(`    ${r.note}`);
      for (const v of r.findings.slice(0, 10)) io.out.push(`    ${signoffFindingLine(v)}`);
      if (r.findings.length > 10) io.out.push(`    and ${r.findings.length - 10} more; use --json for all of them`);
    }
    if (!info.sealRing && info.sealRingNote) io.out.push(`  ${info.sealRingNote}`);
    if (file) io.out.push(`  wrote ${file}`);
    io.out.push(a.flags.save ? `  saved as the layout of ${cell.name}; export, signoff and tapeout use it (padring --remove puts the core back)` : "  not saved; add --save to keep it as the cell's layout");
  }
  return failing ? 1 : missing ? 2 : 0;
}

/**
 * Places another cell of the project in a cell's layout as a sub-cell (--child, with its
 * lower-left corner at --at; default: to the right of what is there), copies a placement into
 * rows and columns (--id with --array RxC; the pitch defaults to the cell's size plus its
 * layers' spacing, and --nets values may hold {r}, {c}, {i}), or removes one (--delete). Prints
 * the built-in DRC and LVS of the result; --save stores it as the cell's layout. Exit 1 when the
 * result has more DRC violations than before.
 */
/**
 * Routes the open connections of a cell's layout (its saved one, else a generated one) with the
 * assisted router, shortest first: what joins placed blocks after `place`. Exit 1 when one stays open.
 */
function cmdRoute(a: Args, io: Io): number {
  const { project, pdk, env } = load(a.dir);
  const [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Draw a schematic first.");
  const { circuit } = layoutCircuit(cell, env);
  const start = cell.layout ?? generateLayoutFromCell(circuit, { pdk }, constraintsOf(cell));
  if (wrapsCore(start)) throw new UsageError(`${cell.name}'s layout is placed in a ${wrapperName(start)}; route its core cell instead.`);
  const list = (k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string).split(",").map((x) => x.trim()).filter(Boolean) : undefined);
  const layers = list("layers")?.map((l) => l.toUpperCase() as LayerName);
  const stack = new Set(Object.keys(start.rules.minWidth));
  for (const l of layers ?? []) if (!stack.has(l)) throw new UsageError(`--layers: ${l} is not a layer of ${pdk.manifest.name}'s layout. Use MET1, MET2, ...`);
  const nets = list("nets");
  const r = routeOpenNets(start, { ...(nets ? { nets } : {}), ...(layers ? { layers } : {}) });
  const drc = runDrc(r.layout);
  const lvs = runLvs(circuit, r.layout, { pdk });
  if (a.flags.save) writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: r.layout } : c)) });
  const length = r.routed.reduce((s, x) => s + x.lengthNm, 0);
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: !r.failed.length, cell: cell.name, routed: r.routed.length, lengthUm: length / 1000, open: r.failed.map((f) => ({ net: f.net, fromUm: [f.from.x / 1000, f.from.y / 1000], toUm: [f.to.x / 1000, f.to.y / 1000], why: f.why })), notes: r.notes, saved: !!a.flags.save, builtin: { drc: drc.length, lvsClean: lvs.clean, lvs: lvs.summary } }, null, 2));
  } else {
    io.out.push(`${cell.name}: routed ${r.routed.length} open connection${r.routed.length === 1 ? "" : "s"} (${length / 1000} µm)`);
    for (const n of r.notes) io.out.push(`  ${n}`);
    for (const f of r.failed) io.out.push(`  left open: ${f.net}: ${f.why}`);
    io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "clean"}`);
    io.out.push(`  Built-in LVS: ${lvs.summary}`);
    io.out.push(a.flags.save ? `  saved as the layout of ${cell.name}` : "  not saved; add --save to keep it as the cell's layout");
  }
  return r.failed.length ? 1 : 0;
}

function cmdPlace(a: Args, io: Io): number {
  const { project, pdk, env } = load(a.dir);
  const [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Draw a schematic first.");
  const str = (k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
  const pair = (k: string): { x: number; y: number } | undefined => {
    const v = str(k);
    if (v === undefined) return undefined;
    const [x, y] = v.split(",").map(Number);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new UsageError(`--${k} takes two numbers in µm, like --${k} 12.5,0.`);
    if (Math.abs(x) > MAX_DIE_UM || Math.abs(y) > MAX_DIE_UM) throw new UsageError(`--${k} ${v} is past any die (at most ${MAX_DIE_UM} µm): give µm on the chip, like --${k} 12.5,0.`);
    return { x: Math.round(x * 1000), y: Math.round(y * 1000) };
  };
  const nets = (): Record<string, string> | undefined => {
    const v = str("nets");
    if (v === undefined) return undefined;
    const out: Record<string, string> = {};
    for (const part of v.split(",").map((x) => x.trim()).filter(Boolean)) {
      const [k, n] = part.split("=");
      if (!k || !n) throw new UsageError(`--nets: "${part}" should be childNet=net, like out=n1.`);
      out[k] = n;
    }
    return out;
  };
  const { circuit } = layoutCircuit(cell, env);
  const layoutOf = (c: typeof cell) => c.layout ?? generateLayoutFromCell(layoutCircuit(c, env).circuit, { pdk }, constraintsOf(c));
  const start = layoutOf(cell);
  const modes = [str("child") !== undefined, str("array") !== undefined, str("delete") !== undefined].filter(Boolean).length;
  if (modes !== 1) throw new UsageError("place needs one of --child <cell> (place it), --id <name> --array RxC (copy a placement), or --delete <name> (remove one).");
  let next: LayoutCell;
  let what: string;
  let added: string[] = [];
  try {
    if (str("child") !== undefined) {
      // A hardened macro of the project (macros/<name>/) is placed as its abstract, with access stubs to its pins.
      const macro = projectMacroCells(a.dir, pdk).cells[str("child")!];
      const [child] = macro ? [project.cells.find((c) => c.name === str("child"))] : pickCells(project, str("child"));
      if (child === cell) throw new UsageError(`${cell.name} cannot be placed inside itself. Pick another cell with --child.`);
      const rot = Number(str("rot") ?? 0);
      if (![0, 90, 180, 270].includes(rot)) throw new UsageError("--rot must be 0, 90, 180 or 270.");
      const def = macro ?? layoutOf(child!);
      const at = pair("at") ?? null;
      // A macro's pins take the nets of the schematic's block of it (by port name), unless --nets says otherwise.
      const place = { ...(str("id") ? { id: str("id")! } : {}), ...(nets() ? { nets: nets()! } : {}), rot: rot as 0 | 90 | 180 | 270, mirror: !!a.flags.mirror, ...(child ? { source: child.id } : {}) };
      const r = macro ? placeMacro(start, macro, at, layoutCircuit(cell, env).circuit, place) : placeSubcell(start, def, at ?? { x: start.bbox.x2 + (start.devices.length || start.refs?.length ? 10 * start.lambda : 0), y: start.bbox.y1 }, place);
      next = r.layout;
      added = [r.id];
      what = `placed ${macro ? "the hardened macro " : ""}${def.name} as ${r.id}${macro ? " with access stubs to its pins (route them with cli route)" : ""}`;
    } else if (str("array") !== undefined) {
      const id = str("id");
      if (!id) throw new UsageError(`--array needs --id <placement>. Placed cells: ${start.refs?.map((r) => r.id).join(", ") || "none"}.`);
      const m = /^(\d+)x(\d+)$/i.exec(str("array")!);
      if (!m) throw new UsageError("--array takes rows x columns, like --array 2x4.");
      const pitch = pair("pitch") ?? defaultRefPitch(start, id);
      const r = arrayRef(start, id, Number(m[1]), Number(m[2]), pitch.x, pitch.y, { ...(nets() ? { nets: nets()! } : {}), ...(str("names") ? { name: str("names")! } : {}) });
      next = r.layout;
      added = r.added;
      what = `arrayed ${id} into ${m[1]} x ${m[2]} at a ${pitch.x / 1000} x ${pitch.y / 1000} µm pitch`;
    } else {
      next = removeRef(start, str("delete")!);
      what = `removed ${str("delete")}`;
    }
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError((e as Error).message);
  }
  const far = layoutExtentProblem(next);
  if (far) throw new UsageError(far);
  const before = runDrc(start).length;
  const drc = runDrc(next);
  const lvs = runLvs(circuit, next, { pdk });
  if (a.flags.save) writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: next } : c)) });
  const placements = (next.refs ?? []).map((r) => ({ id: r.id, cell: r.cell, xUm: r.x / 1000, yUm: r.y / 1000, rot: r.rot, mirror: !!r.mirror, nets: r.nets ?? {} }));
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: drc.length <= before, cell: cell.name, action: what, added, saved: !!a.flags.save, placements, builtin: { drc: drc.length, drcBefore: before, lvsClean: lvs.clean, lvs: lvs.summary } }, null, 2));
  } else {
    io.out.push(`${cell.name}: ${what}`);
    for (const p of placements) io.out.push(`  ${p.id.padEnd(12)} ${p.cell} at (${p.xUm}, ${p.yUm}) µm${p.rot ? `, turned ${p.rot}°` : ""}${p.mirror ? ", mirrored" : ""}`);
    io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""} (${before} before)` : "clean"}`);
    for (const v of drc.slice(0, 10)) io.out.push(`    ${v.message} ${v.fix}`);
    io.out.push(`  Built-in LVS: ${lvs.summary}`);
    io.out.push(a.flags.save ? `  saved as the layout of ${cell.name}` : "  not saved; add --save to keep it as the cell's layout");
  }
  return drc.length > before ? 1 : 0;
}

/**
 * A cell's core placed in a shuttle's user area (`layout.harnesses` of the package): the area's
 * outline and every pin of its frame, the pins in --pins wired to the core (default: the core's
 * signal ports on the analog pins in order), the core's supply and ground brought out under the
 * template's supply names (--power). Checks it (built-in DRC, built-in LVS with the wiring check,
 * the foundry decks with --check), writes the GDS to --out and, with --save, stores it as the
 * cell's layout; --remove puts the core back. Exit 1 when a check fails.
 */
async function cmdHarness(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Draw a schematic first.");
  if (a.flags.save && a.flags.remove) throw new UsageError("Use --save or --remove, not both.");
  if (a.flags.remove) {
    if (!cell.layout?.harness) throw new UsageError(`${cell.name} is not saved in a harness.`);
    const core = harnessCore(cell.layout);
    writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: core } : c)) });
    io.out.push(a.flags.json ? JSON.stringify({ ok: true, cell: cell.name, removed: true }, null, 2) : `${cell.name}: took the core out of the harness; the core layout is the cell's layout again.`);
    return 0;
  }
  const list = harnessesOf(pdk);
  if (!list.length) throw new UsageError(harnessNote(pdk)!);
  const id = typeof a.flags.harness === "string" ? a.flags.harness : list[0].id;
  if (!list.some((h) => h.id === id)) throw new UsageError(`The ${pdk.manifest.name} package has no harness "${id}". Its harnesses: ${list.map((h) => h.id).join(", ")}.`);
  const { circuit } = layoutCircuit(cell, env);
  const base = cell.layout ? coreForWrapper(cell.layout, "harness") : undefined;
  if (base === null) throw new UsageError(`${cell.name} is saved with a pad ring; the shuttle provides the pads. Remove it first (padring --remove), then place the core in the harness.`);
  const core = base ? addSupplyPins(base, supplyNets(circuit)).layout : generateLayoutFromCell(circuit, { pdk }, constraintsOf(cell));
  if (!core.devices.length && !core.refs?.length) throw new UsageError(`${cell.name} has no layout to place. Draw a schematic with devices first.`);
  const suggested = suggestHarnessConnections(core, pdk, id, supplyNets(circuit));
  const pairs = (flag: string, spec: unknown) => {
    if (spec === undefined) return null;
    if (typeof spec !== "string") throw new UsageError(`--${flag} takes pin=net pairs, like ua[0]=in,ua[1]=out.`);
    const out: Record<string, string> = {};
    for (const part of spec.split(",").map((x) => x.trim()).filter(Boolean)) {
      const [k, v] = part.split("=");
      if (!k || !v) throw new UsageError(`--${flag}: "${part}" should be pin=net, like ua[0]=in.`);
      out[k] = v;
    }
    return out;
  };
  const connections = pairs("pins", a.flags.pins) ?? suggested.connections;
  const power = pairs("power", a.flags.power) ?? suggested.power;
  let placed;
  try {
    placed = placeInHarness(core, pdk, { harness: id, connections, power });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const top = placed.layout;
  const drc = runDrc(top);
  const lvs = runLvs(circuit, top, { pdk });
  const reports = await runDecks(buildSignoffJobs(wantedChecks(a, pdk) as Parameters<typeof buildSignoffJob>[0][], { pdk, layout: top, circuit }), pdk, 3_600_000, a);
  let file: string | undefined;
  if (a.flags.out !== undefined) {
    if (typeof a.flags.out !== "string") throw new UsageError("--out <dir> needs a folder.");
    const root = resolve(a.flags.out);
    mkdirSync(root, { recursive: true });
    file = safeExportPath(root, `${top.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "harness"}.gds`);
    writeFileSync(file, exportGds(top, { pdk }));
  }
  if (a.flags.save) writeProjectDir(resolve(a.dir), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: top } : c)) });
  // What the shuttle's own precheck would reject, said now rather than at export.
  const shuttle = harnessSubmissionProblems(top, pdk).map((p) => p.message);
  const failing = drc.length > 0 || !lvs.clean || shuttle.length > 0 || reports.some((r) => r.status === "failed" || (r.status === "ran" && !r.clean));
  const missing = reports.some((r) => r.status === "missing");
  const hp = top.harness!;
  const w = (hp.die.x2 - hp.die.x1) / 1000, h = (hp.die.y2 - hp.die.y1) / 1000;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: !failing && !missing, cell: cell.name, layout: top.name, harness: id, label: hp.label, die: { width: w, height: h }, connections: hp.connections, power: hp.power, notes: placed.notes, builtin: { drc: drc.length, lvs: lvs.clean, lvsSummary: lvs.summary }, shuttle, reports: reports.map(({ log: _log, ...r }) => r), ...(file ? { file } : {}), saved: !!a.flags.save }, null, 2));
  } else {
    io.out.push(`${top.name}: ${cell.name} in the ${hp.label} (${w} × ${h} µm)`);
    for (const [pin, net] of Object.entries(hp.connections)) io.out.push(`  ${pin.padEnd(12)} ${net}`);
    for (const [name, net] of Object.entries(hp.power)) io.out.push(`  ${name.padEnd(12)} ${net} (supply)`);
    for (const n of placed.notes) io.out.push(`  note: ${n}`);
    io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "clean"}`);
    for (const v of drc.slice(0, 10)) io.out.push(`    ${v.message} ${v.fix}`);
    io.out.push(`  Built-in LVS: ${lvs.summary}`);
    io.out.push(`  Shuttle precheck: ${shuttle.length ? `would reject it (${shuttle.length} problem${shuttle.length > 1 ? "s" : ""})` : "nothing it would reject"}`);
    for (const m of shuttle) io.out.push(`    ${m}`);
    for (const r of reports) {
      io.out.push(`  ${r.summary}${r.fix ? ` ${r.fix}` : ""}`);
      if (r.note) io.out.push(`    ${r.note}`);
      for (const v of r.findings.slice(0, 10)) io.out.push(`    ${signoffFindingLine(v)}`);
    }
    if (file) io.out.push(`  wrote ${file}`);
    io.out.push(a.flags.save ? `  saved as the layout of ${cell.name}; export, signoff and tapeout use it (harness --remove puts the core back)` : "  not saved; add --save to keep it as the cell's layout");
  }
  return failing ? 1 : missing ? 2 : 0;
}

// ---------- layout diff ----------

/** A cell's layout constraints (matched groups, symmetry) as generator options: a layout the CLI generates honours them. */
function constraintsOf(cell: Cell): { layoutConstraints?: Cell["layoutConstraints"] } {
  return cell.layoutConstraints?.length ? { layoutConstraints: cell.layoutConstraints } : {};
}

/** The layout a cell has: the stored one, else the one generated from its schematic (null without devices). */
function layoutOf(cell: Cell, env: Env, pdk: LoadedPdk): { layout: LayoutCell; circuit: Circuit } | null {
  const { circuit } = layoutCircuit(cell, env);
  if (cell.layout) return { layout: cell.layout, circuit };
  const layout = generateLayoutFromCell(circuit, { pdk }, constraintsOf(cell));
  return layout.devices.length ? { layout, circuit } : null;
}

/**
 * Compares the layouts of the same cells in two project folders: the semantic changes, the
 * per-layer XOR in hunks and the scorecard. Exit 1 when the change introduces DRC violations,
 * makes LVS worse or breaks a layout constraint.
 */
function cmdDiffLayout(a: Args, io: Io): number {
  const afterDir = a.rest[0];
  if (!afterDir) throw new UsageError(`diff-layout needs two project folders: the one before and the one after.\n\n${USAGE}`);
  const A = load(a.dir), B = load(afterDir);
  if (A.project.pdk.id !== B.project.pdk.id) throw new UsageError(`The two projects use different PDKs (${A.project.pdk.id} and ${B.project.pdk.id}). Migrate one first (cli migrate).`);
  const names = typeof a.flags.cell === "string" ? [a.flags.cell] : [...new Set([...A.project.cells, ...B.project.cells].map((c) => c.name))];
  const find = (p: Project, n: string) => p.cells.find((c) => c.name.toLowerCase() === n.toLowerCase());
  if (typeof a.flags.cell === "string" && !find(A.project, a.flags.cell) && !find(B.project, a.flags.cell)) throw new UsageError(`No cell called "${a.flags.cell}" in either project. Cells: ${[...new Set([...A.project.cells, ...B.project.cells].map((c) => c.name))].join(", ")}.`);
  const svgPath = typeof a.flags.svg === "string" ? resolve(a.flags.svg) : null;
  const out: Record<string, unknown>[] = [];
  const notes: string[] = [];
  let regression = false;
  let written = 0;
  for (const name of names) {
    const ca = find(A.project, name), cb = find(B.project, name);
    if (!ca || !cb) {
      notes.push(`${name}: only in the ${ca ? "first" : "second"} project; nothing to compare it with.`);
      continue;
    }
    const la = layoutOf(ca, A.env, A.pdk), lb = layoutOf(cb, B.env, B.pdk);
    if (!la || !lb) {
      if (la || lb) notes.push(`${name}: has a layout only in the ${la ? "first" : "second"} project. Generate the other one first.`);
      continue;
    }
    const d = diffLayouts(la.layout, lb.layout, { circuit: lb.circuit, beforeCircuit: la.circuit, env: { pdk: B.pdk }, ignoreFill: !a.flags["include-fill"], beforeConstraints: ca.layoutConstraints ?? la.layout.layoutConstraints, afterConstraints: cb.layoutConstraints ?? lb.layout.layoutConstraints });
    const s = d.scorecard;
    if ((s.drc?.introduced.length ?? 0) > 0 || s.lvs?.regression || s.constraints?.regression) regression = true;
    let file: string | undefined;
    if (svgPath && (!d.identical || names.length === 1)) {
      file = written || names.length > 1 ? svgPath.replace(/(\.svg)?$/i, `-${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.svg`) : svgPath;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, renderLayoutDiffSvg(la.layout, lb.layout, d, { theme: "light", title: `${name} layout diff` }));
      written++;
    }
    out.push({ cell: name, ...layoutDiffJson(d), ...(file ? { svg: file } : {}) });
    if (a.flags.json) continue;
    io.out.push(`${name}: ${d.summary}`);
    if (d.identical) continue;
    io.out.push(`  XOR: +${d.addedAreaUm2} µm² added, −${d.removedAreaUm2} µm² removed on ${d.layers.filter((l) => l.added.length || l.removed.length).map((l) => l.layer).join(", ") || "no layer"}`);
    for (const h of d.hunks.slice(0, 12)) io.out.push(`  ${h.id.padEnd(4)} (${(h.bbox.x1 / 1000).toFixed(2)}, ${(h.bbox.y1 / 1000).toFixed(2)}) µm  ${h.summary}`);
    if (d.hunks.length > 12) io.out.push(`  and ${d.hunks.length - 12} more hunks; use --json for all of them`);
    for (const x of d.devices) io.out.push(`  device ${x.id}: ${x.status === "changed" ? x.tags.join(", ") : x.status}${x.dxNm !== undefined ? ` by (${(x.dxNm / 1000).toFixed(3)}, ${((x.dyNm ?? 0) / 1000).toFixed(3)}) µm` : ""}`);
    for (const x of d.refs) io.out.push(`  placement ${x.id}: ${x.status === "changed" ? x.tags.join(", ") : x.status}`);
    for (const x of d.pins) io.out.push(`  pin ${x.name}: ${x.status}${x.from ? ` (was ${x.from})` : ""}`);
    for (const x of d.constraints) io.out.push(`  constraint ${x.id}: ${x.status}`);
    if (d.nets.length) io.out.push(`  nets rerouted: ${d.nets.map((n) => `${n.net} (${n.status})`).join(", ")}`);
    const g = s.geometry;
    io.out.push(`  Size: ${g.widthBeforeUm} × ${g.heightBeforeUm} → ${g.widthAfterUm} × ${g.heightAfterUm} µm (${g.areaPct > 0 ? "+" : ""}${g.areaPct}% area, ${g.shapeDelta >= 0 ? "+" : ""}${g.shapeDelta} shapes)`);
    if (s.drc) io.out.push(`  Built-in DRC: ${s.drc.beforeCount} → ${s.drc.afterCount} (${s.drc.fixed.length} fixed, ${s.drc.introduced.length} new)`);
    for (const v of s.drc?.introduced.slice(0, 10) ?? []) io.out.push(`    new: ${v.message} ${v.fix}`);
    if (s.lvs) io.out.push(`  Built-in LVS: ${s.lvs.verdictBefore} → ${s.lvs.verdictAfter}${s.lvs.regression ? `. ${s.lvs.summaryAfter}` : ""}`);
    if (s.constraints) io.out.push(`  Constraints: ${s.constraints.passingBefore}/${s.constraints.totalBefore} → ${s.constraints.passingAfter}/${s.constraints.totalAfter} passing`);
    if (s.pex) io.out.push(`  Parasitics: ΔC ${formatCapDelta(s.pex.totalCapDelta_F)}, ΔR ${formatResDelta(s.pex.totalResDelta_ohm)}, coupling ΔC ${formatCapDelta(s.pex.couplingCapDelta_F)}${s.pex.nets.length ? `; most changed: ${s.pex.nets.slice(0, 4).map((n) => `${n.net} ${formatCapDelta(n.cDelta)}`).join(", ")}` : ""}`);
    for (const n of s.notes) io.out.push(`  note: ${n}`);
    if (file) io.out.push(`  wrote ${file}`);
  }
  if (!out.length && !notes.length) throw new UsageError("Neither project has a cell with devices to lay out.");
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !regression, pdk: B.pdk.id, cells: out, notes }, null, 2));
  else {
    for (const n of notes) io.out.push(`note: ${n}`);
    if (regression) io.out.push("The change makes DRC, LVS or the layout constraints worse; see above.");
  }
  return regression ? 1 : 0;
}

/**
 * RF / EM extraction of a cell's layout: the RLCK model here, a FastHenry run here (when it is
 * installed and --export-only is not given), or a deck for openEMS, Palace or FastHenry.
 */
async function cmdEm(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Draw a schematic first.");
  const solver = String(a.flags.solver ?? "rlc");
  if (solver !== "rlc" && !EM_SOLVERS.some((s) => s.id === solver)) throw new UsageError(`--solver takes rlc, ${EM_SOLVERS.map((s) => s.id).join(", ")} (got "${solver}").`);
  const ghz = (k: string, d: number) => {
    if (a.flags[k] === undefined) return d;
    const v = Number(a.flags[k]);
    if (!(v > 0)) throw new UsageError(`--${k} takes a frequency in GHz above 0 (got "${String(a.flags[k])}").`);
    return v;
  };
  const fStartGhz = ghz("fstart", 0.1), fStopGhz = ghz("fstop", 20);
  if (fStopGhz <= fStartGhz) throw new UsageError(`--fstop (${fStopGhz} GHz) must be above --fstart (${fStartGhz} GHz).`);
  const points = a.flags.points !== undefined ? Number(a.flags.points) : undefined;
  if (points !== undefined && !(Number.isInteger(points) && points >= 2)) throw new UsageError(`--points takes a whole number of 2 or more (got "${String(a.flags.points)}").`);
  if (a.flags.out !== undefined && typeof a.flags.out !== "string") throw new UsageError("--out <dir> needs a folder.");
  const layout = cell.layout ?? generateLayoutFromCell(layoutCircuit(cell, env).circuit, { pdk });
  if (!layout.shapes.length && !layout.refs?.length) throw new UsageError(`${cell.name} has no layout. Draw or insert one (Layout → RF), then extract again.`);
  const root = typeof a.flags.out === "string" ? resolve(a.flags.out) : undefined;
  const base = cell.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "cell";
  const insertCell = typeof a.flags.insert === "string" ? pickCells(project, a.flags.insert)[0] : null;
  const wantModel = typeof a.flags.model === "string" ? a.flags.model : solver === "openems" || solver === "palace" ? "sparam" : "physical";
  if (wantModel !== "physical" && wantModel !== "sparam") throw new UsageError(`--model takes physical or sparam (got "${wantModel}").`);
  if (!insertCell && (a.flags.model !== undefined || a.flags.connect !== undefined)) throw new UsageError("--model and --connect go with --insert <cell>.");
  // Puts the model into --insert's schematic and saves the project (exit 1 when it cannot).
  const insert = (physical: RfParasitics | null, sparam: EmCellModel | null): string | null => {
    if (!insertCell) return null;
    let next: Project, block: string, refreshed = false;
    if (wantModel === "physical") {
      if (!physical)
        throw new UsageError(
          solver === "fasthenry"
            ? "FastHenry's run gave no impedance matrix to fit a physical model to: use --model sparam, or --solver rlc."
            : `--solver ${solver} gives no physical model here: use --model sparam, or --solver fasthenry or rlc.`,
        );
      const r = rfModelIntoProject(project, insertCell.id, physical, solver === "rlc" ? "Latchworks RLCK extraction" : "Latchworks RLCK extraction fitted to FastHenry");
      next = r.project;
      block = r.name;
      refreshed = r.refreshed;
    } else {
      if (!sparam) throw new UsageError(`--solver ${solver} gives no S-parameter model here: use --model physical.`);
      const r = emModelIntoCell(insertCell, sparam);
      next = { ...project, cells: project.cells.map((c) => (c.id === insertCell.id ? r.cell : c)) };
      block = r.name;
      refreshed = r.refreshed;
    }
    if (typeof a.flags.connect === "string") {
      const ops: PatchOp[] = a.flags.connect.split(",").filter(Boolean).map((kv) => {
        const [pin, net] = kv.split("=");
        if (!pin || !net) throw new UsageError(`--connect takes pin=net pairs separated by commas (got "${kv}").`);
        return { op: "connect", net: net.trim(), pins: [`${block}.${pin.trim()}`] };
      });
      const r = patchProject(next, insertCell.name, ops, pdk, { allowErrors: true });
      if (r.errors.length) throw new UsageError(`Could not wire ${block}: ${r.errors.join("; ")}`);
      next = r.project;
    }
    writeProjectDir(resolve(a.dir), next);
    // Placed unwired, it is open at every pin: say how to wire it (a block refreshed in place keeps its wiring).
    const pins = wantModel === "physical" ? physical!.ports : Array.from({ length: sparam!.ports }, (_, i) => `p${i + 1}`);
    const unwired = refreshed || typeof a.flags.connect === "string" ? "" : `; its pins ${pins.join(", ")} are not wired yet: connect ${pins.map((q) => `${block}.${q}`).join(", ")} in the schematic (MCP patch_schematic connect), or insert with --connect ${pins.map((q) => `${q}=<net>`).join(",")}`;
    return `${insertCell.name}/${block} (${wantModel === "physical" ? "physical R, L, C, K model: its resistors make thermal noise" : "S-parameter block: noiseless"})${unwired}`;
  };
  if (solver === "rlc") {
    // The skin effect at the sweep's geometric centre.
    const fGhz = Number(Math.sqrt(fStartGhz * fStopGhz).toPrecision(3));
    const x = extractRfParasitics(layout, pdk, { fGhz });
    let file: string | undefined;
    if (root) {
      mkdirSync(root, { recursive: true });
      file = safeExportPath(root, `${base}_rlck.sp`);
      writeFileSync(file, x.subckt);
    }
    const inserted = x.branches.length ? insert(x, null) : null;
    if (a.flags.json) io.out.push(JSON.stringify({ ok: x.branches.length > 0, pdk: pdk.id, cell: cell.name, solver, fGhz, ports: x.ports, branches: x.branches, couplings: x.couplings, subcktName: x.subcktName, subckt: x.subckt, notes: x.notes, summary: x.summary, ...(file ? { file } : {}), ...(inserted ? { inserted } : {}) }, null, 2));
    else {
      io.out.push(x.summary);
      for (const b of x.branches) io.out.push(`  ${b.name} ${b.from}→${b.to}: L ${b.lNh.toFixed(4)} nH, R ${b.rOhm.toFixed(4)} Ω (DC ${b.rDcOhm.toFixed(4)} Ω), C ${b.cFf.toFixed(2)} fF, Q ${b.q.toFixed(2)}, ${b.lengthUm.toFixed(1)} µm`);
      for (const c of x.couplings) io.out.push(`  k(${c.a}, ${c.b}) = ${c.k.toFixed(4)} (M ${c.mNh.toFixed(4)} nH)`);
      for (const n of x.notes) io.out.push(`  note: ${n}`);
      io.out.push(file ? `  wrote ${file}` : "  (add --out <dir> to write the subcircuit)");
      if (inserted) io.out.push(`  inserted ${inserted}`);
    }
    return x.branches.length ? 0 : 1;
  }
  const job = buildEmJob(layout, pdk, { solver: solver as EmSolver, fStartGhz, fStopGhz, ...(points ? { points } : {}) });
  const launch = job.runnable && !a.flags["export-only"] ? emToolLaunch(job.steps[0].tool) : null;
  const required = !!(process.env.LATCHWORKS_EM_REQUIRED || process.env.LATCHWORKS_SIGNOFF_REQUIRED);
  if (launch) {
    const run = await runEmJob(job);
    const r = readEmRun(job, run, { substrateC: !a.flags["no-substrate-c"] });
    // FastHenry: the physical model fitted to the run (noise, DC and passivity by construction).
    let physical: (RfParasitics & { calibration: ReturnType<typeof calibrateRfToFastHenry>["calibration"] }) | null = null;
    if (r.ok && solver === "fasthenry" && r.raw) physical = calibrateRfToFastHenry(layout, pdk, parseFastHenryImpedance(r.raw), job, { subcktName: `${base}_rlck` });
    const inserted = r.ok ? insert(physical, r.model ?? null) : null;
    const files: string[] = [];
    if (root) {
      mkdirSync(root, { recursive: true });
      const put = (name: string, text: string) => {
        const file = safeExportPath(root, name);
        writeFileSync(file, text);
        files.push(file);
      };
      for (const f of job.files) put(f.name, f.content);
      if (r.raw) put("Zc.mat", r.raw);
      if (r.touchstoneText && r.touchstoneName) put(r.touchstoneName, r.touchstoneText);
      if (r.model) put(`${r.model.subcktName}.sp`, r.model.subckt);
      // The data the model was fitted to (with its 0 Hz point): what an sparam part should load.
      if (r.model && r.model.touchstoneName !== r.touchstoneName) put(r.model.touchstoneName, r.model.touchstone);
      if (physical) put(`${physical.subcktName}.sp`, physical.subckt);
      put(`${base}_em.json`, JSON.stringify({ pdk: pdk.id, ...emReportJson(r, 1000) }, null, 2) + "\n");
    }
    if (a.flags.json) io.out.push(JSON.stringify({ pdk: pdk.id, ran: true, program: launch.program, ...emReportJson(r), ...(physical ? { physicalModel: { subcktName: physical.subcktName, calibration: physical.calibration, note: physical.notes[0] } } : {}), ...(inserted ? { inserted } : {}), ...(files.length ? { files } : {}) }, null, 2));
    else {
      io.out.push(r.summary);
      if (r.fix) io.out.push(`  ${r.fix}`);
      for (const p of r.ports) {
        io.out.push(`  ${p.plus}→${p.minus}:`);
        const step = Math.max(1, Math.ceil(p.points.length / 12));
        for (const [i, q] of p.points.entries()) if (i % step === 0 || i === p.points.length - 1) {
          const se = p.singleEnded?.points[i];
          io.out.push(`    ${q.fGhz.toPrecision(4).padStart(8)} GHz  L ${q.lNh.toFixed(4)} nH  R ${q.rOhm.toFixed(4)} Ω  Q ${q.q.toFixed(2)}${se ? `  (single-ended L ${se.lNh.toFixed(4)} nH, Q ${se.q.toFixed(2)})` : ""}`);
        }
      }
      if (r.model) io.out.push(`  model ${r.model.subcktName}: ${r.model.ports} ports, fit error ${(r.model.maxError * 100).toFixed(2)} % at ${r.model.part.sparamFitOrder} poles per decade, ${r.model.passive ? "passive" : "NOT passive"}`);
      if (physical) io.out.push(`  physical model ${physical.subcktName}: ${physical.notes[0]}`);
      if (inserted) io.out.push(`  inserted ${inserted}`);
      if (!r.ok && r.log) io.out.push(r.log.split("\n").map((l) => `  | ${l}`).join("\n"));
      io.out.push(files.length ? `  wrote ${files.length} files to ${root}` : "  (add --out <dir> to write the Touchstone network, the SPICE model and the deck)");
    }
    return r.ok ? 0 : 1;
  }
  if (job.runnable && !a.flags["export-only"]) {
    const info = EM_TOOL_INFO[job.steps[0].tool];
    const how = info.addon ? `Install the ${info.label} add-on (\`node tools/cli.ts addons install ${info.addon}\`)` : "Run `npm run setup`";
    const msg = `${info.label} is not installed here, so only the deck is written. ${how}, put \`${info.program}\` on PATH or set ${info.env} to solve it here; --export-only writes the deck without this note.`;
    if (required) throw new UsageError(msg); // exit 2: setup
    job.notes.unshift(msg);
  }
  const written: string[] = [];
  if (root) {
    mkdirSync(root, { recursive: true });
    for (const f of job.files) {
      const file = safeExportPath(root, f.name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, f.content);
      written.push(file);
    }
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, pdk: pdk.id, cell: cell.name, solver, command: job.command, output: job.output, ports: job.ports, files: root ? written : job.files.map((f) => f.name), notes: job.notes, summary: job.summary }, null, 2));
  else {
    io.out.push(job.summary);
    for (const n of job.notes) io.out.push(`  note: ${n}`);
    if (root) io.out.push(`  wrote ${written.length} files to ${root}`);
    else io.out.push("  (add --out <dir> to write the deck)");
  }
  return 0;
}

/** `rf`: an RF device (core/rf-cell.ts) as a cell's layout or beside it, or a GSG probe frame around the layout. */
function cmdRf(a: Args, io: Io): number {
  const { project, pdk } = load(a.dir);
  const str = (k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
  const list = (k: string) => str(k)?.split(",").map((x) => x.trim()).filter(Boolean);
  const name = str("cell");
  let proj = project;
  // A cell named that does not exist yet is made: an RF device is often a cell of its own.
  if (name && !proj.cells.some((c) => c.name.toLowerCase() === name.toLowerCase())) proj = patchProject(proj, name, [], pdk, { allowErrors: true, createIfMissing: true }).project;
  const [cell] = pickCells(proj, name ?? proj.cells[0]?.name);
  if (!cell) throw new UsageError("The project has no cells. Name one with --cell.");
  const here = cell.layout;
  let layout: LayoutCell;
  let what: string;
  let readout: string | undefined;
  let notes: string[];
  if (a.flags["probe-frame"]) {
    if (!here || (!here.shapes.length && !here.refs?.length)) throw new UsageError(`${cell.name} has no layout to frame. Draw one first (rf --kind ...).`);
    const sw = list("signals-w"), se = list("signals-e");
    const inner = coreForWrapper(here, "RF probe frame");
    if (!inner) throw new UsageError(`${cell.name} is placed in a ${wrapperName(here)}. Take the core out first (${here.chip ? "padring" : "harness"} --remove), then frame it.`);
    const r = generateRfProbeFrame(inner, pdk, { ...(sw || se ? { signals: { ...(sw ? { W: sw } : {}), ...(se ? { E: se } : {}) } } : {}), ...(str("ground") ? { ground: str("ground") } : {}) });
    layout = { ...r.layout, name: cell.name };
    what = "probe frame";
    notes = r.notes;
  } else {
    // The device's option keys as this command's flags, so a refusal names what was typed.
    const FLAG_OF: Record<string, string> = { innerDiameterUm: "inner", widthUm: "width", spacingUm: "spacing", lengthUm: "length", gapUm: "gap", freqGhz: "freq", turnsPrimary: "turns", turnsSecondary: "turns" };
    const asFlags = (m: string) => m.replace(/\b(innerDiameterUm|widthUm|spacingUm|lengthUm|gapUm|freqGhz|turnsPrimary|turnsSecondary|turns|fingers) = /g, (_, k: string) => `--${FLAG_OF[k] ?? k} = `);
    const num = (v: unknown, k: string) => {
      if (v === undefined) return undefined;
      const x = parseQuantity(v);
      if (x === null) throw new UsageError(`--${FLAG_OF[k] ?? k} takes a number (got "${String(v)}").`);
      return x;
    };
    let built;
    try {
      built = buildRfCell(pdk, rfRequestFromArgs({
        kind: str("kind"), turns: a.flags.turns, innerDiameterUm: a.flags.inner, widthUm: a.flags.width, spacingUm: a.flags.spacing, topology: str("topology"),
        pgs: a.flags.pgs, guardRing: a.flags["guard-ring"], lineKind: str("line"), lengthUm: a.flags.length, gapUm: a.flags.gap, viaFence: a.flags["via-fence"], bend: a.flags.bend,
        fingers: a.flags.fingers, freqGhz: a.flags.freq, turnsPrimary: a.flags.turns, turnsSecondary: a.flags.turns,
      }, num));
    } catch (e) {
      if (e instanceof UsageError) throw e;
      throw new UsageError(asFlags((e as Error).message));
    }
    if (!here || (!here.shapes.length && !here.refs?.length && !here.devices.length)) layout = { ...built.layout, name: cell.name };
    else layout = placeSubcell(here, built.layout, placementBeside(here, built.layout, 20 * here.lambda)).layout;
    what = built.title;
    readout = built.readout;
    notes = built.notes;
  }
  const drc = runDrc(layout);
  if (a.flags.save) writeProjectDir(resolve(a.dir), { ...proj, cells: proj.cells.map((c) => (c.id === cell.id ? { ...c, layout } : c)) });
  const size = [(layout.bbox.x2 - layout.bbox.x1) / 1000, (layout.bbox.y2 - layout.bbox.y1) / 1000];
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, pdk: pdk.id, cell: cell.name, what, ...(readout ? { readout } : {}), ports: layout.ports, sizeUm: size, drc: drc.length, notes, saved: !!a.flags.save }, null, 2));
  else {
    io.out.push(`${cell.name}: ${what}${readout ? `: ${readout}` : ""}`);
    io.out.push(`  ${size[0].toFixed(1)} × ${size[1].toFixed(1)} µm, pins ${layout.ports.join(", ")}, built-in DRC ${drc.length ? `${drc.length} violation${drc.length === 1 ? "" : "s"}` : "clean"}`);
    for (const n of notes) io.out.push(`  note: ${n}`);
    io.out.push(a.flags.save ? "  saved as the cell's layout; extract it with `em --solver fasthenry`" : "  (add --save to store it as the cell's layout)");
  }
  return drc.length ? 1 : 0;
}

/** `addons [list|status|install <id>|remove <id>]`: the on-demand add-ons (core/addons.ts). */
async function cmdAddons(a: Args, io: Io): Promise<number> {
  const sub = a.dir || "list";
  const id = a.rest[0];
  if (sub === "list" || sub === "status") {
    const all = listAddons().filter((s) => !id || s.id === id);
    if (id && !all.length) throw new UsageError(`There is no add-on "${id}". Add-ons: ${ADDONS.map((x) => x.id).join(", ")}.`);
    if (a.flags.json) io.out.push(JSON.stringify({ release: ADDONS_RELEASE, dir: addonsDir(), addons: all }, null, 2));
    else {
      io.out.push(`Add-ons (${ADDONS_RELEASE}, in ${addonsDir()}):`);
      for (const s of all) io.out.push(`  ${formatAddonStatus(s)}`);
    }
    return 0;
  }
  if (sub === "install" || sub === "remove") {
    if (!id) throw new UsageError(`addons ${sub} needs an add-on: ${ADDONS.map((x) => x.id).join(", ")}.`);
    if (!ADDONS.some((x) => x.id === id)) throw new UsageError(`There is no add-on "${id}". Add-ons: ${ADDONS.map((x) => x.id).join(", ")}.`);
    let last = 0;
    const r = sub === "remove" ? removeAddon(id) : await installAddon(id, {
      ...(typeof a.flags.archive === "string" ? { archive: resolve(a.flags.archive) } : {}),
      onProgress: a.flags.json ? undefined : (n, total) => {
        if (n - last < 16 * 1024 * 1024) return;
        last = n;
        process.stderr.write(`  ${formatBytes(n)}${total ? ` of ${formatBytes(total)}` : ""}\n`);
      },
    });
    if (a.flags.json) io.out.push(JSON.stringify(r, null, 2));
    else {
      (r.ok ? io.out : io.err).push(r.message);
      if (r.fix) (r.ok ? io.out : io.err).push(`  ${r.fix}`);
    }
    return r.ok ? 0 : 1;
  }
  throw new UsageError(`addons takes list, status, install <id> or remove <id>, not "${sub}".`);
}

/** `plugins …`: what is installed, what the marketplaces offer, and installing, updating and removing (core/plugins-node.ts). */
async function cmdPlugins(a: Args, io: Io): Promise<number> {
  const sub = a.dir || "list";
  const arg = a.rest[0];
  const market = typeof a.flags.marketplace === "string" ? a.flags.marketplace : undefined;
  const say = (rs: PluginResult[]) => {
    if (a.flags.json) io.out.push(JSON.stringify(rs.length === 1 ? rs[0] : { ok: rs.every((r) => r.ok), results: rs }, null, 2));
    else
      for (const r of rs) {
        (r.ok ? io.out : io.err).push(r.message);
        if (r.fix) (r.ok ? io.out : io.err).push(`  ${r.fix}`);
      }
    return rs.every((r) => r.ok) ? 0 : 1;
  };
  if (a.rest.length > 1) throw new UsageError(`plugins ${sub} takes one name, not ${a.rest.join(" ")}.`);
  if (sub === "list") {
    if (arg) throw new UsageError(`plugins list takes no name; it lists everything.`);
    const r = await pluginsReport({ refresh: !a.flags.offline });
    if (a.flags.json) io.out.push(JSON.stringify(r, null, 2));
    else {
      io.out.push(`Plug-ins (API ${r.api}, Latchworks ${r.app}, in ${r.dir}):`);
      for (const p of r.installed) io.out.push(`  ${formatInstalledPlugin(p).replace(/\n/g, "\n  ")}`);
      for (const m of r.marketplaces.filter((x) => !market || x.name === market)) {
        io.out.push(`Marketplace ${m.name}${m.official ? "" : " (not reviewed by the Latchworks maintainers)"}: ${m.url}`);
        if (m.problem) io.out.push(`  ${m.problem} ${m.fix ?? ""}`.trimEnd());
        for (const e of m.plugins) io.out.push(`  ${e.id.padEnd(14)} ${e.version.padEnd(14)} ${e.update ? `update from ${e.installedVersion}` : e.installedVersion ? "installed" : ""}${e.description ? `  ${e.description}` : ""}`.trimEnd());
      }
    }
    return 0;
  }
  if (sub === "add-marketplace") {
    if (!arg) throw new UsageError("plugins add-marketplace needs a git address or a folder holding marketplace.json.");
    return say([await addMarketplace(arg)]);
  }
  if (sub === "remove-marketplace") {
    if (!arg) throw new UsageError("plugins remove-marketplace needs the marketplace's name (plugins list shows them).");
    return say([removeMarketplace(arg)]);
  }
  if (sub === "install") {
    if (!arg) throw new UsageError("plugins install needs a plug-in id (plugins list shows what each marketplace offers).");
    return say([await installPlugin(arg, { ...(market ? { marketplace: market } : {}) })]);
  }
  if (sub === "update") return say(await updatePlugins(arg, { ...(market ? { marketplace: market } : {}) }));
  if (sub === "remove") {
    if (!arg) throw new UsageError("plugins remove needs a plug-in id (plugins list shows what is installed).");
    return say([removePlugin(arg)]);
  }
  throw new UsageError(`plugins takes list, add-marketplace, remove-marketplace, install, update or remove, not "${sub}".`);
}

/** `plugin check|test <dir>`: a plug-in folder checked, or tried as Latchworks would use it. */
async function cmdPlugin(a: Args, io: Io): Promise<number> {
  const sub = a.dir;
  if (sub !== "check" && sub !== "test") throw new UsageError(`Use "plugin check <pluginDir>" or "plugin test <pluginDir>".`);
  const target = a.rest[0];
  if (!target) throw new UsageError(`plugin ${sub} needs the plug-in's folder (the one holding latchworks-plugin.json).`);
  if (a.rest.length > 1) throw new UsageError(`plugin ${sub} takes one folder, not ${a.rest.join(" ")}.`);
  if (!isFolder(target)) throw new UsageError(`There is no folder ${resolve(target)}. Give the plug-in's folder.`);
  if (sub === "check" && (a.flags.devices !== undefined || a.flags["no-sim"] !== undefined)) throw new UsageError("--devices and --no-sim are for plugin test.");
  const dir = resolve(target);
  const show = (findings: { severity: string; path: string; message: string; fix: string }[]) => {
    for (const x of findings) io.out.push(`${x.severity === "error" ? "error  " : "warning"} ${x.path || "(folder)"}: ${x.message}\n        ${x.fix}`);
  };
  if (sub === "check") {
    const r = checkPlugin(dir);
    if (a.flags.json) io.out.push(JSON.stringify(r, null, 2));
    else {
      show(r.findings);
      io.out.push(`${r.id ?? dir}${r.version ? ` ${r.version}` : ""}: ${r.errors} error${r.errors === 1 ? "" : "s"}, ${r.warnings} warning${r.warnings === 1 ? "" : "s"}`);
      io.out.push(`sha256 ${r.sha256} (a marketplace pins this for a git or folder source)`);
    }
    return r.ok ? 0 : 1;
  }
  const devices = typeof a.flags.devices === "string" ? a.flags.devices.split(",").map((d) => d.trim()).filter(Boolean) : undefined;
  const { pluginTest } = await import("./plugin-test.ts");
  const r = await pluginTest(dir, { ...(devices ? { devices } : {}), simulate: !a.flags["no-sim"], runners: { postLayout, runPlannedHeadless } });
  if (a.flags.json) io.out.push(JSON.stringify(r, null, 2));
  else {
    show(r.check.findings);
    for (const p of r.pdks) {
      io.out.push(`${p.id}:`);
      for (const s of p.skipped) io.out.push(`  skipped: ${s}`);
      for (const d of p.devices) {
        io.out.push(`  ${d.id.padEnd(28)} layout ${d.layout.padEnd(7)} simulation ${d.simulation}${d.skipped && d.layout === "skipped" ? `  (${d.skipped})` : ""}`);
        for (const x of d.problems) io.out.push(`    ${x}`);
      }
    }
    for (const s of r.skipped) io.out.push(`skipped: ${s}`);
    io.out.push(r.summary);
  }
  return r.ok ? 0 : 1;
}

/** The script's files, from `cwd` (Magic's rule: relative paths start from the folder it runs in). */
export function nodeTclFs(cwd: string): TclFs {
  const at = (p: string) => resolve(cwd, p);
  return {
    cwd,
    readText: (p) => {
      if (!existsSync(at(p))) throw new TclError(`couldn't read file "${p}": no such file or directory (looked in ${cwd})`);
      return readFileSync(at(p), "utf8");
    },
    readBytes: (p) => {
      if (!existsSync(at(p))) throw new TclError(`couldn't read file "${p}": no such file or directory (looked in ${cwd})`);
      return new Uint8Array(readFileSync(at(p)));
    },
    write: (p, data) => {
      if (!existsSync(dirname(at(p)))) throw new TclError(`couldn't open "${p}": no such folder. Make it first (file mkdir ${dirname(p)}), then run the script again.`);
      writeFileSync(at(p), data);
    },
    mkdir: (p) => void mkdirSync(at(p), { recursive: true }),
    exists: (p) => existsSync(at(p)),
    isDirectory: (p) => existsSync(at(p)) && statSync(at(p)).isDirectory(),
  };
}

/**
 * Runs a Tcl script with Magic's layout commands (`core/tcl-magic.ts`): on a project cell's
 * layout (--project, --cell; empty when it has none) or on an empty cell of --pdk. Files the
 * script names are read and written from the current folder, as Magic does. --save keeps the
 * cell the script ends on as the project cell's layout. Exit 1 when the script fails.
 */
function cmdScript(a: Args, io: Io): number {
  const file = resolve(a.dir);
  if (!existsSync(file)) throw new UsageError(`There is no file ${file}. Give the path of a .tcl script.`);
  let pdk: LoadedPdk;
  let project: Project | null = null;
  let cell: Cell | undefined;
  if (typeof a.flags.project === "string") {
    ({ project, pdk } = load(a.flags.project));
    [cell] = pickCells(project, typeof a.flags.cell === "string" ? a.flags.cell : project.cells[0]?.name);
    if (!cell) throw new UsageError("The project has no cells. Add one in the app first, or run the script with --pdk instead of --project.");
  } else {
    if (a.flags.save) throw new UsageError("--save keeps the result as a project cell's layout: add --project <dir>.");
    if (typeof a.flags.pdk !== "string") throw new UsageError(`Say which PDK the script is for: --pdk ${listPdkIds().join("|")} (or --project <dir> to work on a project cell).`);
    if (!listPdkIds().includes(a.flags.pdk)) throw new UsageError(`No PDK "${a.flags.pdk}". Installed: ${listPdkIds().join(", ")}.`);
    pdk = loadPdk(a.flags.pdk);
  }
  const layouts = new Map((project?.cells ?? []).filter((c) => c.layout).map((c) => [c.layout!.name, c.layout!] as const));
  for (const c of project?.cells ?? []) if (c.layout && !layouts.has(c.name)) layouts.set(c.name, c.layout);
  const start = cell ? (cell.layout ? { ...cell.layout } : undefined) : undefined;
  const run = runMagicScript(readFileSync(file, "utf8"), {
    pdk,
    ...(start ? { cell: start } : cell ? { cell: emptyCell(cell.name, pdk) } : {}),
    loadCell: (name) => layouts.get(name) ?? null,
    fs: nodeTclFs(process.cwd()),
    file: relative(process.cwd(), file) || file,
  });
  const name = relative(process.cwd(), file) || file;
  if (a.flags.save && project && cell && run.ok) writeProjectDir(resolve(a.flags.project as string), { ...project, cells: project.cells.map((c) => (c === cell ? { ...c, layout: run.cell } : c)) });
  const c = run.cell;
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: run.ok, cell: c.name, shapes: c.shapes.length, pins: c.pins.map((p) => p.name), bboxUm: [c.bbox.x1, c.bbox.y1, c.bbox.x2, c.bbox.y2].map((v) => v / 1000), output: run.output.map((o) => o.text), written: run.written, ...(run.error ? { error: run.error } : {}), saved: !!(a.flags.save && run.ok) }, null, 2));
  } else {
    for (const o of run.output) (o.stream === "stderr" ? io.err : io.out).push(o.text);
    if (run.error) {
      io.err.push(`${name}${run.error.line !== undefined ? `:${run.error.line}` : ""}: ${run.error.message}`);
      io.err.push(run.error.errorInfo.split("\n").slice(1).join("\n"));
      io.err.push(`Fix ${run.error.line !== undefined ? `line ${run.error.line} of ` : ""}${name}, then run it again.${/^invalid command name/.test(run.error.message) ? " Type info commands in a script to list the commands Latchworks knows." : ""}`);
    }
    io.out.push(`${c.name}: ${c.shapes.length} shape${c.shapes.length === 1 ? "" : "s"}, ${c.pins.length} pin${c.pins.length === 1 ? "" : "s"}, ${(c.bbox.x2 - c.bbox.x1) / 1000} × ${(c.bbox.y2 - c.bbox.y1) / 1000} µm`);
    if (project) io.out.push(a.flags.save ? (run.ok ? `  saved as the layout of ${cell!.name}` : "  not saved: the script failed") : `  not saved; add --save to keep it as the layout of ${cell!.name}`);
  }
  return run.ok ? 0 : 1;
}

/** A short form of a macro's manifest for the CLI and the MCP server. */
export function macroSummary(m: MacroManifest) {
  const cells = Object.values(m.cellCounts).reduce((a, n) => a + n, 0);
  return { cell: m.cellName, pdk: m.pdkId, origin: m.origin, contentHash: m.contentHash, sizeUm: [m.bboxUm[2] - m.bboxUm[0], m.bboxUm[3] - m.bboxUm[1]], power: m.powerNet, ground: m.groundNet, ports: m.ports.length, cells, cellTypes: Object.keys(m.cellCounts).length, unqualifiedCells: m.unqualifiedCells, behavioral: !!m.behavioralVerilogFile, signoff: m.signoff };
}

/** What a hardened macro carries beyond the summary: its isolated ground and XSPICE model. */
export function hardenExtras(m: MacroManifest, r: { harden: { sdf?: string } }) {
  return { isolatedGround: m.isolatedGround ?? null, xspiceModel: m.xspiceModelFile ?? null, sdf: r.harden.sdf !== undefined };
}

/** Writes a macro's files flat into `dir` (`--out`): the folder's files and manifest, plus any extra reports. */
export function writeMacroOut(dir: string, manifest: MacroManifest, files: MacroFiles, extra: Record<string, string> = {}): string[] {
  mkdirSync(dir, { recursive: true });
  const c = manifest.cellName;
  const out: [string, string | Uint8Array][] = [[`${c}.gds`, files.gds], [`${c}.lef`, files.lef], [`${c}.cdl`, files.cdl], [`${c}.lib`, files.lib], ["macro.json", JSON.stringify(manifest, null, 2) + "\n"], ...Object.entries(extra)];
  if (files.verilog !== undefined && manifest.behavioralVerilogFile) out.push([manifest.behavioralVerilogFile, files.verilog]);
  if (files.xspice !== undefined && manifest.xspiceModelFile) out.push([manifest.xspiceModelFile, files.xspice]);
  for (const [name, data] of out) writeFileSync(safeExportPath(dir, name), data);
  return out.map(([n]) => join(dir, n));
}

/**
 * `import-macro`: a macro hardened elsewhere (its GDS, LEF, powered CDL, Liberty and optional
 * Verilog in one folder) checked against the project's PDK (`importHardenedMacro`); --save writes
 * `macros/<cell>/`. Exit 1 when the import is refused.
 */
function cmdImportMacro(a: Args, io: Io): number {
  const { pdk } = load(a.dir);
  const fromRun = typeof a.flags.librelane === "string";
  if (fromRun && a.flags.dir !== undefined) throw new UsageError("Give the macro one way: --dir <macro folder> or --librelane <run folder>.");
  if (!fromRun && typeof a.flags.dir !== "string") throw new UsageError("Say where the macro is: --dir <folder holding <cell>.gds, .lef, .cdl and .lib>, or --librelane <LibreLane run folder>.");
  let r: ReturnType<typeof importMacroFolder> & { spef?: string };
  const opts = { ...(typeof a.flags.cell === "string" ? { cell: a.flags.cell } : {}), ...(typeof a.flags.ground === "string" ? { parentGroundNet: a.flags.ground } : {}) };
  try {
    r = fromRun ? importLibrelaneRun(a.flags.librelane as string, pdk, opts) : importMacroFolder(a.flags.dir as string, pdk, opts);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (!r.ok) {
    if (a.flags.json) io.out.push(JSON.stringify({ ok: false, error: r.error, fix: r.fix, notes: r.notes }, null, 2));
    else io.err.push(`Import refused: ${r.error}`, `  ${r.fix}`);
    return 1;
  }
  const saved = a.flags.save ? writeMacroDir(resolve(a.dir), r.manifest, r.files, r.spef !== undefined ? { spef: r.spef } : {}) : null;
  const behavioral = r.behavioral.ok ? { ok: true } : { ok: false, reason: r.behavioral.reason, fix: r.behavioral.fix };
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, ...macroSummary(r.manifest), warnings: r.warnings, notes: r.notes, behavioralSim: behavioral, saved }, null, 2));
  else {
    const s = macroSummary(r.manifest);
    io.out.push(`${s.cell}: ${s.sizeUm[0]} × ${s.sizeUm[1]} µm, ${s.ports} pins, ${s.cells} cells of ${s.cellTypes} types, ${s.power}/${s.ground}`);
    io.out.push(`  content hash ${s.contentHash}`);
    io.out.push(`  behavioural simulation: ${r.behavioral.ok ? "yes" : `no. ${r.behavioral.reason} ${r.behavioral.fix}`}`);
    io.out.push(`  sign-off records per cell: ${r.usePerCellSignoffRecords ? "yes" : "no (unqualified cells)"}`);
    for (const w of r.warnings) io.out.push(`  warning: ${w}`);
    for (const n of r.notes) io.out.push(`  note: ${n}`);
    io.out.push(saved ? `  saved to ${saved}` : `  not saved; add --save to write macros/${s.cell}/ into the project`);
  }
  return 0;
}

/**
 * `harden`: the project's RTL (or --verilog) to a foundry macro on the PDK's standard cells:
 * Yosys synthesis (add-on or native), `hardenDigitalBlock` and Yosys' equivalence proof. Exit 2
 * when the PDK declares no standard cells or Yosys is missing, 1 when a step fails.
 */
async function cmdHarden(a: Args, io: Io): Promise<number> {
  const { project, pdk } = load(a.dir);
  const isolate = !!a.flags["isolate-ground"];
  const dnwellTie = typeof a.flags["dnwell-tie"] === "string" ? a.flags["dnwell-tie"] : undefined;
  const parentGround = typeof a.flags.ground === "string" ? a.flags.ground : undefined;
  if (!isolate && (dnwellTie || parentGround)) throw new UsageError("--dnwell-tie and --ground set up an isolated ground: add --isolate-ground.");
  if (a.flags.sdf && typeof a.flags.out !== "string") throw new UsageError("--sdf writes <top>.sdf beside <top>.spef in the output folder: add --out <dir>.");
  const missing = stdCellsMissing(pdk);
  if (missing) throw new UsageError(`${missing.error}\n  ${missing.fix}`);
  let verilog: Record<string, string>;
  // The project's own RTL: every file in rtl/ (headers inlined), its SDC and its top, unless given here.
  let fromProject: ReturnType<typeof projectHardenInput> = null;
  if (typeof a.flags.verilog === "string") {
    const f = resolve(a.flags.verilog);
    if (!existsSync(f)) throw new UsageError(`There is no file ${f}. Give the RTL with --verilog <file.v>.`);
    verilog = { [f.split(/[\\/]/).pop()!.replace(/[^A-Za-z0-9_.-]/g, "_")]: readFileSync(f, "utf8") };
  } else if ((fromProject = projectHardenInput(project.digital))) verilog = fromProject.verilog;
  else throw new UsageError("The project has no RTL in its Digital workspace. Give the Verilog with --verilog <file.v>.");
  const num = (k: string) => {
    const v = a.flags[k];
    if (v === undefined) return undefined;
    const n = Number(v);
    if (typeof v !== "string" || !Number.isFinite(n) || n <= 0) throw new UsageError(`--${k} takes a positive number (got ${String(v)}).`);
    return n;
  };
  const util = num("util");
  if (util !== undefined && util >= 1) throw new UsageError(`--util is a share of the core area, below 1 (got ${util}).`);
  const clock = num("clock") ?? project.digital?.clockMHz;
  const maxLayer = typeof a.flags["max-layer"] === "string" ? (a.flags["max-layer"].toUpperCase() as LayerName) : undefined;
  let sdc: string | undefined = fromProject?.sdc;
  if (typeof a.flags.sdc === "string") {
    if (!existsSync(resolve(a.flags.sdc))) throw new UsageError(`There is no file ${resolve(a.flags.sdc)}. Give the constraints with --sdc <file.sdc>.`);
    sdc = readFileSync(resolve(a.flags.sdc), "utf8");
  }
  const r = await hardenRtl({
    pdk,
    verilog,
    ...(typeof a.flags.top === "string" ? { top: a.flags.top } : fromProject?.top ? { top: fromProject.top } : {}),
    ...(sdc ? { sdc } : {}),
    ...(clock ? { clockMHz: clock } : {}),
    ...(util ? { utilization: util } : {}),
    ...(maxLayer ? { maxRouteLayer: maxLayer } : {}),
    ...(a.flags["no-eco"] ? { eco: false } : {}),
    ...(isolate ? { isolateGround: dnwellTie || parentGround ? { ...(dnwellTie ? { dnwellTieNet: dnwellTie } : {}), ...(parentGround ? { parentGroundNet: parentGround } : {}) } : true } : {}),
    ...(a.flags.xspice ? { xspice: true } : {}),
  });
  if (!r.ok) {
    const setup = r.step === "library" || (r.step === "synthesis" && /not installed/.test(r.error)) || (r.step === "isolation" && /declares no deep-N-well/.test(r.error));
    if (a.flags.json) io.out.push(JSON.stringify({ ok: false, step: r.step, error: r.error, fix: r.fix, ...(r.stat ? { synthesis: r.stat } : {}) }, null, 2));
    else {
      io.err.push(`${r.step}: ${r.error}`, `  ${r.fix}`);
      if (r.log) io.err.push(r.log.split("\n").slice(-20).join("\n"));
    }
    return setup ? 2 : 1;
  }
  const m = r.harden.macro;
  const worst = Object.fromEntries(r.harden.sta.corners.map((c) => [c.corner, { setup: c.checks.setup.wns, hold: c.checks.hold.wns }]));
  const written: string[] = [];
  const extras = hardenExtras(m.manifest, r);
  if (a.flags.sdf && r.harden.sdf === undefined) {
    io.err.push(`sdf: ${r.warnings.find((w) => w.startsWith("The SDF")) ?? "The SDF was not written."}`, "  Fix the constraints it names, or run again without --sdf.");
    return 1;
  }
  if (typeof a.flags.out === "string") written.push(...writeMacroOut(resolve(a.flags.out), m.manifest, m.files, { [`${m.manifest.cellName}.spef`]: m.spef, ...(a.flags.sdf ? { [`${m.manifest.cellName}.sdf`]: r.harden.sdf! } : {}), [`${m.manifest.cellName}.synth.json`]: r.synthJson, "report.json": JSON.stringify({ steps: r.harden.steps, worstSlack: worst, synthesis: r.stat, equivalence: { ran: r.equivalence.ran, equivalent: r.equivalence.equivalent }, ...extras, warnings: r.warnings }, null, 2) + "\n" }));
  const saved = a.flags.save ? writeMacroDir(resolve(a.dir), m.manifest, m.files) : null;
  // The model on the cell of the macro's name, so a block of it simulates through it.
  let modelView: string | null = null;
  if (saved && m.files.xspice !== undefined) {
    const res = patchProject(project, m.manifest.cellName, [{ op: "set_view", ...macroModelView(resolve(a.dir), m.manifest.cellName) }], pdk, { allowErrors: true });
    if (res.ok) {
      writeProjectDir(resolve(a.dir), res.project);
      modelView = `${m.manifest.cellName}/xspice`;
    } else r.warnings.push(`The XSPICE model was not set as ${m.manifest.cellName}'s view: ${res.errors.join("; ")}`);
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, engine: r.engine, ...macroSummary(m.manifest), synthesis: r.stat, steps: r.harden.steps, worstSlack: worst, equivalence: { ran: r.equivalence.ran, equivalent: r.equivalence.equivalent }, ...extras, warnings: r.warnings, written, saved, ...(modelView ? { modelView } : {}) }, null, 2));
  else {
    const s = macroSummary(m.manifest);
    io.out.push(`${s.cell}: hardened on ${pdk.manifest.name} with ${r.engine}: ${s.sizeUm[0]} × ${s.sizeUm[1]} µm, ${s.cells} cells`);
    for (const st of r.harden.steps) io.out.push(`  ${st.step.padEnd(12)} ${st.detail}`);
    const ns = (v: number | null | undefined) => (typeof v === "number" ? String(Number(v.toFixed(3))) : "–");
    for (const [c, w] of Object.entries(worst)) io.out.push(`  ${c.padEnd(12)} worst setup slack ${ns(w.setup)} ns, hold ${ns(w.hold)} ns`);
    io.out.push(`  equivalence  ${r.equivalence.ran ? (r.equivalence.equivalent ? "proven by Yosys" : "failed") : "structural only"}`);
    io.out.push(`  content hash ${s.contentHash}`);
    for (const w of r.warnings) io.out.push(`  warning: ${w}`);
    if (written.length) io.out.push(`  wrote ${written.length} files to ${resolve(a.flags.out as string)}`);
    io.out.push(saved ? `  saved to ${saved}` : "  not saved; add --save to write macros/<top>/ into the project");
    if (modelView) io.out.push(`  view ${modelView}: a block of ${m.manifest.cellName} simulates through the XSPICE model`);
  }
  return 0;
}

/** `view`: lists a cell's views, or adds, replaces or deletes one (`set_view` / `remove_view`). */
function cmdView(a: Args, io: Io): number {
  const { project, pdk } = load(a.dir);
  if (typeof a.flags.cell !== "string") throw new UsageError("Say which cell: --cell <name>.");
  const name = a.flags.cell;
  let op: PatchOp | null = null;
  if (typeof a.flags.macro === "string") {
    try {
      op = { op: "set_view", ...macroModelView(resolve(a.dir), a.flags.macro) };
    } catch (e) {
      throw new UsageError((e as Error).message);
    }
  } else if (typeof a.flags.add === "string") {
    if (!["spice", "extracted", "behavioral"].includes(a.flags.add)) throw new UsageError(`--add takes spice, extracted or behavioral (got ${a.flags.add}).`);
    // An extracted view without a file is the cell's saved layout, extracted.
    if (typeof a.flags.from !== "string" && a.flags.add !== "extracted") throw new UsageError("Give the view's text with --from <file> (a .subckt … .ends, or a Verilog module).");
    const f = typeof a.flags.from === "string" ? resolve(a.flags.from) : undefined;
    if (f && !existsSync(f)) throw new UsageError(`There is no file ${f}.`);
    op = { op: "set_view", kind: a.flags.add as "spice", code: f ? readFileSync(f, "utf8") : "", ...(typeof a.flags.id === "string" ? { id: a.flags.id } : {}), ...(typeof a.flags.name === "string" ? { name: a.flags.name } : {}), ...(typeof a.flags.subckt === "string" ? { subckt: a.flags.subckt } : {}) };
  } else if (typeof a.flags.delete === "string") op = { op: "remove_view", id: a.flags.delete };
  let next = project;
  const out: { applied?: string[]; warnings?: string[] } = {};
  if (op) {
    const res = patchProject(project, name, [op], pdk, { allowErrors: true });
    if (!res.ok) {
      if (a.flags.json) io.out.push(JSON.stringify({ ok: false, errors: res.errors }, null, 2));
      else io.err.push(...res.errors);
      return 1;
    }
    writeProjectDir(resolve(a.dir), res.project);
    next = res.project;
    out.applied = res.applied;
    out.warnings = res.warnings;
  }
  const cell = next.cells.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!cell) throw new UsageError(`No cell called "${name}". Cells: ${next.cells.map((c) => c.name).join(", ")}.`);
  const def = defaultCellView(cell);
  const rows = (cell.views ?? []).map((v) => {
    let ports: number | null = null;
    try {
      ports = (v.kind === "behavioral" ? verilogPorts(v.code) : spicePorts(v.code, v.subckt)).length;
    } catch {}
    return { id: v.id, name: v.name, kind: v.kind, ...(v.subckt ? { subckt: v.subckt } : {}), ports, default: def?.id === v.id };
  });
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, cell: cell.name, schematic: cell.parts.length > 0 || cell.wires.length > 0, views: rows, ...out }, null, 2));
  else {
    for (const l of out.applied ?? []) io.out.push(l);
    for (const w of out.warnings ?? []) io.out.push(`warning: ${w}`);
    io.out.push(`${cell.name}: ${cell.parts.length || cell.wires.length ? "schematic" : "no schematic"}${rows.length ? "" : ", no other views"}`);
    for (const v of rows) io.out.push(`  ${v.id.padEnd(12)} ${VIEW_KIND_LABEL[v.kind]}${v.subckt ? ` .subckt ${v.subckt}` : ""}, ${v.ports ?? "?"} ports${v.default ? " (what a block of it netlists)" : ""}`);
  }
  return 0;
}

/** Runs the CLI with the given arguments (without "node tools/cli.ts"). Never exits the process. */
export async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const io: Io = { out: [], err: [] };
  let code = 0;
  try {
    const a = parseArgs(argv);
    if (!a.cmd || a.flags.help || a.cmd === "help") {
      io.out.push(USAGE);
      code = a.cmd ? 0 : 2;
    } else {
      checkFlags(a);
      if (a.cmd === "addons") code = await cmdAddons(a, io);
      else if (a.cmd === "pdk") code = cmdPdk(a, io);
      else if (a.cmd === "plugins") code = await cmdPlugins(a, io);
      else if (a.cmd === "plugin") code = await cmdPlugin(a, io);
      else if (!a.dir) throw new UsageError(`"${a.cmd}" needs ${a.cmd === "import-gds" ? "a .gds or .oas file" : a.cmd === "script" ? "a .tcl file" : "a project folder"}.\n\n${USAGE}`);
      else if (a.cmd === "new") code = cmdNew(a, io);
      else if (a.cmd === "check") code = await cmdCheck(a, io);
      else if (a.cmd === "pins") code = await cmdPins(a, io);
      else if (a.cmd === "pcells") code = cmdPcells(a, io);
      else if (a.cmd === "sim") code = await cmdSim(a, io);
      else if (a.cmd === "verify") code = await cmdVerify(a, io);
      else if (a.cmd === "signoff") code = await cmdSignoff(a, io);
      else if (a.cmd === "density") code = cmdDensity(a, io);
      else if (a.cmd === "export") code = await cmdExport(a, io);
      else if (a.cmd === "migrate") code = cmdMigrate(a, io);
      else if (a.cmd === "import-gds") code = cmdImportGds(a, io);
      else if (a.cmd === "import-xschem") code = cmdImportXschem(a, io);
      else if (a.cmd === "padring") code = await cmdPadring(a, io);
      else if (a.cmd === "harness") code = await cmdHarness(a, io);
      else if (a.cmd === "place") code = cmdPlace(a, io);
      else if (a.cmd === "route") code = cmdRoute(a, io);
      else if (a.cmd === "diff-layout") code = cmdDiffLayout(a, io);
      else if (a.cmd === "em") code = await cmdEm(a, io);
      else if (a.cmd === "rf") code = cmdRf(a, io);
      else if (a.cmd === "script") code = cmdScript(a, io);
      else if (a.cmd === "import-macro") code = cmdImportMacro(a, io);
      else if (a.cmd === "harden") code = await cmdHarden(a, io);
      else if (a.cmd === "view") code = cmdView(a, io);
      else throw new UsageError(`Unknown command "${a.cmd}".\n\n${USAGE}`);
    }
  } catch (e) {
    // A TypeError, RangeError or ReferenceError is a fault of the CLI's, not of the input: said as one, with where it happened.
    const internal = e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError;
    io.err.push(e instanceof UsageError ? e.message : internal ? `Internal error: ${(e as Error).message} (at ${(e as Error).stack?.split("\n")[1]?.trim() ?? "?"}). Please report it with the command that gave it.` : `Error: ${(e as Error).message}`);
    code = e instanceof UsageError ? 2 : 1;
  }
  for (const n of takeSaveNotices()) io.err.push(`note: ${n}`);
  return { code, stdout: io.out.join("\n") + (io.out.length ? "\n" : ""), stderr: io.err.join("\n") + (io.err.length ? "\n" : "") };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const r = await runCli(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
