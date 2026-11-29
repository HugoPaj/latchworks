// Latchworks headless CLI, for CI and automation:
//
//   node tools/cli.ts check   <projectDir> [--cell name] [--json]
//   node tools/cli.ts sim     <projectDir> [--cell name] [--corner id] [--engine ngspice|xyce|vacask] [--json]
//   node tools/cli.ts verify  <projectDir> [--cell name] [--json]
//   node tools/cli.ts export  <projectDir> --format spice|xschem|cace|gds|lef|lib|tapeout --out <dir> [--cell name] [--shuttle id]
//   node tools/cli.ts migrate <projectDir> --to <pdkId> --out <dir> [--no-scale-voltages] [--keep-widths]
//
// Exit codes: 0 success, 1 a check, spec or simulation failed, 2 bad usage or setup.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { exportGds, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty } from "../core/macro-char.ts";
import { acMeasures, bode } from "../core/measure.ts";
import { buildNetlist } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { listPdkIds, loadPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import { runSignoffJob } from "../core/physical-tools.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, signoffCoverageNote, type SignoffReport } from "../core/signoff.ts";
import type { Plot } from "../core/rawfile.ts";
import { runOnEngine, SIMULATOR_ENGINES, type SimulatorEngine } from "../core/simulators.ts";
import type { StabilityNetlists } from "../core/netlist.ts";
import { tianLoopGain } from "../core/stability.ts";
import { buildTapeoutBundle } from "../core/tapeout.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { runChecks, type Issue } from "../app/src/model/checks.ts";
import { toCircuit } from "../app/src/model/circuit.ts";
import { fromFiles, toFiles } from "../app/src/model/files.ts";
import { plotKind } from "../app/src/model/results.ts";
import { planRuns } from "../app/src/model/run.ts";
import { contextOf, finishRun, formatValue, measureAll, passes, pendingRun, planMatrix, summarise, toCaceYaml, unitOf, type Measured, type RunResult } from "../app/src/model/specs.ts";
import type { Env } from "../app/src/model/symbols.ts";
import type { Cell, Project } from "../app/src/model/types.ts";
import { exportXschem } from "../app/src/model/xschem.ts";

// ---------- project folders ----------

/** Reads a project folder (project.json and the cell files it lists). */
export function readProjectDir(dir: string): Project {
  const index = join(dir, "project.json");
  if (!existsSync(index)) throw new UsageError(`No Latchworks project in ${dir} (no project.json).`);
  const files: Record<string, string> = { "project.json": readFileSync(index, "utf8") };
  const listed = JSON.parse(files["project.json"]) as { cells?: { file: string }[] };
  for (const c of listed.cells ?? []) {
    const f = join(dir, c.file);
    if (existsSync(f)) files[c.file] = readFileSync(f, "utf8");
  }
  return fromFiles(files);
}

export function writeProjectDir(dir: string, project: Project): string[] {
  const files = toFiles(project);
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name);
    // Unchanged files are left alone, so their times stay put and watchers see only real edits.
    if (existsSync(path) && readFileSync(path, "utf8") === text) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return Object.keys(files);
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
}

/** Runs one planned netlist (and its stability passes) on the chosen engine. */
export async function runPlannedHeadless(planned: { netlist: string; stability?: StabilityNetlists }, pdk: LoadedPdk, engine: SimulatorEngine = "ngspice"): Promise<HeadlessRun> {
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
      err.log = out.log;
      err.install = !!out.install;
      throw err;
    }
    log ||= out.log;
    seconds += out.seconds;
    return out.plots;
  };
  if (planned.netlist) plots.push(...(await once(planned.netlist)).map(toPlotData));
  if (planned.stability) {
    const [a, b] = [await once(planned.stability.pass1), await once(planned.stability.pass2)];
    const p1 = a.find((p) => p.name.toLowerCase().startsWith("ac")) ?? a[0];
    const p2 = b.find((p) => p.name.toLowerCase().startsWith("ac")) ?? b[0];
    plots.push(stabilityPlot(planned.stability, p1, p2));
  }
  return { plots, log, seconds, netlist: planned.netlist || planned.stability?.pass1 || "", warnings };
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
      const m = acMeasures(p.data[0], b.db, b.phase);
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
    }
  }
  return out;
}

