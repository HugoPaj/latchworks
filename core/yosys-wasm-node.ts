// Runs Yosys for the foundry digital flow (Node: CLI, MCP server, tests): Yosys as WebAssembly
// (`@yowasp/yosys`, loaded from the installed `yosys` add-on's folder or the copy that ships with
// Latchworks, `<resources>/yosys` or the setup cache's `engines/yosys-wasm-<version>`) or a native
// Yosys the user named with LATCHWORKS_YOSYS or put on PATH. The scripts are core/yosys-wasm.ts (synthesis) and
// `buildYosysEquivScript` in core/digital-pnr.ts (equivalence); both run through `runYosysScript`.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { bundledWasmAddon, wasmAddonInfo, type WasmAddonInfo } from "./addons-node.ts";
import { toolLaunch } from "./physical-tools.ts";
import type { ToolLaunch } from "./signoff-tools.ts";
import { buildYosysEquivScript } from "./digital-pnr.ts";
import { buildYosysSynthScript, parseYosysStat, type YosysStat, type YosysSynthScriptOptions } from "./yosys-wasm.ts";

export type YosysEngine = { kind: "wasm"; info: WasmAddonInfo; version: string | null } | { kind: "native"; launch: ToolLaunch; version: string | null };

/** What to tell the user when no Yosys is there. */
export const YOSYS_MISSING = {
  error: "Yosys is not installed: the foundry digital flow synthesises with the Yosys add-on (WebAssembly, runs on every computer) or a native Yosys.",
  fix: "Run `npm run setup` in a checkout (it caches the WebAssembly Yosys that ships with the app), or install the add-on with `latchworks addons install yosys` (or `node tools/cli.ts addons install yosys`, or Help → Add-ons in the app), or set LATCHWORKS_YOSYS to a native yosys, then run again.",
};

/**
 * The Yosys to run, in Latchworks's tool order: LATCHWORKS_YOSYS when it names a program (the
 * user asked for that copy), else the installed WebAssembly add-on, else the WebAssembly Yosys
 * that ships with Latchworks (`<resources>/yosys`, or the setup cache's `engines/yosys-wasm-*`),
 * else a native yosys on PATH. Null when there is none.
 */
export function findYosys(opts: { addonsRoot?: string; path?: string; resources?: string | null; cache?: string } = {}): YosysEngine | null {
  const env = process.env.LATCHWORKS_YOSYS;
  if (env && existsSync(env)) return { kind: "native", launch: { program: env, version: null, source: "env", prefixArgs: [], env: {}, paths: "native" }, version: null };
  const info = opts.addonsRoot ? wasmAddonInfo("yosys", opts.addonsRoot) : wasmAddonInfo("yosys");
  if (info?.entry) return { kind: "wasm", info, version: info.version };
  const bundled = bundledWasmAddon("yosys", { ...(opts.resources !== undefined ? { resources: opts.resources } : {}), ...(opts.cache ? { cache: opts.cache } : {}) });
  if (bundled?.entry) return { kind: "wasm", info: bundled, version: bundled.version };
  const launch = toolLaunch("yosys", opts.path);
  return launch ? { kind: "native", launch, version: launch.version } : null;
}

export const describeYosys = (e: YosysEngine) => (e.kind === "wasm" ? `Yosys ${e.version ?? ""} (WebAssembly, ${e.info.source === "bundled" ? "bundled" : "add-on"})`.replace("  ", " ") : `Yosys (native, ${e.launch.program})`);

export type YosysRun =
  | { ok: true; engine: YosysEngine; log: string; files: Record<string, string> }
  | { ok: false; engine: YosysEngine | null; log: string; error: string; fix: string };

const text = (v: unknown) => (typeof v === "string" ? v : v instanceof Uint8Array ? new TextDecoder().decode(v) : "");

/**
 * Runs a Yosys script in a working folder holding `files` (names relative to it) and returns the
 * log and the `outputs` it wrote. Never throws: a missing Yosys or a failing script comes back
 * `ok: false` with what to do.
 */
