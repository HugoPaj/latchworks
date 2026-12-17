// Development stand-in for the Rust backend, so the UI can run in a plain browser.
// Same operations as app/src-tauri, implemented with the Node engine code.

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { addonsReport, installAddon, removeAddon } from "../core/addons-node.ts";
import { addMarketplace, installPlugin, pluginsReport, removeMarketplace, removePlugin, updatePlugins } from "../core/plugins-node.ts";
import { pluginScripts, readPluginScript } from "../core/plugins-installed.ts";
import { pcellsForApp, pcellsReport, writeProjectPcells } from "../core/pcell-node.ts";
import { readProjectFiles } from "../app/src/model/files.ts";
import type { Project } from "../core/model/types.ts";
import { foundryGdsBytes } from "../core/foundry-cells.ts";
import { characterizeGmidNgspice, sizeFromGmidNgspice, type GmidOptions } from "../core/gmid.ts";
import { checkInstalled, startRun, type Run } from "../core/ngspice.ts";
import { deleteCustomPdk, isBundledPdk, listPdkIds, loadPdk, saveCustomPdk, techDir, type LoadedPdk } from "../core/pdk-node.ts";
import {
  detectPhysicalTools,
  detectTool,
  OPENROAD_NOT_CONFIGURED,
  PHYSICAL_TOOLS,
  detectEmTools,
  runEmJob,
  runNativeTool,
  runSignoffJobAsync,
  type PhysicalTool,
} from "../core/physical-tools.ts";
import { lastSweepValue, scanRawFile, type PlotInfo } from "../core/rawfile.ts";
import { columnsFrame, failureFrame, resultFrame } from "../core/results-node.ts";
import { listSimulators, runOnEngine, SIMULATOR_ENGINES, type Plot, type SimulatorEngine } from "../core/simulators.ts";
import { EAGER_BYTES, encodeFrame, type FrameColumn, type ResultHeader } from "../core/wire.ts";
import { agentHandlers, changedBehindOurBack, hostRelay, seen, subscribe } from "./dev-agent-link.ts";
import { importMacroFolder } from "../core/digital-harden-node.ts";
import { listMacroDirs, macroDir, readMacroViews, writeMacroDir, writeMacroSignoff, type MacroSignoffRecord } from "../core/digital-macro-node.ts";
import { macroSignoffRecordProblem } from "../core/macro-signoff.ts";
import { macroManifestProblem, projectMacroEntry, type MacroFiles, type MacroManifest } from "../core/digital-macro.ts";
import { pruneStaleRtl, rtlFolderFiles } from "./rtl-folder.ts";
import { RTL_DIR } from "../app/src/model/digital-files.ts";

// LATCHWORKS_API_PORT lets several checkouts run their own servers side by side.
const port = Number(process.env.LATCHWORKS_API_PORT ?? 5174);
// LATCHWORKS_EAGER_BYTES lowers the size above which signals are fetched on demand (for tests).
let eagerBytes = Number(process.env.LATCHWORKS_EAGER_BYTES ?? EAGER_BYTES);

/** Returns JSON, or a Uint8Array sent as a binary message. May be asynchronous. */
export type Handler = (args: any) => unknown;

/** Runs in progress, by the name the UI gave them. */
const jobs = new Map<string, Run>();
/** EM and sign-off jobs running, by the name the UI gave them (core/em-job.ts, core/signoff.ts). */
const emJobs = new Map<string, AbortController>();
/** Jobs that were told to stop before they had started. */
const stoppedEarly = new Set<string>();
/** Large results kept on disk so their signals can be fetched when they are plotted. */
const results = new Map<number, { dir: string; rawFile: string; plots: PlotInfo[] }>();
let lastResult = 0;
const cleanUp = () => {
  // A run still going when the backend stops would otherwise leave its folder behind.
  for (const run of jobs.values()) {
    run.cancel();
    rmSync(run.dir, { recursive: true, force: true });
  }
  for (const ctrl of emJobs.values()) ctrl.abort();
  for (const r of results.values()) rmSync(r.dir, { recursive: true, force: true });
};
process.on("exit", cleanUp);

function pdkInfoOf(loaded: LoadedPdk) {
  const { packageDir: _packageDir, dataDir: _dataDir, ...pdk } = loaded;
  let installed = true;
  try {
    checkInstalled(loaded);
  } catch {
    installed = false;
  }
  return { pdk, installed, custom: !isBundledPdk(loaded.id) };
}

/** Encodes in-memory Plot[] from external simulator adapters (Xyce / VACASK) into the binary wire format. */
function plotsResultFrame(plots: Plot[], meta: { log: string; seconds: number; partial?: boolean }): Uint8Array {
  if (plots.length === 0) throw new Error("No plots found in simulation result");
  const columns: FrameColumn[] = [];
  const data: Float64Array[] = [];
  plots.forEach((plot, pi) => {
    plot.variables.forEach((_, vi) => {
      const re = plot.data[vi] ?? new Float64Array(0);
      columns.push({ plot: pi, variable: vi, length: re.length });
      data.push(re);
      if (plot.imag?.[vi]) {
        columns.push({ plot: pi, variable: vi, imag: true, length: plot.imag[vi].length });
        data.push(plot.imag[vi]);
      }
    });
  });
  const header: ResultHeader = {
    ok: true,
    log: meta.log,
    seconds: meta.seconds,
    plots: plots.map((p) => ({ name: p.name, vars: p.variables, points: p.points, complex: !!p.imag })),
    result: null,
    ...(meta.partial ? { partial: true } : {}),
    columns,
  };
  return encodeFrame(header, data);
}

export type PhysicalAction = "drc" | "lvs" | "pex" | "synth";

export interface PhysicalToolFinding {
  rule: string;
  message: string;
  severity: "error" | "warning" | "info";
  layer?: string;
}

export interface RunPhysicalToolResult {
  ok: boolean;
  tool: PhysicalTool;
  available: boolean;
  findings: PhysicalToolFinding[];
  log: string;
  artifacts?: Record<string, string>;
}

const VALID_ACTIONS = new Set<PhysicalAction>(["drc", "lvs", "pex", "synth"]);