// ---------- commands ----------

interface Args {
  cmd: string;
  dir: string;
  flags: Record<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const pos: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--") && !["json", "no-scale-voltages", "keep-widths", "help"].includes(k)) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { cmd: pos[0] ?? "", dir: pos[1] ?? "", flags };
}

const USAGE = `Latchworks CLI

  check   <projectDir> [--cell name] [--json]
  sim     <projectDir> [--cell name] [--corner id] [--engine ${SIMULATOR_ENGINES.join("|")}] [--json]
  verify  <projectDir> [--cell name] [--json]
  signoff <projectDir> [--cell name] [--check drc-magic|drc-klayout|lvs-netgen] [--json]
  export  <projectDir> --format spice|xschem|cace --out <dir> [--cell name]
  migrate <projectDir> --to <pdkId> --out <dir> [--no-scale-voltages] [--keep-widths]
`;

interface Io {
  out: string[];
  err: string[];
}

function load(dir: string) {
  const project = readProjectDir(resolve(dir));
  if (!listPdkIds().includes(project.pdk.id)) throw new UsageError(`This project uses the PDK "${project.pdk.id}", which is not installed. Installed: ${listPdkIds().join(", ")}.`);
  const pdk = loadPdk(project.pdk.id);
  return { project, pdk, env: { pdk, project } as Env };
}

function pickCells(project: Project, name: string | true | undefined): Cell[] {
  if (typeof name !== "string") return project.cells;
  const cell = project.cells.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (!cell) throw new UsageError(`No cell called "${name}". Cells: ${project.cells.map((c) => c.name).join(", ")}.`);
  return [cell];
}

function cmdCheck(a: Args, io: Io): number {
  const { project, env } = load(a.dir);
  const cells = pickCells(project, a.flags.cell);
  const result = cells.map((cell) => ({ cell: cell.name, issues: runChecks(cell, env) }));
  const errors = result.reduce((n, r) => n + r.issues.filter((i) => i.severity === "error").length, 0);
  const warnings = result.reduce((n, r) => n + r.issues.filter((i) => i.severity === "warning").length, 0);
  if (a.flags.json) {
    io.out.push(JSON.stringify({ ok: errors === 0, project: project.name, pdk: project.pdk.id, errors, warnings, cells: result.map((r) => ({ cell: r.cell, issues: r.issues.map((i: Issue) => ({ id: i.id, severity: i.severity, title: i.title, fix: i.fix })) })) }, null, 2));
  } else {
    for (const r of result) {
      io.out.push(`${r.cell}: ${r.issues.length ? `${r.issues.filter((i) => i.severity === "error").length} errors, ${r.issues.filter((i) => i.severity === "warning").length} warnings` : "OK"}`);
      for (const i of r.issues) io.out.push(`  ${i.severity === "error" ? "ERROR  " : "warning"} ${i.title}\n          ${i.fix}`);
    }
    io.out.push(`${errors} errors, ${warnings} warnings in ${result.length} ${result.length === 1 ? "cell" : "cells"}`);
  }
  return errors ? 1 : 0;
}