export async function runYosysScript(opts: { script: string; files: Record<string, string>; outputs: string[]; engine?: YosysEngine | null; timeoutMs?: number }): Promise<YosysRun> {
  const engine = opts.engine === undefined ? findYosys() : opts.engine;
  if (!engine) return { ok: false, engine: null, log: "", ...YOSYS_MISSING };
  const files = { ...opts.files, "latchworks.ys": opts.script };
  if (engine.kind === "wasm") {
    let echoed = "";
    const sink = (b: Uint8Array | null) => {
      if (b) echoed += new TextDecoder().decode(b);
    };
    // YoWASP's ABC (linked into the module) throws a WebAssembly exception when Yosys echoes its log
    // to stdout, so Yosys runs quiet (-q) and writes the whole log to a file (-l) read back after.
    const logOf = (out: Record<string, unknown> | undefined) => plainLog(`${text(out?.[WASM_LOG])}${echoed}`);
    try {
      const m = (await loadWasmLoader(engine.info.entry!)) as { runYosys: (args: string[], files: Record<string, unknown>, o: Record<string, unknown>) => Promise<Record<string, unknown>> };
      if (typeof m.runYosys !== "function") return { ok: false, engine, log: "", error: `The Yosys add-on's loader (${engine.info.entry}) has no runYosys.`, fix: "Reinstall it with `latchworks addons remove yosys` and `latchworks addons install yosys`." };
      // fetchProgress: the loader's default prints "fetched N%" with console.log, which would land
      // in the CLI's --json output and the MCP server's stdio stream.
      const out = await m.runYosys(["-q", "-l", WASM_LOG, "-s", "latchworks.ys"], files, { stdout: sink, stderr: sink, fetchProgress: () => {} });
      const log = logOf(out);
      const got: Record<string, string> = {};
      for (const o of opts.outputs) if (out?.[o] !== undefined) got[o] = text(out[o]);
      const missing = opts.outputs.filter((o) => got[o] === undefined);
      if (missing.length) return { ok: false, engine, log, error: `Yosys finished but wrote no ${missing.join(", ")}.`, fix: "Read the log above for the step that stopped, fix the RTL or options, then run again." };
      return { ok: true, engine, log, files: got };
    } catch (e) {
      const err = e as { code?: number; message?: string; files?: Record<string, unknown> };
      const log = logOf(err.files);
      return { ok: false, engine, log, error: `Yosys stopped${err.code !== undefined ? ` with exit code ${err.code}` : ""}: ${lastError(log) ?? err.message ?? String(e)}`, fix: "Fix what the log names (the RTL, the top module or the options), then run again." };
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "latchworks-yosys-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      const p = join(dir, name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    }
    const l = engine.launch;
    const r = spawnSync(l.program, [...l.prefixArgs, "-s", "latchworks.ys"], { cwd: dir, env: { ...process.env, ...l.env }, encoding: "utf8", timeout: opts.timeoutMs ?? 30 * 60_000, maxBuffer: 256 * 1024 * 1024 });
    const log = plainLog(`${r.stdout ?? ""}${r.stderr ?? ""}`);
    if (r.error) return { ok: false, engine, log, error: `Yosys could not run (${l.program}): ${r.error.message}`, fix: "Check LATCHWORKS_YOSYS names a working yosys, or install the add-on with `latchworks addons install yosys`." };
    if (r.status !== 0) return { ok: false, engine, log, error: `Yosys stopped with exit code ${r.status}: ${lastError(log) ?? "see the log"}`, fix: "Fix what the log names (the RTL, the top module or the options), then run again." };
    const got: Record<string, string> = {};
    for (const o of opts.outputs) {
      const p = join(dir, o);
      if (existsSync(p)) got[o] = readFileSync(p, "utf8");
    }
    const missing = opts.outputs.filter((o) => got[o] === undefined);
    if (missing.length) return { ok: false, engine, log, error: `Yosys finished but wrote no ${missing.join(", ")}.`, fix: "Read the log for the step that stopped, fix the RTL or options, then run again." };
    return { ok: true, engine, log, files: got };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Loads YoWASP's ES module loader from its file. The MCP server's single executable (Node's SEA)
 * refuses `import()` of anything but a built-in module (ERR_UNKNOWN_BUILTIN_MODULE), so there it is
 * loaded with a `require` made for its own path: Node loads an ES module without top-level await
 * that way, and the module keeps its own `import.meta.url`, from which it finds its .wasm files.
 */
export async function loadWasmLoader(entry: string): Promise<unknown> {
  try {
    return await import(pathToFileURL(entry).href);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_UNKNOWN_BUILTIN_MODULE") throw e;
    return createRequire(entry)(entry);
  }
}

const WASM_LOG = "latchworks.log";
/** The log without terminal colour codes (Yosys colours its headings). */
const plainLog = (log: string) => log.replace(/\x1b\[[0-9;]*m/g, "");

function lastError(log: string): string | null {
  const m = [...log.matchAll(/^(?:ERROR|Error):?\s*(.+)$/gm)];
  return m.length ? m[m.length - 1][1].trim() : null;
}

export interface YosysSynthInput extends Omit<YosysSynthScriptOptions, "verilogFile" | "libertyFile" | "jsonOut"> {
  /** RTL files: name → text. */
  verilog: Record<string, string>;
  /** The Liberty text the cells are mapped onto. */
  liberty: string;
  engine?: YosysEngine | null;
}

export type YosysSynthResult =
  | { ok: true; engine: YosysEngine; json: string; stat: YosysStat | null; log: string; script: string }
  | { ok: false; engine: YosysEngine | null; log: string; error: string; fix: string; script?: string };

/** Synthesises the RTL onto the Liberty's cells and returns Yosys' JSON netlist and its `stat`. */
export async function runYosysSynth(input: YosysSynthInput): Promise<YosysSynthResult> {
  const names = Object.keys(input.verilog).sort();
  let script: string;
  try {
    script = buildYosysSynthScript({ ...input, verilogFile: names, libertyFile: "cells.lib", jsonOut: "netlist.json" });
  } catch (e) {
    return { ok: false, engine: null, log: "", error: (e as Error).message, fix: "Fix the option it names, then run again." };
  }
  const r = await runYosysScript({ script, files: { ...input.verilog, "cells.lib": input.liberty }, outputs: ["netlist.json"], ...(input.engine !== undefined ? { engine: input.engine } : {}) });
  if (!r.ok) return { ...r, script };
  return { ok: true, engine: r.engine, json: r.files["netlist.json"], stat: parseYosysStat(r.log), log: r.log, script };
}

export interface YosysEquivInput {
  top: string;
  /** The reference: RTL (`kind: "rtl"`) or a mapped netlist, name → text. */
  gold: { files: Record<string, string>; kind?: "rtl" | "netlist" };
  /** The placed netlist (structural Verilog), name → text. */
  gate: { files: Record<string, string> };
  /** The package's Liberty text(s). */
  liberty: string[];
  seq?: number;
  engine?: YosysEngine | null;
}

export type YosysEquivResult =
  | { ok: true; equivalent: true; engine: YosysEngine; log: string }
  | { ok: false; equivalent: false; engine: YosysEngine | null; log: string; error: string; fix: string };

/** Proves the placed netlist equals the reference with `buildYosysEquivScript`, through the same runner. */
export async function runYosysEquiv(input: YosysEquivInput): Promise<YosysEquivResult> {
  const libs = input.liberty.map((_, i) => `cells${i}.lib`);
  const prefixed = (p: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([n, t]) => [`${p}_${n}`, t]));
  const gold = prefixed("gold", input.gold.files), gate = prefixed("gate", input.gate.files);
  let script: string;
  try {
    script = buildYosysEquivScript({ top: input.top, gold: { files: Object.keys(gold).sort(), ...(input.gold.kind ? { kind: input.gold.kind } : {}) }, gate: { files: Object.keys(gate).sort() }, liberty: libs, ...(input.seq !== undefined ? { seq: input.seq } : {}) });
  } catch (e) {
    return { ok: false, equivalent: false, engine: null, log: "", error: (e as Error).message, fix: "Give the package's Liberty file, then run again." };
  }
  const files: Record<string, string> = { ...gold, ...gate };
  input.liberty.forEach((t, i) => (files[libs[i]] = t));
  const r = await runYosysScript({ script, files, outputs: [], ...(input.engine !== undefined ? { engine: input.engine } : {}) });
  if (!r.ok) {
    const unproven = /equiv_status|unproven/i.test(r.log);
    return { ok: false, equivalent: false, engine: r.engine, log: r.log, error: unproven ? `Yosys could not prove the placed netlist equal to the reference: ${lastError(r.log) ?? "unproven pairs"}.` : r.error, fix: unproven ? "Report this: the flow changed the logic. Harden again with the ECO off (--no-eco) to find the step." : r.fix };
  }
  return { ok: true, equivalent: true, engine: r.engine, log: r.log };
}