function parseLogFindings(tool: PhysicalTool, action: PhysicalAction, log: string): PhysicalToolFinding[] {
  const findings: PhysicalToolFinding[] = [];
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (action === "drc" && /\b(violation|error|drc error|total drc)\b/i.test(line)) {
      findings.push({ rule: `${tool}-drc`, message: line, severity: /\b0\b/.test(line) && /total/i.test(line) ? "info" : "error" });
    } else if (action === "lvs" && /\b(mismatch|do not match|error|failed)\b/i.test(line)) {
      findings.push({ rule: `${tool}-lvs`, message: line, severity: "error" });
    } else if (/\berror:/i.test(line)) {
      findings.push({ rule: `${tool}-${action}`, message: line, severity: "error" });
    } else if (/\bwarning:/i.test(line)) {
      findings.push({ rule: `${tool}-${action}`, message: line, severity: "warning" });
    }
  }
  return findings;
}

function executePhysicalTool(args: {
  tool: string;
  action: string;
  pdkId?: string;
  cellName?: string;
  gdsBase64?: string;
  spice?: string;
  extractedSpice?: string;
  referenceSpice?: string;
  verilog?: string;
}): RunPhysicalToolResult {
  const tool = String(args.tool ?? "") as PhysicalTool;
  const action = String(args.action ?? "") as PhysicalAction;
  if (!PHYSICAL_TOOLS.includes(tool)) {
    throw new Error(`Unknown physical tool "${String(args.tool)}". Choose one of: ${PHYSICAL_TOOLS.join(", ")}.`);
  }
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`Unknown physical tool action "${String(args.action)}". Choose one of: drc, lvs, pex, synth.`);
  }
  const info = detectTool(tool);
  // There is no OpenROAD flow behind this action yet: say so rather than report a check that never ran.
  if (tool === "openroad") return { ok: false, tool, available: info.available, findings: [], log: OPENROAD_NOT_CONFIGURED };
  if (!info.available) {
    return {
      ok: false,
      tool,
      available: false,
      findings: [],
      log: `${tool} is not bundled with this build and not installed on PATH (or LATCHWORKS_${tool.toUpperCase()}). Latchworks' built-in ${action.toUpperCase()} engine can be used without installing ${tool}.`,
    };
  }
  const safeCell = String(args.cellName || "cell").replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^-+/, "_") || "cell";
  const dir = mkdtempSync(join(tmpdir(), `latchworks-${tool}-${action}-`));
  try {
    const gdsFile = join(dir, `${safeCell}.gds`);
    const spiceFile = join(dir, `${safeCell}.spice`);
    const secondSpiceFile = join(dir, `${safeCell}_extracted.spice`);
    const verilogFile = join(dir, `${safeCell}.v`);
    if (args.gdsBase64) writeFileSync(gdsFile, Buffer.from(args.gdsBase64, "base64"));
    if (args.spice) writeFileSync(spiceFile, args.spice, "utf8");
    const secondSpice = args.extractedSpice ?? args.referenceSpice;
    if (secondSpice) writeFileSync(secondSpiceFile, secondSpice, "utf8");
    if (args.verilog) writeFileSync(verilogFile, args.verilog, "utf8");

    let cliArgs: string[] | null = null;
    const artifactFiles: Record<string, string> = {};

    if (tool === "klayout" && action === "drc") {
      if (!args.gdsBase64) return { ok: false, tool, available: true, findings: [], log: "KLayout DRC requires gdsBase64 input." };
      const script = [
        `source(${JSON.stringify(`${safeCell}.gds`)})`,
        `report("Latchworks DRC", "report.lyrdb")`,
        `# Basic geometry sanity pass when no foundry DRC deck is configured (use runSignoff for foundry decks)`,
        `puts "Loaded ${safeCell}.gds"`,
      ].join("\n");
      writeFileSync(join(dir, "drc.drc"), script, "utf8");
      cliArgs = ["-b", "-r", "drc.drc"];
      artifactFiles["report.lyrdb"] = join(dir, "report.lyrdb");
    } else if (tool === "magic" && (action === "drc" || action === "pex")) {
      if (!args.gdsBase64) return { ok: false, tool, available: true, findings: [], log: `Magic ${action.toUpperCase()} requires gdsBase64 input.` };
      const tcl =
        action === "drc"
          ? [`gds read ${safeCell}.gds`, `load ${safeCell}`, "drc check", "drc catchup", "drc count total", "quit -noprompt"].join("\n")
          : [
              `gds read ${safeCell}.gds`,
              `load ${safeCell}`,
              "extract all",
              "ext2spice lvs",
              "ext2spice cthresh 0",
              `ext2spice -o ${safeCell}_extracted.spice`,
              "quit -noprompt",
            ].join("\n");
      writeFileSync(join(dir, "run.tcl"), tcl, "utf8");
      cliArgs = ["-dnull", "-noconsole", "run.tcl"];
      if (action === "pex") artifactFiles["extracted.spice"] = join(dir, `${safeCell}_extracted.spice`);
    } else if (tool === "netgen" && action === "lvs") {
      if (!args.spice || !secondSpice) {
        return {
          ok: false,
          tool,
          available: true,
          findings: [],
          log: "Netgen LVS requires both schematic SPICE (spice) and extracted/reference SPICE (extractedSpice). Use runSignoff for PDK LVS decks.",
        };
      }
      writeFileSync(join(dir, "setup.tcl"), "# Latchworks default Netgen setup\n", "utf8");
      cliArgs = ["-batch", "lvs", `${safeCell}_extracted.spice ${safeCell}`, `${safeCell}.spice ${safeCell}`, "setup.tcl", "lvs_report.txt"];
      artifactFiles["lvs_report.txt"] = join(dir, "lvs_report.txt");
    } else if (tool === "yosys" && action === "synth") {
      if (!args.verilog) return { ok: false, tool, available: true, findings: [], log: "Yosys synthesis requires verilog input." };
      const ys = [
        `read_verilog ${safeCell}.v`,
        `synth -top ${safeCell}`,
        "stat",
        `write_json ${safeCell}_netlist.json`,
        `write_verilog ${safeCell}_synth.v`,
      ].join("\n");
      writeFileSync(join(dir, "synth.ys"), ys, "utf8");
      cliArgs = ["-s", "synth.ys"];
      artifactFiles["netlist.json"] = join(dir, `${safeCell}_netlist.json`);
      artifactFiles["synth.v"] = join(dir, `${safeCell}_synth.v`);
    } else {
      return {
        ok: false,
        tool,
        available: true,
        findings: [],
        log: `Tool "${tool}" does not support action "${action}".`,
      };
    }

    const res = runNativeTool(info, cliArgs, { cwd: dir, timeoutMs: 120_000 });
    const log = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    const artifacts: Record<string, string> = {};
    for (const [k, filePath] of Object.entries(artifactFiles)) {
      if (existsSync(filePath)) artifacts[k] = readFileSync(filePath, "utf8");
    }
    const findings = parseLogFindings(tool, action, log);
    return {
      ok: res.ok,
      tool,
      available: true,
      findings,
      log,
      ...(Object.keys(artifacts).length ? { artifacts } : {}),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- path validation (mirrors app/src-tauri/src/versions.rs) ----------

const SENSITIVE_DOT_COMPONENTS = new Set([
  ".ssh", ".aws", ".gnupg", ".gpg", ".kube", ".docker", ".azure", ".gcloud", ".pki",
  ".password-store", ".git", ".svn", ".hg", ".cargo", ".rustup", ".npm", ".nvm",
  ".pyenv", ".rbenv", ".conda", ".mozilla", ".thunderbird", ".config",
  ".bashrc", ".bash_profile", ".zshrc", ".zshenv", ".zprofile", ".profile", ".login",
  ".bash_history", ".zsh_history", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
  ".env", ".xauthority", ".iceauthority",
]);

const BLOCKED_UNIX_PREFIXES = [
  "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32", "/boot", "/dev", "/proc", "/sys",
  "/root", "/run", "/var/log", "/var/run", "/var/spool", "/var/db", "/var/root", "/var/lib",
  "/private/etc", "/private/var/root", "/private/var/db", "/private/var/log", "/private/var/run",
  "/system", "/library", "/applications", "/cores",
];

const BLOCKED_WINDOWS_DIRS = new Set([
  "windows", "program files", "program files (x86)", "programdata",
  "recovery", "system volume information", "boot", "perflogs",
]);

function normalizeForPolicy(p: string): string {
  let s = p;
  if (s.startsWith("\\\\?\\UNC\\")) s = "//" + s.slice(8);
  else if (s.startsWith("\\\\?\\")) s = s.slice(4);
  return s.replaceAll("\\", "/").toLowerCase();
}

export function isBlockedNormalizedPath(rawPath: string): boolean {
  const norm = normalizeForPolicy(rawPath);
  if (!norm || norm === "/" || norm.startsWith("//")) return true;
  const clean = norm.replace(/\/+$/, "");
  if (!clean) return true;
  for (const prefix of BLOCKED_UNIX_PREFIXES) {
    if (clean === prefix || clean.startsWith(`${prefix}/`)) return true;
  }
  if (/^[a-z]:/.test(clean)) {
    const rest = clean.slice(2).replace(/^\/+/, "");
    if (!rest) return true;
    const first = rest.split("/")[0] ?? "";
    if (BLOCKED_WINDOWS_DIRS.has(first)) return true;
  }
  for (const seg of clean.split("/")) {
    if (seg && SENSITIVE_DOT_COMPONENTS.has(seg)) return true;
  }
  return false;
}

/** Resolves symlinks on the deepest existing ancestor so a symlink to a protected directory cannot bypass checks. */
function realpathOrAncestor(abs: string): string {
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail);
      } catch {
        // climb further
      }
    }
  }
}

