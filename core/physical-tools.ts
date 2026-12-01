// Bridge to native physical-design tools (Node / CLI / Tauri sidecar only).
// DRC, LVS, PEX and the RTL-to-GDS flow all have built-in engines; the foundry sign-off decks
// run on KLayout, Magic and Netgen, which ship with Latchworks (core/signoff-tools.ts).
// A tool is found as LATCHWORKS_<TOOL>, else the bundled copy, else on PATH.
// Do not import this module from browser code: it uses node:child_process.

import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SignoffJob, SignoffRun, SignoffStepResult } from "./signoff.ts";
import { bundledTool, launchCommand, TECH_LINK, techNeedsLink, type ToolLaunch } from "./signoff-tools.ts";

export type PhysicalTool = "klayout" | "netgen" | "magic" | "yosys" | "openroad";

export interface ToolInfo {
  name: PhysicalTool;
  available: boolean;
  version: string | null;
  path: string | null;
  /** What Latchworks would use it for. */
  role: string;
  /** Where it was found: the copy bundled with Latchworks, LATCHWORKS_<TOOL>, or PATH. */
  source?: "bundled" | "env" | "path";
}

const TOOLS: Record<PhysicalTool, { args: string[]; role: string; env: string }> = {
  klayout: { args: ["-v"], role: "DRC / layout viewing", env: "LATCHWORKS_KLAYOUT" },
  netgen: { args: ["-batch", "quit"], role: "LVS", env: "LATCHWORKS_NETGEN" },
  magic: { args: ["--version"], role: "DRC / PEX", env: "LATCHWORKS_MAGIC" },
  yosys: { args: ["-V"], role: "Synthesis", env: "LATCHWORKS_YOSYS" },
  openroad: { args: ["-version"], role: "Place and route", env: "LATCHWORKS_OPENROAD" },
};

export const PHYSICAL_TOOLS = Object.keys(TOOLS) as PhysicalTool[];

/** Finds an executable on PATH (with Windows extensions). */
export function which(name: string, path = process.env.PATH ?? ""): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, name + ext.toLowerCase());
      const fullUpper = join(dir, name + ext);
      for (const f of [full, fullUpper]) {
        try {
          if (existsSync(f) && statSync(f).isFile()) return f;
        } catch {}
      }
    }
  }
  return null;
}

/** How to start a tool: LATCHWORKS_<TOOL> when it names a file, else the bundled copy, else PATH. */
export function toolLaunch(name: PhysicalTool, path?: string): ToolLaunch | null {
  const fromEnv = process.env[TOOLS[name].env];
  if (fromEnv && existsSync(fromEnv)) return { program: fromEnv, version: null, source: "env", prefixArgs: [], env: {}, paths: "native" };
  const bundled = bundledTool(name);
  if (bundled) return bundled;
  const found = which(name, path);
  return found ? { program: found, version: null, source: "path", prefixArgs: [], env: {}, paths: "native" } : null;
}

/** Where a tool's program is (see toolLaunch). */
export function toolPath(name: PhysicalTool, path?: string): string | null {
  return toolLaunch(name, path)?.program ?? null;
}

/** Detects one tool: where it is (toolLaunch) and its version. Never throws. */
export function detectTool(name: PhysicalTool, opts: { timeoutMs?: number; path?: string } = {}): ToolInfo {
  const def = TOOLS[name];
  const launch = toolLaunch(name, opts.path);
  if (!launch) return { name, available: false, version: null, path: null, role: def.role };
  const path = launch.program;
  const source = launch.source;
  // The bundled copies say their version; running them is not needed to know it.
  if (launch.source === "bundled") return { name, available: true, version: launch.version, path, role: def.role, source };
  let version: string | null = null;
  try {
    const r = spawnSync(path, def.args, { encoding: "utf8", timeout: opts.timeoutMs ?? 5000, windowsHide: true, input: "" });
    const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    const m = /(\d+\.\d+(?:\.\d+)?(?:[-+.][\w.]+)?)/.exec(text);
    version = m ? m[1] : text.trim().split("\n")[0]?.slice(0, 80) || null;
    if (r.error) return { name, available: false, version: null, path, role: def.role, source };
  } catch {
    return { name, available: false, version: null, path, role: def.role, source };
  }
  return { name, available: true, version, path, role: def.role, source };
}

