// Bridge to native physical-design tools (Node / CLI / Tauri sidecar only).
// DRC, LVS, PEX and the RTL-to-GDS flow all have built-in engines; the foundry sign-off decks
// run on KLayout, Magic and Netgen, which ship with Latchworks (core/signoff-tools.ts).
// A tool is found as LATCHWORKS_<TOOL>, else the bundled copy, else on PATH.
// Do not import this module from browser code: it uses node:child_process.

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { delimiter, join } from "node:path";
import type { SignoffJob, SignoffRun, SignoffStepResult } from "./signoff.ts";
import type { ToolVersion } from "./version-pins.ts";
import { EM_TOOL_INFO, EM_TOOLS, type EmJob, type EmRun, type EmStepResult, type EmTool, type EmToolInfo } from "./em-job.ts";
import { bundledTool, launchCommand, TECH_LINK, techNeedsLink, type ToolLaunch } from "./signoff-tools.ts";
import { addonLaunch } from "./addons-node.ts";
import { readCachedSignoffRun, signoffCacheDir, signoffCacheKey, signoffRunCacheable, writeCachedSignoffRun } from "./signoff-cache.ts";

export type PhysicalTool = "klayout" | "netgen" | "magic" | "yosys" | "openroad";

export interface ToolInfo {
  name: PhysicalTool;
  available: boolean;
  version: string | null;
  path: string | null;
  /** What Latchworks would use it for. */
  role: string;
  /** Where it was found: the copy bundled with Latchworks, LATCHWORKS_<TOOL>, an add-on, or PATH. */
  source?: "bundled" | "env" | "path" | "addon";
}

const TOOLS: Record<PhysicalTool, { args: string[]; role: string; env: string }> = {
  klayout: { args: ["-v"], role: "DRC / layout viewing", env: "LATCHWORKS_KLAYOUT" },
  netgen: { args: ["-batch", "quit"], role: "LVS", env: "LATCHWORKS_NETGEN" },
  magic: { args: ["--version"], role: "DRC / PEX", env: "LATCHWORKS_MAGIC" },
  yosys: { args: ["-V"], role: "Synthesis", env: "LATCHWORKS_YOSYS" },
  openroad: { args: ["-version"], role: "Place and route", env: "LATCHWORKS_OPENROAD" },
};

export const PHYSICAL_TOOLS = Object.keys(TOOLS) as PhysicalTool[];

/**
 * Why `openroad` runs nothing when asked to (dev backend; `OPENROAD_NOT_CONFIGURED` in
 * app/src-tauri/src/signoff.rs says the same): there is no OpenROAD flow behind it, and a
 * placeholder script that exits 0 would read as a passed check.
 */
export const OPENROAD_NOT_CONFIGURED =
  "OpenROAD place and route needs a configured foundry standard-cell flow (the PDK's Liberty timing, cell and technology LEF, a floorplan and a place-and-route script), and Latchworks has none set up for OpenROAD, so nothing was run and nothing was checked. Harden the design with the foundry standard-cell library in the digital flow (or import a hardened foundry macro), then run DRC and LVS on the result in the layout workspace.";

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

/** A sign-off job's folder, set up: its files written and, where Magic or Netgen need it, the tech folder placed. */
function prepareSignoffRun(job: SignoffJob, techDir: string): { dir: string; links: string[]; fillFor: (tool: string) => (s: string) => string } {
  const tech = techDir.replace(/\\/g, "/");
  const dir = mkdtempSync(join(tmpdir(), `latchworks-${job.check}-`));
  // A tech path with a space reaches Magic and Netgen through a link in the job folder.
  const links: string[] = [];
  const linked = job.steps.some((s) => techNeedsLink(tech, s.tool)) && placeTech(techDir, join(dir, TECH_LINK), magicRcFolder(job), links);
  const fillFor = (tool: string) => (s: string) => s.replaceAll("{tech}", linked && techNeedsLink(tech, tool) ? TECH_LINK : tech);
  try {
    for (const f of job.files) {
      if (!/^[A-Za-z0-9_.$-]+$/.test(f.name)) continue;
      writeFileSync(join(dir, f.name), f.base64 !== undefined ? Buffer.from(f.base64, "base64") : (f.text ?? ""));
    }
  } catch (e) {
    removeSignoffRun(dir, links);
    throw e;
  }
  return { dir, links, fillFor };
}

function readSignoffOutputs(job: SignoffJob, dir: string): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const name of job.outputs) {
    const f = join(dir, name);
    if (/^[A-Za-z0-9_.$-]+$/.test(name) && existsSync(f)) outputs[name] = readFileSync(f, "utf8");
  }
  return outputs;
}