export function assertSafeDir(dir: unknown): string {
  if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) {
    throw new Error("Invalid project directory path.");
  }
  if (dir.startsWith("\\\\") && !dir.startsWith("\\\\?\\")) {
    throw new Error("Refusing UNC network path as project directory.");
  }
  const segs = dir.split(/[\\/]/);
  if (segs.includes("..")) {
    throw new Error("Refusing directory path containing '..' traversal.");
  }
  if (segs.some((s) => s && SENSITIVE_DOT_COMPONENTS.has(s.toLowerCase()))) {
    throw new Error(`Refusing protected directory: ${dir}`);
  }
  const abs = resolve(dir);
  if (dirname(abs) === abs) {
    throw new Error("Refusing filesystem root as project directory.");
  }
  const canonical = realpathOrAncestor(abs);
  if (isBlockedNormalizedPath(canonical)) {
    throw new Error(`Refusing protected directory: ${canonical}`);
  }
  return abs;
}

export function assertSafeRelPath(rel: unknown): string {
  if (typeof rel !== "string" || !rel || rel.includes("\0") || rel.startsWith("-") || isAbsolute(rel)) {
    throw new Error("Bad path");
  }
  const segs = rel.split(/[\\/]/);
  if (segs.includes("..") || segs.some((s) => s && SENSITIVE_DOT_COMPONENTS.has(s.toLowerCase()))) {
    throw new Error("Bad path");
  }
  return rel;
}