/** Detects every supported tool. */
export function detectPhysicalTools(opts: { timeoutMs?: number; path?: string } = {}): Record<PhysicalTool, ToolInfo> {
  return Object.fromEntries(PHYSICAL_TOOLS.map((t) => [t, detectTool(t, opts)])) as Record<PhysicalTool, ToolInfo>;
}

export type Engine = "builtin" | PhysicalTool;

export interface EnginePlan {
  drc: Engine;
  lvs: Engine;
  pex: Engine;
  synthesis: Engine;
  placeRoute: Engine;
  /** One line per task: which engine and why. */
  notes: string[];
}

/**
 * Which engine runs each task. Built-in engines are always used unless `preferNative` is
 * set and a native tool is available; the built-in ones need no installation.
 */
export function chooseEngines(tools: Partial<Record<PhysicalTool, ToolInfo>> = {}, opts: { preferNative?: boolean } = {}): EnginePlan {
  const has = (t: PhysicalTool) => !!opts.preferNative && !!tools[t]?.available;
  const pick = (task: string, candidates: PhysicalTool[]): Engine => {
    const t = candidates.find(has);
    return t ?? "builtin";
  };
  const plan = {
    drc: pick("drc", ["klayout", "magic"]),
    lvs: pick("lvs", ["netgen"]),
    pex: pick("pex", ["magic"]),
    synthesis: pick("synthesis", ["yosys"]),
    placeRoute: pick("pnr", ["openroad"]),
  };
  const notes = Object.entries(plan).map(([task, e]) => (e === "builtin" ? `${task}: Latchworks built-in engine` : `${task}: ${e} ${tools[e]?.version ?? ""} at ${tools[e]?.path}`.trim()));
  return { ...plan, notes };
}

/** Runs a native tool in batch mode. Returns its output; never throws. */
export function runNativeTool(tool: ToolInfo, args: string[], opts: { cwd?: string; timeoutMs?: number; input?: string } = {}): { ok: boolean; code: number | null; stdout: string; stderr: string } {
  if (!tool.available || !tool.path) return { ok: false, code: null, stdout: "", stderr: `${tool.name} is not installed` };
  // A bundled tool starts through its tool.json (its own arguments and variables).
  const launch = tool.source === "bundled" && (tool.name === "klayout" || tool.name === "magic" || tool.name === "netgen") ? bundledTool(tool.name) : null;
  const cmd = launch ? launchCommand(launch, args) : { program: tool.path, args, env: process.env };
  const r = spawnSync(cmd.program, cmd.args, { cwd: opts.cwd, env: cmd.env, encoding: "utf8", timeout: opts.timeoutMs ?? 600_000, windowsHide: true, input: opts.input ?? "" });
  return { ok: !r.error && r.status === 0, code: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "") };
}

// ---------- sign-off jobs (core/signoff.ts) ----------

/**
 * Runs a sign-off job: writes its files into a fresh folder, runs each program there and
 * reads the outputs back. `techDir` is the PDK's installed tech folder ("{tech}" in the
 * job). Never throws; a missing program or tech folder is reported in the result.
 */