function removeSignoffRun(dir: string, links: string[]) {
  // The links go first, on their own, so nothing behind them is touched.
  for (const l of links) unlinkDir(l);
  rmSync(dir, { recursive: true, force: true });
}

/** How a sign-off job runs. */
export interface SignoffRunOptions {
  /** The PDK's installed tech folder ("{tech}" in the job). */
  techDir: string;
  /** Each program's time limit (default 10 minutes). */
  timeoutMs?: number;
  /** Where to look for the programs after LATCHWORKS_<TOOL> and the bundled copies. */
  path?: string;
  /**
   * Reuse the result of an earlier run with exactly the same inputs instead of running the deck
   * again (core/signoff-cache.ts; default on, LATCHWORKS_SIGNOFF_CACHE=0 turns it off). `false`
   * always runs the deck (and keeps nothing).
   */
  cache?: boolean;
}

/** Where a job's result is kept, or null when it is not (cache off, or a program missing: the run reports that). */
function signoffCacheFor(job: SignoffJob, opts: SignoffRunOptions, launches: (ToolLaunch | null)[]): { dir: string; key: string } | null {
  if (opts.cache === false || !job.steps.length || launches.some((l) => !l)) return null;
  const dir = signoffCacheDir();
  if (!dir) return null;
  try {
    return { dir, key: signoffCacheKey(job, opts.techDir, launches as ToolLaunch[]) };
  } catch {
    return null;
  }
}

/** The run, kept for next time when it finished cleanly, with the programs that made it. */
function kept(job: SignoffJob, cache: { dir: string; key: string } | null, run: SignoffRun, launches: (ToolLaunch | null)[]): SignoffRun {
  if (cache && signoffRunCacheable(job, run)) writeCachedSignoffRun(cache.dir, cache.key, run);
  return withTools(run, job, launches);
}

/**
 * Each step's program, with the version its tool.json gives (null for one found on PATH or through
 * LATCHWORKS_<TOOL>, which a run never starts just to ask: `signoffVersions` in
 * core/versions-node.ts asks those once), as the run's record (core/version-pins.ts).
 */
function withTools(run: SignoffRun, job: SignoffJob, launches: (ToolLaunch | null)[]): SignoffRun {
  const seen = new Set<string>();
  const tools: ToolVersion[] = [];
  job.steps.forEach((s, i) => {
    const l = launches[i];
    if (!l || seen.has(s.tool)) return;
    seen.add(s.tool);
    tools.push({ tool: s.tool, version: l.version, source: l.source });
  });
  return tools.length ? { ...run, tools } : run;
}

/**
 * Runs a sign-off job: writes its files into a fresh folder, runs each program there and
 * reads the outputs back. `techDir` is the PDK's installed tech folder ("{tech}" in the
 * job). Never throws; a missing program or tech folder is reported in the result.
 * (The CLI and the MCP server wait for it; a backend that must stay responsive and stop a run
 * on request uses `runSignoffJobAsync`.)
 */
export function runSignoffJob(job: SignoffJob, opts: SignoffRunOptions): SignoffRun {
  if (!existsSync(opts.techDir)) return { steps: [], outputs: {}, techMissing: true };
  const launches = job.steps.map((s) => toolLaunch(s.tool, opts.path));
  const cache = signoffCacheFor(job, opts, launches);
  const hit = cache && readCachedSignoffRun(cache.dir, cache.key);
  if (hit) return withTools(hit, job, launches);
  const steps: SignoffStepResult[] = [];
  let run: ReturnType<typeof prepareSignoffRun> | null = null;
  try {
    run = prepareSignoffRun(job, opts.techDir);
    for (const [i, step] of job.steps.entries()) {
      const launch = launches[i];
      if (!launch) {
        steps.push({ tool: step.tool, code: null, stdout: "", stderr: "", missing: true });
        break;
      }
      const fill = run.fillFor(step.tool);
      const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, fill(v)]));
      const cmd = launchCommand(launch, step.args.map(fill), stepEnv);
      const limit = opts.timeoutMs ?? 600_000;
      const r = spawnSync(cmd.program, cmd.args, { cwd: run.dir, env: cmd.env, encoding: "utf8", timeout: limit, windowsHide: true, input: "", maxBuffer: 64 * 1024 * 1024 });
      const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
      steps.push({ tool: step.tool, code: timedOut ? null : r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : ""), ...(timedOut ? { timedOutMin: limit / 60_000 } : {}) });
      if (r.error) break;
    }
    return kept(job, cache, { steps, outputs: readSignoffOutputs(job, run.dir) }, launches);
  } finally {
    if (run) removeSignoffRun(run.dir, run.links);
  }
}