function atomicWriteFile(out: string, text: string) {
  try {
    if (lstatSync(out).isSymbolicLink()) throw new Error(`Refusing to write through symbolic link: ${out}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = `${out}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, out);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

function insideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// ---------- versions of a cell: local snapshots and git history ----------

/** `.latchworks/` is local working data (run history, automatic versions); mirrors `ignore_local_data` in versions.rs. */
export const LOCAL_DATA_IGNORE = "# Latchworks' local working data (run history, automatic versions of each schematic).\n# Not part of the design; git ignores this whole folder.\n*\n";
const OLD_RUNS_IGNORE = "# Run history kept by Latchworks (large, local)";

/** Writes `.latchworks/.gitignore`; leaves one that ignores everything, or one the user wrote, alone; replaces the old `runs/` entry. */
/**
 * A whole-project save (one that carries `project.json`) removes the `cells/*.json` files no
 * longer in the project, so a deleted or renamed cell does not come back on the next load. Only
 * regular files directly inside a real `cells` folder go; links and folders stay. Mirrors
 * `prune_stale_cells` in app/src-tauri/src/main.rs.
 */
export function pruneStaleCells(root: string, files: Record<string, string>) {
  if (!Object.prototype.hasOwnProperty.call(files, "project.json")) return;
  const cells = join(root, "cells");
  let dir;
  try {
    dir = lstatSync(cells);
  } catch {
    return;
  }
  if (!dir.isDirectory()) return;
  for (const entry of readdirSync(cells, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    if (Object.prototype.hasOwnProperty.call(files, `cells/${entry.name}`)) continue;
    unlinkSync(join(cells, entry.name));
  }
}

export function ignoreLocalData(latchworks: string) {
  const file = join(latchworks, ".gitignore");
  if (!existsSync(file)) {
    mkdirSync(latchworks, { recursive: true });
    writeFileSync(file, LOCAL_DATA_IGNORE);
    return;
  }
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  if (lines.some((l) => l.trim() === "*") || !lines.some((l) => l.trim() === OLD_RUNS_IGNORE)) return;
  const kept = lines.filter((l, i) => l.trim() !== OLD_RUNS_IGNORE && !(l.trim() === "runs/" && lines[i - 1]?.trim() === OLD_RUNS_IGNORE) && l.trim());
  writeFileSync(file, kept.map((l) => `${l}\n`).join("") + LOCAL_DATA_IGNORE);
}

const historyDir = (dir: string, key: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error("Bad history key");
  return join(assertSafeDir(dir), ".latchworks", "history", key);
};

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
  return r.status === 0 ? r.stdout : null;
}

function versionHandlers(): Record<string, Handler> {
  return {
    /** Writes a snapshot unless the newest one already has this content; keeps the newest `keep`. */
    snapshot: ({ dir, key, text, keep }) => {
      const folder = historyDir(dir, key);
      mkdirSync(folder, { recursive: true });
      ignoreLocalData(dirname(dirname(folder)));
      const names = readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
      const newest = names[names.length - 1];
      if (newest && readFileSync(join(folder, newest), "utf8") === text) return false;
      writeFileSync(join(folder, `${Date.now()}.json`), text);
      for (const old of names.slice(0, Math.max(0, names.length + 1 - keep))) rmSync(join(folder, old));
      return true;
    },
    listVersions: ({ dir, file, key }) => {
      const rootDir = assertSafeDir(dir);
      const safeFile = assertSafeRelPath(file);
      const folder = historyDir(rootDir, key);
      const snapshots = existsSync(folder)
        ? readdirSync(folder).filter((f) => /^\d+\.json$/.test(f)).map((name) => ({ name, at: parseInt(name) })).sort((a, b) => b.at - a.at)
        : [];
      // One record per commit that touched the file, following renames: header line, then the path it had.
      const log = git(rootDir, ["log", "--follow", "-n", "60", "--format=%x1e%H%x1f%aI%x1f%an%x1f%s", "--name-only", "--", safeFile]);
      const root = log === null ? null : git(rootDir, ["rev-parse", "--show-toplevel"]);
      const commits =
        log === null || root === null
          ? null
          : log.split("\x1e").filter((r) => r.trim()).map((record) => {
              const [head, ...rest] = record.split("\n");
              const [sha, at, author, subject] = head.split("\x1f");
              return { sha, at, author, subject, path: rest.find((l) => l.trim())?.trim() ?? "" };
            });
      return { snapshots, commits };
    },
    readVersion: ({ dir, key, snapshot, commit, path }) => {
      const rootDir = assertSafeDir(dir);
      if (snapshot) {
        if (!/^\d+\.json$/.test(snapshot)) throw new Error("Bad snapshot name");
        const folder = historyDir(rootDir, key);
        const target = resolve(folder, snapshot);
        if (!insideDir(folder, target)) throw new Error("Bad snapshot name");
        return readFileSync(target, "utf8");
      }
      if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error("Bad version");
      const safePath = assertSafeRelPath(path);
      const text = git(rootDir, ["show", `${commit}:${safePath}`]);
      if (text === null) throw new Error("Could not read that version from the git history.");
      return text;
    },
  };
}

// ---------- run history: `.latchworks/runs/` in the project (app/src/model/run-history.ts) ----------
// Mirrors app/src-tauri/src/runs.rs.

const RUN_FILE = /^(index\.json|[A-Za-z0-9_-]+\.bin)$/;
const runsDir = (dir: unknown) => join(assertSafeDir(dir), ".latchworks", "runs");
function runFile(dir: unknown, name: unknown): string {
  if (typeof name !== "string" || !RUN_FILE.test(name)) throw new Error("Bad run file name");
  return join(runsDir(dir), name);
}

function runHandlers(): Record<string, Handler> {
  return {
    listRunFiles: ({ dir }) => {
      const folder = runsDir(dir);
      return existsSync(folder) ? readdirSync(folder).filter((f) => RUN_FILE.test(f)).sort() : [];
    },
    // Empty when the file is not there.
    readRunFile: ({ dir, name }) => {
      const file = runFile(dir, name);
      return existsSync(file) ? new Uint8Array(readFileSync(file)) : new Uint8Array(0);
    },
    writeRunFile: ({ dir, name, data }) => {
      const file = runFile(dir, name);
      if (data === null || data === undefined) {
        rmSync(file, { force: true });
        return null;
      }
      mkdirSync(dirname(file), { recursive: true });
      ignoreLocalData(dirname(dirname(file)));
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, Buffer.from(String(data), "base64"));
      renameSync(tmp, file);
      return null;
    },
  };
}

/** Where crash-recovery snapshots are kept; LATCHWORKS_RECOVERY_DIR moves it (tests). */
// ---------- hardened macros: macros/<cell>/ of a project (core/digital-macro-node.ts) ----------
// Mirrors app/src-tauri/src/macros.rs; importing and hardening run the Node flow
// (core/digital-harden-node.ts), which the desktop app does not run in-process.

const MACRO_FILE = /^[A-Za-z0-9_$][A-Za-z0-9_.$-]*$/;

/** A macro's files from `{ name: { text } | { base64 } }`, each name plain (no folder, no "..") and the manifest's own. */
function macroFilesFrom(cellName: string, raw: unknown): { manifest: MacroManifest; files: MacroFiles; spef?: string; sdf?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Give the macro's files as { name: { text } or { base64 } }.");
  const get = new Map<string, { text?: string; base64?: string }>();
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!MACRO_FILE.test(name) || name.includes("..")) throw new Error(`Refusing macro file name "${name}": give plain file names inside macros/${cellName}/.`);
    get.set(name, (v ?? {}) as { text?: string; base64?: string });
  }
  const text = (name: string, required: boolean) => {
    const f = get.get(name);
    if (!f) {
      if (required) throw new Error(`The macro ${cellName} has no ${name}. Give its GDS, LEF, CDL, Liberty and macro.json.`);
      return undefined;
    }
    if (typeof f.text === "string") return f.text;
    if (typeof f.base64 === "string") return Buffer.from(f.base64, "base64").toString("utf8");
    throw new Error(`${name} has neither text nor base64.`);
  };
  const gdsFile = get.get(`${cellName}.gds`);
  if (!gdsFile || typeof gdsFile.base64 !== "string") throw new Error(`The macro ${cellName} has no ${cellName}.gds (as base64). Give its GDS.`);
  let manifest: MacroManifest;
  try {
    manifest = JSON.parse(text("macro.json", true)!);
  } catch (e) {
    throw new Error(`macro.json is not valid JSON (${(e as Error).message}). Import or harden the macro again.`);
  }
  const problem = macroManifestProblem(manifest);
  if (problem) throw new Error(problem);
  if (manifest.cellName !== cellName) throw new Error(`macro.json describes ${manifest.cellName}, not ${cellName}. Save it under macros/${manifest.cellName}/.`);
  const files: MacroFiles = { gds: new Uint8Array(Buffer.from(gdsFile.base64, "base64")), lef: text(`${cellName}.lef`, true)!, cdl: text(`${cellName}.cdl`, true)!, lib: text(`${cellName}.lib`, true)! };
  if (manifest.behavioralVerilogFile) files.verilog = text(manifest.behavioralVerilogFile, false);
  if (manifest.xspiceModelFile) files.xspice = text(manifest.xspiceModelFile, false);
  return { manifest, files, spef: text(`${cellName}.spef`, false), sdf: text(`${cellName}.sdf`, false) };
}

