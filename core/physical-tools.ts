// Optional bridge to native physical-design tools (Node / CLI / Tauri sidecar only).
// Latchworks never needs these: DRC, LVS, PEX and the RTL-to-GDS flow all have built-in,
// zero-Docker engines. When a tool is on PATH it can be offered as a sign-off cross-check.
// Do not import this module from browser code: it uses node:child_process.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { SignoffJob, SignoffRun, SignoffStepResult } from "./signoff.ts";

export type PhysicalTool = "klayout" | "netgen" | "magic" | "yosys" | "openroad";

export interface ToolInfo {
  name: PhysicalTool;
  available: boolean;
  version: string | null;
  path: string | null;
  /** What Latchworks would use it for. */
  role: string;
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

/** Where a tool's program is: LATCHWORKS_<TOOL> when set, else the first match on PATH. */
export function toolPath(name: PhysicalTool, path?: string): string | null {
  const fromEnv = process.env[TOOLS[name].env];
  return fromEnv && existsSync(fromEnv) ? fromEnv : which(name, path);
}

/** Detects one tool: its path (PATH or LATCHWORKS_<TOOL>) and version. Never throws. */
export function detectTool(name: PhysicalTool, opts: { timeoutMs?: number; path?: string } = {}): ToolInfo {
  const def = TOOLS[name];
  const fromEnv = process.env[def.env];
  const path = fromEnv && existsSync(fromEnv) ? fromEnv : which(name, opts.path);
  if (!path) return { name, available: false, version: null, path: null, role: def.role };
  let version: string | null = null;
  try {
    const r = spawnSync(path, def.args, { encoding: "utf8", timeout: opts.timeoutMs ?? 5000, windowsHide: true, input: "" });
    const text = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
    const m = /(\d+\.\d+(?:\.\d+)?(?:[-+.][\w.]+)?)/.exec(text);
    version = m ? m[1] : text.trim().split("\n")[0]?.slice(0, 80) || null;
    if (r.error) return { name, available: false, version: null, path, role: def.role };
  } catch {
    return { name, available: false, version: null, path, role: def.role };
  }
  return { name, available: true, version, path, role: def.role };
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
  const r = spawnSync(tool.path, args, { cwd: opts.cwd, encoding: "utf8", timeout: opts.timeoutMs ?? 600_000, windowsHide: true, input: opts.input ?? "" });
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
  const fill = (s: string) => s.replaceAll("{tech}", tech);
  const dir = mkdtempSync(join(tmpdir(), `latchworks-${job.check}-`));
  const steps: SignoffStepResult[] = [];
  const outputs: Record<string, string> = {};
  try {
    for (const f of job.files) {
      if (!/^[A-Za-z0-9_.$-]+$/.test(f.name)) continue;
      writeFileSync(join(dir, f.name), f.base64 !== undefined ? Buffer.from(f.base64, "base64") : (f.text ?? ""));
    }
    for (const step of job.steps) {
      const program = toolPath(step.tool, opts.path);
      if (!program) {
        steps.push({ tool: step.tool, code: null, stdout: "", stderr: "", missing: true });
        break;
      }
      const env = { ...process.env, ...Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, fill(v)])) };
      const r = spawnSync(program, step.args.map(fill), { cwd: dir, env, encoding: "utf8", timeout: opts.timeoutMs ?? 600_000, windowsHide: true, input: "", maxBuffer: 64 * 1024 * 1024 });
      steps.push({ tool: step.tool, code: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "") });
      if (r.error) break;
    }
    for (const name of job.outputs) {
      const f = join(dir, name);
      if (/^[A-Za-z0-9_.$-]+$/.test(name) && existsSync(f)) outputs[name] = readFileSync(f, "utf8");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { steps, outputs };
}