export function runSignoffJob(job: SignoffJob, opts: { techDir: string; timeoutMs?: number; path?: string }): SignoffRun {
  if (!existsSync(opts.techDir)) return { steps: [], outputs: {}, techMissing: true };
  const tech = opts.techDir.replace(/\\/g, "/");
  const dir = mkdtempSync(join(tmpdir(), `latchworks-${job.check}-`));
  // A tech path with a space reaches Magic and Netgen through a link in the job folder.
  const links: string[] = [];
  const linked = job.steps.some((s) => techNeedsLink(tech, s.tool)) && placeTech(opts.techDir, join(dir, TECH_LINK), magicRcFolder(job), links);
  const fillFor = (tool: string) => (s: string) => s.replaceAll("{tech}", linked && techNeedsLink(tech, tool) ? TECH_LINK : tech);
  const steps: SignoffStepResult[] = [];
  const outputs: Record<string, string> = {};
  try {
    for (const f of job.files) {
      if (!/^[A-Za-z0-9_.$-]+$/.test(f.name)) continue;
      writeFileSync(join(dir, f.name), f.base64 !== undefined ? Buffer.from(f.base64, "base64") : (f.text ?? ""));
    }
    for (const step of job.steps) {
      const launch = toolLaunch(step.tool, opts.path);
      if (!launch) {
        steps.push({ tool: step.tool, code: null, stdout: "", stderr: "", missing: true });
        break;
      }
      const fill = fillFor(step.tool);
      const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, fill(v)]));
      const cmd = launchCommand(launch, step.args.map(fill), stepEnv);
      const r = spawnSync(cmd.program, cmd.args, { cwd: dir, env: cmd.env, encoding: "utf8", timeout: opts.timeoutMs ?? 600_000, windowsHide: true, input: "", maxBuffer: 64 * 1024 * 1024 });
      steps.push({ tool: step.tool, code: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "") });
      if (r.error) break;
    }
    for (const name of job.outputs) {
      const f = join(dir, name);
      if (/^[A-Za-z0-9_.$-]+$/.test(name) && existsSync(f)) outputs[name] = readFileSync(f, "utf8");
    }
  } finally {
    // The links go first, on their own, so nothing behind them is touched.
    for (const l of links) unlinkDir(l);
    rmSync(dir, { recursive: true, force: true });
  }
  return { steps, outputs };
}

/**
 * Puts the tech folder at `at` (in the job folder) for Magic and Netgen: real folders down to
 * the folder of Magic's rc file (`chain`), the files on the way copied (a rc file that finds its
 * tech file with `file normalize [info script]` would otherwise follow a link back to the path
 * with a space), every other folder linked (a junction on Windows, which needs no privilege) or,
 * where no link can be made, copied. The links made are added to `links`.
 */
function placeTech(src: string, at: string, chain: string[], links: string[]): boolean {
  try {
    mkdirSync(at);
    for (const e of readdirSync(src)) {
      const from = join(src, e), to = join(at, e);
      if (!statSync(from).isDirectory()) copyFileSync(from, to);
      else if (chain[0] === e) placeTech(from, to, chain.slice(1), links);
      else if (linkDir(from, to)) links.push(to);
      else cpSync(from, to, { recursive: true, dereference: true });
    }
    return true;
  } catch {
    return false;
  }
}

/** The folders from the tech folder down to the one of a Magic step's rc file (`-rcfile {tech}/...`). */
function magicRcFolder(job: SignoffJob): string[] {
  for (const s of job.steps) {
    const i = s.args.indexOf("-rcfile");
    const rc = i >= 0 ? s.args[i + 1] : undefined;
    if (s.tool === "magic" && rc?.startsWith("{tech}/")) return rc.slice("{tech}/".length).split("/").slice(0, -1);
  }
  return [];
}

function linkDir(from: string, to: string): boolean {
  try {
    symlinkSync(from, to, process.platform === "win32" ? "junction" : "dir");
    if (existsSync(to)) return true;
    unlinkDir(to);
  } catch {
    // no links on this file system
  }
  return false;
}

/** Removes a link alone, never what it points to. */
function unlinkDir(at: string) {
  try {
    if (!lstatSync(at).isSymbolicLink()) return;
    try {
      unlinkSync(at);
    } catch {
      rmdirSync(at); // a Windows junction
    }
  } catch {
    // already gone
  }
}