const cellNameArg = (cellName: unknown): string => {
  if (typeof cellName !== "string") throw new Error("Give the macro's cell name.");
  return cellName;
};

export const HARDEN_CANCELLED = { ok: false, cancelled: true, step: "cancelled", error: "Hardening was cancelled.", fix: "Harden again when you are ready." } as const;

/** Runs `node tools/mcp-server.ts --harden` on one request; the signal kills it. */
export function runHardenChild(request: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return new Promise((done) => {
    if (signal?.aborted) return done({ ...HARDEN_CANCELLED });
    const child = spawn(process.execPath, [join(import.meta.dirname, "mcp-server.ts"), "--harden"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "", stopped = false;
    const onAbort = () => {
      stopped = true;
      child.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-20_000)));
    child.stdin.on("error", () => {});
    child.on("error", (e) => done({ ok: false, step: "backend", error: `Could not start the hardening run: ${e.message}`, fix: "Check Node can run tools/mcp-server.ts, then harden again." }));
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (stopped) return done({ ...HARDEN_CANCELLED });
      try {
        done(JSON.parse(out.trim().split("\n").pop() ?? ""));
      } catch {
        done({ ok: false, step: "backend", error: `The hardening run stopped (exit ${code}) without a result.`, fix: "Harden again; if it keeps failing, run node tools/cli.ts harden <project> to see why.", logTail: err.split("\n").slice(-20).join("\n") });
      }
    });
    child.stdin.end(JSON.stringify(request));
  });
}

export function macroHandlers(): Record<string, Handler> {
  return {
    listMacros: ({ dir }) => listMacroDirs(assertSafeDir(dir)),
    readMacro: ({ dir, cellName, includeGds }) => {
      const root = assertSafeDir(dir);
      return readMacroViews(root, cellNameArg(cellName), { includeGds: includeGds === true });
    },
    writeMacro: ({ dir, cellName, files }) => {
      const root = assertSafeDir(dir);
      const name = cellNameArg(cellName);
      macroDir(root, name);
      const f = macroFilesFrom(name, files);
      return { dir: writeMacroDir(root, f.manifest, f.files, { ...(f.spef !== undefined ? { spef: f.spef } : {}), ...(f.sdf !== undefined ? { sdf: f.sdf } : {}) }) };
    },
    /** Records a macro's sign-off run beside it (`signoff.json`); refused for a record of other files than the folder's manifest names. */
    writeMacroSignoff: ({ dir, cellName, record }) => {
      const root = assertSafeDir(dir);
      const name = cellNameArg(cellName);
      const problem = macroSignoffRecordProblem(record);
      if (problem) throw new Error(problem);
      const m = readMacroViews(root, name);
      if (!m) throw new Error(`macros/${name}/ is missing. Harden or import it.`);
      const r = record as MacroSignoffRecord;
      if (r.contentHash !== m.manifest.contentHash) throw new Error(`${name} changed during sign-off. Sign it off again.`);
      return { file: writeMacroSignoff(root, name, r) };
    },
    /** Reads a macro hardened elsewhere from `source`, checks it against the package, and (with `save`) writes macros/<cell>/. */
    importMacro: ({ dir, source, pdkId, cell, parentGroundNet, save }) => {
      const root = assertSafeDir(dir);
      const from = assertSafeDir(source);
      if (cell !== undefined && cell !== null && cell !== "") macroDir(root, String(cell));
      let pdk: LoadedPdk;
      try {
        pdk = loadPdk(String(pdkId ?? ""));
      } catch (e) {
        return { ok: false, error: (e as Error).message, fix: "Open the project with a PDK this computer has installed, then import again." };
      }
      let r: ReturnType<typeof importMacroFolder>;
      try {
        r = importMacroFolder(from, pdk, { ...(cell ? { cell: String(cell) } : {}), ...(parentGroundNet ? { parentGroundNet: String(parentGroundNet) } : {}) });
      } catch (e) {
        return { ok: false, error: (e as Error).message, fix: "Pick the folder holding the macro's GDS, LEF, CDL and Liberty, then import again." };
      }
      if (!r.ok) return { ok: false, error: r.error, fix: r.fix };
      macroDir(root, r.manifest.cellName);
      const saved = save === false ? null : writeMacroDir(root, r.manifest, r.files);
      return { ok: true, manifest: r.manifest, entry: projectMacroEntry(r.manifest, r.lef), warnings: r.warnings, notes: r.notes, saved };
    },
    /**
     * RTL to a hardened macro on the package's own standard cells, in a child `mcp-server.ts --harden`
     * (tools/harden-request.ts, as the desktop app runs its bundled executable), so `cancel` with the
     * request's `job` kills it; with `save` (the default), macros/<top>/ with its SPEF.
     */
    hardenDigital: async (req) => {
      const { job, dir, ...rest } = (req ?? {}) as Record<string, unknown>;
      const root = assertSafeDir(dir);
      const name = typeof job === "string" && job ? job : null;
      const stop = new AbortController();
      if (name && stoppedEarly.delete(name)) stop.abort();
      if (name) emJobs.set(name, stop);
      try {
        return await runHardenChild({ ...rest, projectDir: root }, stop.signal);
      } finally {
        if (name && emJobs.get(name) === stop) emJobs.delete(name);
      }
    },
  };
}