/**
 * `runSignoffJob` without blocking: each program runs in its own process group, and `signal`
 * stops the run (the program and its children are killed, nothing is read back, and the result
 * says `cancelled`). Never rejects.
 */
export async function runSignoffJobAsync(job: SignoffJob, opts: SignoffRunOptions & { signal?: AbortSignal }): Promise<SignoffRun> {
  if (!existsSync(opts.techDir)) return { steps: [], outputs: {}, techMissing: true };
  if (opts.signal?.aborted) return { steps: [], outputs: {}, cancelled: true };
  const launches = job.steps.map((s) => toolLaunch(s.tool, opts.path));
  const cache = signoffCacheFor(job, opts, launches);
  const hit = cache && readCachedSignoffRun(cache.dir, cache.key);
  if (hit) return withTools(hit, job, launches);
  const steps: SignoffStepResult[] = [];
  let run: ReturnType<typeof prepareSignoffRun> | null = null;
  let cancelled = false;
  try {
    run = prepareSignoffRun(job, opts.techDir);
    for (const [i, step] of job.steps.entries()) {
      if (opts.signal?.aborted) {
        cancelled = true;
        break;
      }
      const launch = launches[i];
      if (!launch) {
        steps.push({ tool: step.tool, code: null, stdout: "", stderr: "", missing: true });
        break;
      }
      const fill = run.fillFor(step.tool);
      const stepEnv = Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, fill(v)]));
      const cmd = launchCommand(launch, step.args.map(fill), stepEnv);
      const limit = opts.timeoutMs ?? 600_000;
      const r = await runProcess(cmd.program, cmd.args, { cwd: run.dir, env: cmd.env, timeoutMs: limit, signal: opts.signal, keepBytes: 64 * 1024 * 1024 });
      steps.push({ tool: step.tool, code: r.code, stdout: r.stdout, stderr: r.stderr, ...(r.timedOut ? { timedOutMin: limit / 60_000 } : {}) });
      if (r.cancelled) {
        cancelled = true;
        break;
      }
      if (r.code === null) break;
    }
    return kept(job, cache, { steps, outputs: cancelled ? {} : readSignoffOutputs(job, run.dir), ...(cancelled ? { cancelled: true } : {}) }, launches);
  } catch (e) {
    return { steps: [...steps, { tool: job.steps[0]?.tool ?? "magic", code: null, stdout: "", stderr: `Could not set up the run: ${(e as Error).message}` }], outputs: {} };
  } finally {
    if (run) removeSignoffRun(run.dir, run.links);
  }
}

/**
 * How many sign-off decks run at once: `LATCHWORKS_SIGNOFF_JOBS` when set, else up to four, as
 * the cores and memory allow (a pad ring's Magic or KLayout DRC takes up to 2 GB).
 */
export function signoffConcurrency(): number {
  const set = Number(process.env.LATCHWORKS_SIGNOFF_JOBS);
  if (Number.isInteger(set) && set >= 1) return set;
  return Math.max(1, Math.min(4, availableParallelism(), Math.floor(totalmem() / (3 * 1024 ** 3))));
}

/**
 * Runs independent sign-off jobs side by side (each in its own folder, as `runSignoffJobAsync`
 * does), at most `signoffConcurrency()` at a time; the runs come back in the jobs' order.
 */
export async function runSignoffJobs(jobs: SignoffJob[], opts: SignoffRunOptions & { signal?: AbortSignal; concurrency?: number }): Promise<SignoffRun[]> {
  const runs: SignoffRun[] = new Array(jobs.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(opts.concurrency ?? signoffConcurrency(), jobs.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < jobs.length) {
        const i = next++;
        runs[i] = await runSignoffJobAsync(jobs[i], opts);
      }
    }),
  );
  return runs;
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

// ---------- EM jobs (core/em-job.ts) ----------

/**
 * How to start an EM program: LATCHWORKS_<TOOL> when it names a file, else the installed add-on
 * (openEMS, core/addons.ts), else the bundled copy (FastHenry), else PATH.
 */
export function emToolLaunch(tool: EmTool, path?: string): ToolLaunch | null {
  const info = EM_TOOL_INFO[tool];
  if (!info) return null;
  const fromEnv = process.env[info.env];
  if (fromEnv && existsSync(fromEnv) && statSync(fromEnv).isFile()) return { program: fromEnv, version: null, source: "env", prefixArgs: [], env: {}, paths: "native" };
  const addon = info.addon ? addonLaunch(info.addon) : null;
  if (addon) return addon;
  const bundled = info.bundled ? bundledTool(tool) : null;
  if (bundled) return bundled;
  const found = which(info.program, path);
  return found ? { program: found, version: null, source: "path", prefixArgs: [], env: {}, paths: "native" } : null;
}