async function cmdSim(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const engine = (typeof a.flags.engine === "string" ? a.flags.engine : "ngspice") as SimulatorEngine;
  if (!SIMULATOR_ENGINES.includes(engine)) throw new UsageError(`Unknown engine "${engine}". Choose ${SIMULATOR_ENGINES.join(", ")}.`);
  const corner = typeof a.flags.corner === "string" ? a.flags.corner : project.corner;
  if (!pdk.simulator.ngspice.corners[corner]) throw new UsageError(`${pdk.manifest.name} has no corner "${corner}". Corners: ${Object.keys(pdk.simulator.ngspice.corners).join(", ")}.`);
  const cells = typeof a.flags.cell === "string" ? pickCells(project, a.flags.cell) : [project.cells[0]];
  const report: { cell: string; ok: boolean; engine?: SimulatorEngine; seconds?: number; runs?: number; figures?: Record<string, number>; measurements?: Record<string, Measured>; message?: string; warnings?: string[] }[] = [];
  let failed = false;
  let missingEngine = false;
  for (const cell of cells) {
    try {
      // --engine wins; otherwise the engine the cell's settings choose.
      const cellEngine: SimulatorEngine = typeof a.flags.engine === "string" ? engine : (cell.sim.engine ?? "ngspice");
      const plan = planRuns(cell, env, { corner, engine: cellEngine });
      const runs: HeadlessRun[] = [];
      for (const planned of plan.runs) runs.push(await runPlannedHeadless(planned, pdk, cellEngine));
      const plots = runs.flatMap((r, i) => r.plots.map((p) => (plan.runs[i].run ? { ...p, run: plan.runs[i].run } : p)));
      const ms = cell.specs?.measurements ?? [];
      const measurements = ms.length ? measureAll(ms, contextOf(plots, cell.sim, sourcesFor(cell, env))) : undefined;
      report.push({ cell: cell.name, ok: true, ...(cellEngine !== engine ? { engine: cellEngine } : {}), seconds: runs.reduce((s, r) => s + r.seconds, 0), runs: runs.length, figures: quickFigures(runs[0].plots), ...(measurements ? { measurements } : {}), warnings: [...new Set(runs.flatMap((r) => r.warnings))] });
    } catch (e) {
      failed = true;
      if ((e as { install?: boolean }).install) missingEngine = true;
      report.push({ cell: cell.name, ok: false, message: (e as Error).message });
    }
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failed, engine, corner, pdk: pdk.id, cells: report }, null, 2));
  else {
    for (const r of report) {
      if (!r.ok) {
        io.out.push(`${r.cell}: FAILED — ${r.message}`);
        continue;
      }
      io.out.push(`${r.cell}: ${r.runs} ${r.runs === 1 ? "run" : "runs"} on ${r.engine ?? engine} (${pdk.manifest.name}, corner ${corner}) in ${r.seconds!.toFixed(2)} s`);
      for (const w of r.warnings ?? []) io.out.push(`  note: ${w}`);
      for (const [k, v] of Object.entries(r.figures ?? {})) io.out.push(`  ${k.padEnd(28)} ${Number(v.toPrecision(5))}`);
      const ms = cells.find((c) => c.name === r.cell)?.specs?.measurements ?? [];
      for (const m of ms) {
        const got = r.measurements?.[m.id];
        io.out.push(`  ${m.name.padEnd(28)} ${got?.value === null || got === undefined ? `— (${got?.why ?? "not measured"})` : formatValue(got.value, unitOf(m))}`);
      }
    }
  }
  return missingEngine ? 2 : failed ? 1 : 0;
}

function sourcesFor(cell: Cell, env: Env) {
  const { circuit } = toCircuit(cell, env);
  const out: Record<string, { p: string; n: string }> = {};
  const node = (n: string) => (n === circuit.ground ? "0" : n.toLowerCase());
  for (const inst of circuit.instances) if ("source" in inst && inst.source === "voltage") out[inst.id.toLowerCase()] = { p: node(inst.conn.p), n: node(inst.conn.n) };
  return out;
}

/**
 * Physical sign-off of each cell's generated layout: the built-in DRC and LVS, then the PDK's
 * own decks in Magic, KLayout and Netgen. Exit 1 on a violation or a deck that stopped,
 * 2 when a program or the decks are not installed (and nothing else failed).
 */