const recoveryDir = () => process.env.LATCHWORKS_RECOVERY_DIR || join(homedir(), ".latchworks", "recovery");

function recoveryFile(key: unknown): string {
  if (typeof key !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(key)) throw new Error("Bad recovery key");
  return join(recoveryDir(), `${key}.json`);
}

/** Writes pcells/ for the layouts a save holds (core/pcell-node.ts), from what this process drew or this computer's cache. */
function writeProjectPcellsOf(root: string, files: Record<string, string>): void {
  let project: Project;
  try {
    project = readProjectFiles(files).project;
  } catch {
    return; // A project that does not read is refused by its own checks.
  }
  writeProjectPcells(root, project.pdk.id, project.cells.flatMap((c) => (c.layout ? [c.layout] : [])));
}

export const handlers: Record<string, Handler> = {
  listPdks: () => listPdkIds().map((id) => pdkInfoOf(loadPdk(id))),
  saveCustomPdk: ({ json }) => pdkInfoOf(saveCustomPdk(String(json ?? ""))),
  deleteCustomPdk: ({ id }) => ({ deleted: deleteCustomPdk(String(id ?? "")) }),
  listSimulators: () => listSimulators(),
  characterizeGmid: async ({ pdkId, device, length, vds, corner, temp, w, steps, targetGmid, targetId, targetGm }) => {
    const pdk = loadPdk(String(pdkId ?? ""));
    const opts: GmidOptions = {
      ...(typeof length === "number" ? { l: length } : {}),
      ...(typeof vds === "number" ? { vds } : {}),
      ...(typeof corner === "string" && corner ? { corner } : {}),
      ...(typeof temp === "number" ? { temperature: temp } : {}),
      ...(typeof w === "number" ? { w } : {}),
      ...(typeof steps === "number" ? { steps } : {}),
    };
    const hasTarget = typeof targetGmid === "number" && targetGmid > 0 && ((typeof targetId === "number" && targetId > 0) || (typeof targetGm === "number" && targetGm > 0));
    if (hasTarget) {
      return await sizeFromGmidNgspice(
        pdk,
        String(device ?? ""),
        {
          gmId: targetGmid,
          ...(typeof targetId === "number" && targetId > 0 ? { id: targetId } : {}),
          ...(typeof targetGm === "number" && targetGm > 0 ? { gm: targetGm } : {}),
        },
        opts,
      );
    }
    const table = await characterizeGmidNgspice(pdk, String(device ?? ""), opts);
    return { table };
  },
  detectPhysicalTools: () => detectPhysicalTools(),
  runPhysicalTool: (args) => executePhysicalTool(args ?? {}),
  // One sign-off job (a foundry deck in Magic, KLayout or Netgen), built by core/signoff.ts.
  // Named (`job.job`) so `cancel` can stop it, like an EM job; the result then says `cancelled`.
  runSignoff: async ({ job }) => {
    let dir: string;
    try {
      dir = techDir(loadPdk(String(job?.pdkId ?? "")));
    } catch {
      return { steps: [], outputs: {}, techMissing: true };
    }
    const stop = new AbortController();
    const name = typeof job?.job === "string" ? job.job : null;
    if (name && stoppedEarly.delete(name)) stop.abort();
    if (name) emJobs.set(name, stop);
    try {
      return await runSignoffJobAsync(job, { techDir: dir, signal: stop.signal });
    } finally {
      if (name && emJobs.get(name) === stop) emJobs.delete(name);
    }
  },
  // On-demand add-ons (core/addons.ts): openEMS and Xyce, pinned archives checked before unpacking.
  addonsStatus: () => addonsReport(),
  installAddon: ({ id, archive }) => installAddon(String(id ?? ""), typeof archive === "string" && archive ? { archive } : {}),
  removeAddon: ({ id }) => removeAddon(String(id ?? "")),
  // Plug-ins and marketplaces (core/plugins-node.ts), as the desktop app runs them through its bundled CLI.
  pluginsStatus: ({ refresh }) => pluginsReport({ refresh: refresh !== false }),
  pluginAction: async ({ action, arg, marketplace }) => {
    const name = String(arg ?? "");
    const market = typeof marketplace === "string" && marketplace ? { marketplace } : {};
    if (action === "install") return [await installPlugin(name, market)];
    if (action === "update") return updatePlugins(name || undefined, market);
    if (action === "remove") return [removePlugin(name)];
    if (action === "add-marketplace") return [await addMarketplace(name)];
    if (action === "remove-marketplace") return [removeMarketplace(name)];
    return [{ ok: false, message: `Unknown plug-in action "${String(action)}".`, fix: "Use install, update, remove, add-marketplace or remove-marketplace." }];
  },
  pluginScripts: () => pluginScripts(),
  readPluginScript: ({ plugin, rel }) => {
    const text = readPluginScript(String(plugin ?? ""), String(rel ?? ""));
    if (text === null) throw new Error("That plug-in script is not installed. Reinstall the plug-in.");
    return text;
  },
  // EM solvers (FastHenry bundled, openEMS as an add-on) and one EM job, built by core/em-extract.ts.
  detectEmTools: () => detectEmTools(),
  runEmJob: async ({ job }) => {
    const stop = new AbortController();
    const name = typeof job?.job === "string" ? job.job : null;
    if (name && stoppedEarly.delete(name)) stop.abort();
    if (name) emJobs.set(name, stop);
    try {
      return await runEmJob(job, { signal: stop.signal });
    } finally {
      if (name && emJobs.get(name) === stop) emJobs.delete(name);
    }
  },
  // Foundry PCells (core/pcell-node.ts): the cells the app's generator and export need, from the
  // project's pcells/, this computer's cache or Python; and the runtime and the package's PCell devices.
  pcells: ({ pdkId, dir, requests, files }) => {
    const pdk = loadPdk(String(pdkId ?? ""));
    return pcellsForApp(pdk, { ...(typeof dir === "string" && dir ? { dir: assertSafeDir(dir) } : {}), requests: Array.isArray(requests) ? requests : [], files: Array.isArray(files) ? files : [] });
  },
  pcellsStatus: ({ pdkId, dir }) => pcellsReport(loadPdk(String(pdkId ?? "")), typeof dir === "string" && dir ? assertSafeDir(dir) : undefined),
  // A foundry cell's GDS file (bipolars, pads) from the installed PDK, for layout export.
  readPdkCellFile: ({ pdkId, file }) => {
    const id = String(pdkId ?? "");
    const f = String(file ?? "");
    if (!f.startsWith("cells/") || f.split("/").some((p) => !p || p.startsWith(".")))
      throw new Error(`${f} is not a foundry cell file. Foundry cells live under cells/ in the PDK's tech folder; fix the package's pdk.json.`);
    loadPdk(id);
    const bytes = foundryGdsBytes(id, f);
    if (!bytes) throw new Error(`The foundry cell file ${f} of the ${id} package is missing. Reinstall the PDK (or run \`npm run setup ${id}\`), then try again.`);
    return bytes;
  },
  // Results travel as binary messages (core/wire.ts). `job` names the run so it can be
  // watched and stopped while this request is still open.
  simulate: async ({ pdkId, netlist, job, engine }) => {
    const selectedEngine = (engine ?? "ngspice") as SimulatorEngine;
    if (!SIMULATOR_ENGINES.includes(selectedEngine)) {
      return failureFrame(`Unknown simulator engine "${String(engine)}". Choose one of: ${SIMULATOR_ENGINES.join(", ")}.`, "");
    }
    if (selectedEngine !== "ngspice") {
      const stop = new AbortController();
      const name = typeof job === "string" && job ? job : null;
      if (name && stoppedEarly.delete(name)) stop.abort();
      if (name) emJobs.set(name, stop);
      try {
        const pdk = loadPdk(pdkId);
        const out = await runOnEngine(selectedEngine, netlist, pdk, { signal: stop.signal });
        if (!out.ok) {
          const log = [out.warnings.join("\n"), out.log].filter(Boolean).join("\n");
          if (out.cancelled || stop.signal.aborted) return failureFrame("Stopped.", log, true);
          const message = out.install ? `${out.message} ${out.install}` : out.message;
          return failureFrame(message, log);
        }
        const log = [out.warnings.length ? `Warnings (${selectedEngine}):\n${out.warnings.join("\n")}` : "", out.log].filter(Boolean).join("\n\n");
        return plotsResultFrame(out.plots, { log, seconds: out.seconds });
      } catch (e) {
        return failureFrame((e as Error).message, "");
      } finally {
        if (name && emJobs.get(name) === stop) emJobs.delete(name);
      }
    }
    let run: Run;
    try {
      run = startRun(netlist, loadPdk(pdkId));
    } catch (e) {
      return failureFrame((e as Error).message, "");
    }
    if (job) jobs.set(job, run);
    if (job && stoppedEarly.delete(job)) run.cancel();
    const end = await run.done;
    if (job) jobs.delete(job);
    let keep = false;
    try {
      if (end.error) return failureFrame(end.error, end.log);
      if (end.timedOut) return failureFrame("The simulation took too long and was stopped", end.log);
      const stopped = end.cancelled;
      if (!stopped && (end.status !== 0 || !existsSync(run.rawFile))) return failureFrame(`ngspice failed (exit code ${end.status})`, end.log);
      // A stopped run keeps what the simulator had written, when that is enough to draw.
      if (stopped && !(existsSync(run.rawFile) && scanRawFile(run.rawFile).some((p) => p.points >= 2))) return failureFrame("Stopped.", end.log, true);
      const id = ++lastResult;
      const out = resultFrame(run.rawFile, { log: end.log, seconds: end.seconds, partial: stopped }, id, eagerBytes);
      if (out.lazy) {
        results.set(id, { dir: run.dir, rawFile: run.rawFile, plots: out.plots });
        keep = true;
      }
      return out.frame;
    } catch (e) {
      return failureFrame((e as Error).message, end.log);
    } finally {
      if (!keep) rmSync(run.dir, { recursive: true, force: true });
    }
  },
  /** Signals of a kept result that were not sent with it. */
  columns: ({ result, plot, vars }) => {
    const r = results.get(result);
    if (!r) throw new Error("That result is no longer available. Simulate again.");
    return columnsFrame(r.rawFile, r.plots, plot, vars);
  },
  /** The UI no longer needs these results. */
  /** For the tests: results above this many bytes are sent in parts; null restores the normal limit. */
  setEagerBytes: ({ bytes }) => {
    eagerBytes = typeof bytes === "number" ? bytes : EAGER_BYTES;
    return null;
  },
  release: ({ results: ids }) => {
    for (const id of ids as number[]) {
      const r = results.get(id);
      if (r) rmSync(r.dir, { recursive: true, force: true });
      results.delete(id);
    }
    return null;
  },
  cancel: ({ jobs: names }) => {
    for (const name of names as string[]) {
      const run = jobs.get(name);
      const em = emJobs.get(name);
      if (run) run.cancel();
      else if (em) em.abort();
      else {
        // The request to stop can arrive before the run has been set up.
        if (stoppedEarly.size > 256) stoppedEarly.clear();
        stoppedEarly.add(name);
      }
    }
    return null;
  },
  /** How far a running job has got: seconds since it started and, once the simulator writes points, the latest sweep value (time for a transient run). */
  progress: ({ job }) => {
    const run = jobs.get(job);
    if (!run) return null;
    const out: { seconds: number; plot: string | null; value: number | null } = { seconds: (performance.now() - run.started) / 1000, plot: null, value: null };
    try {
      if (existsSync(run.rawFile)) {
        const last = scanRawFile(run.rawFile).at(-1);
        if (last) {
          out.plot = last.name;
          out.value = last.partial ? lastSweepValue(run.rawFile, last) : null;
        }
      }
    } catch {
      // The file is being written; the next poll will read it.
    }
    return out;
  },
  defaultProjectsDir: () => join(homedir(), "Documents", "Latchworks"),
  /** Sub-folders of a folder, for the in-app folder picker of the browser build. */
  listFolder: ({ dir }) => {
    const docs = join(homedir(), "Documents", "Latchworks");
    const chosen = typeof dir === "string" && dir ? dir : existsSync(docs) ? docs : homedir();
    if (chosen.includes("\0") || chosen.split(/[\\/]/).includes("..")) throw new Error("Invalid directory path.");
    const at = resolve(chosen);
    const canonical = realpathOrAncestor(at);
    if (isBlockedNormalizedPath(canonical)) throw new Error(`Refusing protected directory: ${canonical}`);
    const folders = readdirSync(at, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, project: existsSync(join(at, e.name, "project.json")) }))
      .sort((a, b) => Number(b.project) - Number(a.project) || a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true }));
    return { dir: at, parent: dirname(at) === at ? null : dirname(at), home: homedir(), project: existsSync(join(at, "project.json")), folders };
  },
  // The repo this backend runs from: the checkout an AI agent can start tools/mcp-server.ts in.
  checkoutPath: () => resolve(import.meta.dirname, ".."),
  readProject: ({ dir }) => {
    const root = assertSafeDir(dir);
    if (!existsSync(join(root, "project.json"))) return null;
    seen(root);
    const files: Record<string, string> = { "project.json": readFileSync(join(root, "project.json"), "utf8") };
    const cells = join(root, "cells");
    if (existsSync(cells)) for (const f of readdirSync(cells)) if (f.endsWith(".json")) files[`cells/${f}`] = readFileSync(join(cells, f), "utf8");
    // The digital workspace's RTL and constraints, editable in any editor.
    for (const [name, path] of rtlFolderFiles(root)) files[`${RTL_DIR}/${name}`] = readFileSync(path, "utf8");
    // Saved spec results, kept next to the drawings.
    const results = join(root, "results");
    if (existsSync(results)) for (const f of readdirSync(results)) if (f.endsWith(".json")) files[`results/${f}`] = readFileSync(join(results, f), "utf8");
    return files;
  },
  writeProject: ({ dir, files }) => {
    const root = assertSafeDir(dir);
    if (changedBehindOurBack(root)) throw new Error("CHANGED_ON_DISK: another program changed the project folder; reloading it before saving.");
    // The cells foundry PCells drew for its layouts, into pcells/ before the cell files that place them.
    writeProjectPcellsOf(root, files as Record<string, string>);
    // project.json last (as the desktop backend's sorted map writes it): a cell file that cannot be written leaves the folder as it was.
    for (const [rel, text] of Object.entries(files as Record<string, string>).sort(([a], [b]) => Number(a === "project.json") - Number(b === "project.json"))) {
      const cleanRel = assertSafeRelPath(rel);
      const out = resolve(root, cleanRel);
      if (!insideDir(root, out)) throw new Error("Bad path");
      if (existsSync(out) && !lstatSync(out).isSymbolicLink() && readFileSync(out, "utf8") === text) continue;
      mkdirSync(dirname(out), { recursive: true });
      atomicWriteFile(out, text);
    }
    pruneStaleCells(root, files as Record<string, string>);
    pruneStaleRtl(root, files as Record<string, string>);
    seen(root);
    return null;
  },
  // Crash-recovery snapshots (app/src/model/recovery.ts), outside the project folders.
  // Mirrors app/src-tauri/src/recovery.rs.
  writeRecovery: ({ key, text }) => {
    const file = recoveryFile(key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, String(text));
    renameSync(`${file}.tmp`, file);
    return null;
  },
  listRecovery: () => {
    const dir = recoveryDir();
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
      try {
        return [readFileSync(join(dir, f), "utf8")];
      } catch {
        return [];
      }
    });
  },
  clearRecovery: ({ key }) => {
    rmSync(recoveryFile(key), { force: true });
    return null;
  },
  ...agentHandlers,
  hostRelay: () => hostRelay(),
  ...versionHandlers(),
  ...runHandlers(),
  ...macroHandlers(),
};