/** Which EM programs are here (nothing is run). */
export function detectEmTools(path?: string): Record<EmTool, EmToolInfo> {
  return Object.fromEntries(
    EM_TOOLS.map((t) => {
      const l = emToolLaunch(t, path);
      return [t, { name: t, available: !!l, path: l?.program ?? null, version: l?.version ?? null, source: l?.source ?? null }];
    }),
  ) as Record<EmTool, EmToolInfo>;
}

const PLAIN = /^[A-Za-z0-9_.$-]+$/;

/**
 * Runs an EM job: writes its files into a fresh folder, runs each step's program there with
 * nothing on its input and reads the outputs back. `signal` stops it (the result then says
 * `cancelled`); `timeoutMs` (default 30 minutes) per step. Never rejects: a missing program is
 * reported in the result. The folder is removed afterwards.
 */
export async function runEmJob(job: EmJob, opts: { timeoutMs?: number; path?: string; signal?: AbortSignal } = {}): Promise<EmRun> {
  const started = Date.now();
  const steps: EmStepResult[] = [];
  const outputs: Record<string, string> = {};
  if (!job.steps?.length) return { steps, outputs, durationMs: 0 };
  const dir = mkdtempSync(join(tmpdir(), `latchworks-em-${job.solver}-`));
  let cancelled = false;
  try {
    for (const f of job.files) if (PLAIN.test(f.name)) writeFileSync(join(dir, f.name), f.content);
    for (const step of job.steps) {
      if (opts.signal?.aborted) {
        cancelled = true;
        break;
      }
      const launch = (EM_TOOLS as string[]).includes(step.tool) ? emToolLaunch(step.tool, opts.path) : null;
      if (!launch) {
        steps.push({ tool: step.tool, code: null, stdout: "", stderr: (EM_TOOLS as string[]).includes(step.tool) ? "" : "Not an EM program.", missing: true });
        break;
      }
      const cmd = launchCommand(launch, step.args.filter((a) => typeof a === "string"));
      const r = await runProcess(cmd.program, cmd.args, { cwd: dir, env: cmd.env, timeoutMs: opts.timeoutMs ?? 1_800_000, signal: opts.signal });
      steps.push({ tool: step.tool, code: r.code, stdout: r.stdout, stderr: r.stderr, program: launch.program, source: launch.source });
      if (r.cancelled) {
        cancelled = true;
        break;
      }
      if (r.code !== 0) break;
    }
    if (!cancelled) for (const name of job.outputs) {
      const f = join(dir, name);
      if (PLAIN.test(name) && existsSync(f)) outputs[name] = readFileSync(f, "utf8");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { steps, outputs, durationMs: Date.now() - started, ...(cancelled ? { cancelled: true } : {}) };
}

/** Runs a program to its end (or the timeout, or the signal); output is kept to its last `keepBytes` (default 4 MB). */
function runProcess(program: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; keepBytes?: number }): Promise<{ code: number | null; stdout: string; stderr: string; cancelled: boolean; timedOut?: boolean }> {
  return new Promise((done) => {
    const most = o.keepBytes ?? 4_000_000;
    const keep = (s: string) => (s.length > most ? s.slice(-most) : s);
    let stdout = "", stderr = "", cancelled = false, timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      // Its own process group on Unix, so a cancel stops a wrapper script's children too.
      child = spawn(program, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    } catch (e) {
      done({ code: null, stdout: "", stderr: `Could not start ${program}: ${(e as Error).message}`, cancelled: false });
      return;
    }
    child.stdout!.setEncoding("utf8").on("data", (d: string) => (stdout = keep(stdout + d)));
    child.stderr!.setEncoding("utf8").on("data", (d: string) => (stderr = keep(stderr + d)));
    const killAll = () => {
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill();
      } catch {
        child.kill();
      }
    };
    const stop = () => {
      cancelled = true;
      killAll();
    };
    if (o.signal?.aborted) stop();
    else o.signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      killAll();
    }, o.timeoutMs);
    let settled = false;
    const finish = (code: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", stop);
      const note = cancelled ? "\nCancelled." : timedOut ? `\nStopped after ${Math.round(o.timeoutMs / 1000)} seconds.` : "";
      done({ code: cancelled || timedOut ? null : code, stdout, stderr: stderr + extra + note, cancelled, ...(timedOut ? { timedOut } : {}) });
    };
    child.on("error", (e) => finish(null, `\nCould not start ${program}: ${e.message}`));
    child.on("close", (code) => finish(code));
  });
}