function cmdSignoff(a: Args, io: Io): number {
  const { project, pdk, env } = load(a.dir);
  const all = signoffChecks(pdk);
  const want = typeof a.flags.check === "string" ? a.flags.check : null;
  if (want && !all.some((c) => c.check === want)) throw new UsageError(`The ${pdk.manifest.name} package has no "${want}" check. Its sign-off checks: ${all.map((c) => c.check).join(", ") || "none (add a layout.signoff section to its pdk.json)"}.`);
  const checks = all.filter((c) => !want || c.check === want);
  const cells = pickCells(project, a.flags.cell);
  const out: { cell: string; devices: number; builtin: { drc: number; lvs: boolean; lvsVerdict: string; lvsSummary: string; noLayout: { id: string; what: string; fix: string }[] }; note: string | null; reports: SignoffReport[] }[] = [];
  let failing = false, missing = false;
  for (const cell of cells) {
    const { circuit } = toCircuit(cell, env);
    const layout = generateLayoutFromCell(circuit, { pdk });
    if (!layout.devices.length) continue;
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk });
    const reports = checks.map((c) => {
      const job = buildSignoffJob(c.check, { pdk, layout, circuit });
      return readSignoffRun(job, runSignoffJob(job, { techDir: techDir(pdk) }));
    });
    if (drc.length || !lvs.clean || reports.some((r) => r.status === "failed" || (r.status === "ran" && !r.clean))) failing = true;
    if (reports.some((r) => r.status === "missing")) missing = true;
    const note = signoffCoverageNote(pdk, layout);
    out.push({ cell: cell.name, devices: layout.devices.length, builtin: { drc: drc.length, lvs: lvs.clean, lvsVerdict: lvs.verdict, lvsSummary: lvs.summary, noLayout: lvs.unlaid.chip.map((p) => ({ id: p.id, what: p.what, fix: p.fix })) }, note, reports });
    if (!a.flags.json) {
      io.out.push(`${cell.name}: ${layout.devices.length} devices`);
      io.out.push(`  Built-in DRC: ${drc.length ? `${drc.length} violation${drc.length > 1 ? "s" : ""}` : "clean"}`);
      for (const v of drc.slice(0, 10)) io.out.push(`    ${v.message} ${v.fix}`);
      io.out.push(`  Built-in LVS: ${lvs.summary}`);
      for (const p of lvs.unlaid.chip) io.out.push(`    ${p.id} (${p.what}) has no layout. ${p.fix}`);
      for (const r of reports) {
        io.out.push(`  ${r.summary}${r.fix ? ` ${r.fix}` : ""}`);
        for (const v of r.findings.slice(0, 10)) io.out.push(`    ${v.rule}: ${v.message}${v.bbox ? ` at (${(v.bbox.x1 / 1000).toFixed(3)}, ${(v.bbox.y1 / 1000).toFixed(3)}) µm` : ""}. ${v.fix}`);
        if (r.findings.length > 10) io.out.push(`    and ${r.findings.length - 10} more; use --json for all of them`);
      }
      if (note) io.out.push(`  Note: ${note}`);
    }
  }
  if (!out.length) throw new UsageError("No cell has devices to lay out. Draw a schematic with transistors first.");
  if (!checks.length && !a.flags.json) io.out.push(`The ${pdk.manifest.name} package declares no sign-off decks, so only the built-in checks ran.`);
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failing && !missing, pdk: pdk.id, cells: out.map((c) => ({ ...c, reports: c.reports.map(({ log: _log, ...r }) => r) })) }, null, 2));
  return failing ? 1 : missing ? 2 : 0;
}