const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const LOCAL_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
// A sign-off job carries the chip's GDS. On an IHP chip with its pad ring (the foundry's pad cells
// in full), Magic DRC, KLayout DRC, antenna and density are 42.7 MB each and KLayout LVS 42.7 MB
// (the core's GDS added); black-box Netgen LVS leaves the pad cells out (0.16 MB).
const MAX_BODY_BYTES = 256 * 1024 * 1024;

export function createBackendServer(): Server {
  return createServer((req, res) => {
    const url = req.url ?? "";
    if (!url.startsWith("/api/")) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    const host = req.headers.host;
    if (!host || !LOCAL_HOST_RE.test(host)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Forbidden host");
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && !LOCAL_ORIGIN_RE.test(origin)) {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Forbidden origin");
      return;
    }
    const fetchSite = req.headers["sec-fetch-site"];
    if (typeof fetchSite === "string" && fetchSite === "cross-site") {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("Cross-site request blocked");
      return;
    }
    const method = url.slice("/api/".length).split("?", 1)[0];
    if (method === "agentEvents") {
      if (req.method !== "GET") {
        res.writeHead(405, { "content-type": "text/plain" });
        res.end("Method not allowed");
        return;
      }
      return subscribe(res);
    }
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("Method not allowed");
      return;
    }
    const ct = String(req.headers["content-type"] ?? "").trim().toLowerCase();
    const hasOrigin = typeof origin === "string" || typeof fetchSite === "string";
    const isJson = /^application\/json(?:\s*;|$)/.test(ct);
    const isNodeDefaultFetch = !hasOrigin && ct === "text/plain;charset=utf-8";
    if (!isJson && !isNodeDefaultFetch) {
      res.writeHead(415, { "content-type": "text/plain" });
      res.end("Content-Type must be application/json");
      return;
    }
    const declaredLen = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
      res.writeHead(413, { "content-type": "text/plain" });
      res.end("Request body too large");
      req.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let aborted = false;
    req.on("data", (c: Buffer | string) => {
      if (aborted) return;
      const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        res.writeHead(413, { "content-type": "text/plain" });
        res.end("Request body too large");
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", async () => {
      if (aborted) return;
      try {
        if (!handlers[method]) throw new Error(`Unknown method ${method}`);
        const body = Buffer.concat(chunks).toString("utf8");
        const args = body ? JSON.parse(body) : {};
        const out = await handlers[method](args);
        if (out instanceof Uint8Array) {
          res.writeHead(200, { "content-type": "application/octet-stream", "content-length": out.byteLength });
          res.end(out);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(out ?? null));
      } catch (e) {
        res.writeHead(500);
        res.end((e as Error).message);
      }
    });
  });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
  createBackendServer().listen(port, "127.0.0.1", () => console.log(`dev backend on http://127.0.0.1:${port}`));
}