async function cmdVerify(a: Args, io: Io): Promise<number> {
  const { project, pdk, env } = load(a.dir);
  const cells = pickCells(project, a.flags.cell).filter((c) => c.specs?.measurements.length);
  if (!cells.length) throw new UsageError("No cell has measurements to verify. Add specs in the Specs panel first.");
  const results: { cell: string; verdict: string; tone: string; runs: number; yield: number; rows: unknown[] }[] = [];
  let failing = false;
  for (const cell of cells) {
    const ms = cell.specs!.measurements;
    const matrix = planMatrix(cell, env);
    const runs: RunResult[] = [];
    for (const r of matrix) {
      try {
        const out = await runPlannedHeadless(r, pdk);
        runs.push(finishRun(pendingRun(r), measureAll(ms, contextOf(out.plots, r.sim, r.sources)), out.seconds));
      } catch (e) {
        runs.push({ ...pendingRun(r), status: "failed", message: (e as Error).message });
      }
    }
    const s = summarise(ms, runs);
    const limited = ms.filter((m) => m.min !== undefined || m.max !== undefined);
    const ok = runs.filter((r) => r.status === "ok" && limited.every((m) => passes(m, r.values[m.id] ?? null))).length;
    const yieldPct = runs.length ? (100 * ok) / runs.length : 0;
    if (s.tone === "fail" || runs.some((r) => r.status === "failed")) failing = true;
    const rows = s.rows.map((row) => {
      const m = ms.find((x) => x.id === row.id)!;
      return { id: row.id, name: m.name, unit: unitOf(m), min: row.min, typ: row.typ, max: row.max, limits: { min: m.min, max: m.max }, status: row.status, passed: row.passed, failed: row.failed, worst: row.worst?.label ?? null, cpk: row.cpk };
    });
    results.push({ cell: cell.name, verdict: s.verdict, tone: s.tone, runs: runs.length, yield: yieldPct, rows });
    if (!a.flags.json) {
      io.out.push(`${cell.name}: ${s.verdict}`);
      io.out.push(`  ${"spec".padEnd(24)} ${"min".padStart(11)} ${"typ".padStart(11)} ${"max".padStart(11)} ${"limits".padStart(18)} ${"Cpk".padStart(6)}  status`);
      for (const r of rows) {
        const f = (v: number | null) => (v === null ? "—" : formatValue(v, r.unit, 3)).padStart(11);
        const lim = `${r.limits.min !== undefined ? `≥${formatValue(r.limits.min, r.unit, 3)}` : ""}${r.limits.min !== undefined && r.limits.max !== undefined ? " " : ""}${r.limits.max !== undefined ? `≤${formatValue(r.limits.max, r.unit, 3)}` : ""}`;
        io.out.push(`  ${r.name.slice(0, 24).padEnd(24)} ${f(r.min)} ${f(r.typ)} ${f(r.max)} ${lim.padStart(18)} ${(r.cpk === null ? "—" : r.cpk.toFixed(2)).padStart(6)}  ${r.status.toUpperCase()}${r.status === "fail" && r.worst ? ` (worst: ${r.worst})` : ""}`);
      }
      io.out.push(`  yield ${yieldPct.toFixed(1)} % (${ok} of ${runs.length} runs meet every limit)`);
      for (const r of runs.filter((x) => x.status === "failed")) io.out.push(`  run failed: ${r.label}: ${r.message}`);
    }
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: !failing, pdk: pdk.id, cells: results }, null, 2));
  return failing ? 1 : 0;
}

function cmdExport(a: Args, io: Io): number {
  const { project, pdk, env } = load(a.dir);
  const format = a.flags.format;
  const out = a.flags.out;
  if (format !== "spice" && format !== "xschem" && format !== "cace" && format !== "gds" && format !== "lef" && format !== "lib" && format !== "tapeout") {
    throw new UsageError("--format must be spice, xschem, cace, gds, lef, lib or tapeout.");
  }
  if (typeof out !== "string") throw new UsageError("--out <dir> is required.");
  mkdirSync(out, { recursive: true });
  const cells = pickCells(project, a.flags.cell);
  const written: string[] = [];
  const safe = (n: string) => n.replace(/[^A-Za-z0-9_-]+/g, "_");
  for (const cell of cells) {
    if (format === "spice") {
      const text = buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: project.corner });
      const f = join(out, `${safe(cell.name)}.spice`);
      writeFileSync(f, text);
      written.push(f);
    } else if (format === "xschem") {
      for (const [name, text] of Object.entries(exportXschem(cell, env))) {
        const f = join(out, name);
        writeFileSync(f, text);
        written.push(f);
      }
    } else if (format === "gds") {
      const layout = generateLayoutFromCell(toCircuit(cell, env).circuit, { pdk });
      const f = join(out, `${safe(cell.name)}.gds`);
      writeFileSync(f, exportGds(layout, { pdk }));
      written.push(f);
    } else if (format === "lef") {
      const layout = generateLayoutFromCell(toCircuit(cell, env).circuit, { pdk });
      const f = join(out, `${safe(cell.name)}.lef`);
      writeFileSync(f, generateLef(layout));
      written.push(f);
    } else if (format === "lib") {
      const layout = generateLayoutFromCell(toCircuit(cell, env).circuit, { pdk });
      const lib = characterizeLibertyAnalytical({ pdk, cellName: safe(cell.name), layout });
      const f = join(out, `${safe(cell.name)}.lib`);
      writeFileSync(f, generateLiberty(lib));
      written.push(f);
    } else if (format === "tapeout") {
      const circuit = toCircuit(cell, env).circuit;
      const layout = generateLayoutFromCell(circuit, { pdk });
      const shuttle = typeof a.flags.shuttle === "string" ? a.flags.shuttle : pdk.id === "ihp-sg13g2" ? "ihp-mpw" : "tinytapeout";
      const bundle = buildTapeoutBundle({
        shuttle,
        pdk,
        layout,
        circuit,
        ...(cell.specs?.measurements.length ? { caceYaml: toCaceYaml(cell, pdk) } : {}),
      });
      const f = join(out, `${safe(cell.name)}-tapeout-${bundle.manifest.shuttle.id}.zip`);
      writeFileSync(f, bundle.zipBytes);
      written.push(f);
    } else {
      if (!cell.specs?.measurements.length && typeof a.flags.cell !== "string") continue;
      const f = join(out, cells.length === 1 ? "cace.yaml" : `${safe(cell.name)}.cace.yaml`);
      writeFileSync(f, toCaceYaml(cell, pdk));
      written.push(f);
    }
  }
  if (a.flags.json) io.out.push(JSON.stringify({ ok: true, format, files: [...new Set(written)] }, null, 2));
  else io.out.push(...[...new Set(written)].map((f) => `wrote ${f}`), `${new Set(written).size} files`);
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

/** Runs the CLI with the given arguments (without "node tools/cli.ts"). Never exits the process. */
export async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const io: Io = { out: [], err: [] };
  const a = parseArgs(argv);
  let code = 0;
  try {
    if (!a.cmd || a.flags.help || a.cmd === "help") {
      io.out.push(USAGE);
      code = a.cmd ? 0 : 2;
    } else {
      if (!a.dir) throw new UsageError(`"${a.cmd}" needs a project folder.\n\n${USAGE}`);
      if (a.cmd === "check") code = cmdCheck(a, io);
      else if (a.cmd === "sim") code = await cmdSim(a, io);
      else if (a.cmd === "verify") code = await cmdVerify(a, io);
      else if (a.cmd === "signoff") code = cmdSignoff(a, io);
      else if (a.cmd === "export") code = cmdExport(a, io);
      else if (a.cmd === "migrate") code = cmdMigrate(a, io);
      else throw new UsageError(`Unknown command "${a.cmd}".\n\n${USAGE}`);
    }
  } catch (e) {
    io.err.push(e instanceof UsageError ? e.message : `Error: ${(e as Error).message}`);
    code = e instanceof UsageError ? 2 : 1;
  }
  return { code, stdout: io.out.join("\n") + (io.out.length ? "\n" : ""), stderr: io.err.join("\n") + (io.err.length ? "\n" : "") };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const r = await runCli(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
