// Speed and memory benchmark for the simulation engine and the result data path.
//
//   node tools/bench.ts [pdk ...] [--quick] [--out results/bench.json]
//
// Per PDK it measures:
//   start   ngspice start-up with no PDK models (a resistor divider)
//   load    extra time to read the PDK models (one inverter, operating point only)
//   scale   transient runs of inverter chains from 10 to 5 000 transistors, flat and hierarchical
//   long    a ring oscillator run that produces about two million time points
// The largest chain and the long run are repeated with every node saved, which is what
// every run wrote before the netlister started saving only nets and source currents.
// and, for every run, what it costs to get the result to the screen, two ways:
//   json    how results travelled before: the whole file read, turned into JSON text, parsed back
//   binary  how they travel now (core/wire.ts): 64-bit columns in one message, decoded as views
//   first   the first message of a large result: the header and the time column only
//   column  fetching one more signal of a large result when it is plotted

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { buildInit, buildNetlist, type Circuit } from "../core/netlist.ts";
import { checkInstalled, findNgspice } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, modelsDir, pluginPath, type LoadedPdk } from "../core/pdk-node.ts";
import { parseRaw } from "../core/rawfile.ts";
import { columnsFrame, resultFrame } from "../core/results-node.ts";
import { decodeFrame } from "../core/wire.ts";
import { inverterChain, ringOscillator } from "./scale-circuits.ts";

export interface Run {
  label: string;
  transistors: number;
  /** Wall time of the ngspice process. */
  seconds: number;
  /** Peak resident memory of ngspice, MB (Linux only). */
  peakMb: number | null;
  rawMb: number;
  points: number;
  signals: number;
  /** Reading and decoding the raw file. */
  parseSeconds: number;
  /** Converting to the JSON the UI gets today, and parsing it back. */
  jsonSeconds: number | null;
  jsonMb: number | null;
  /** True when the result is too large to turn into JSON. */
  jsonFails: boolean;
  /** Every signal as one binary message, from file to decoded columns. */
  binarySeconds: number;
  binaryMb: number;
  /** Large results: the first message (header and sweep column), and one more signal on request. */
  firstSeconds: number;
  firstMb: number;
  columnSeconds: number;
}

async function ngspice(netlist: string, pdk: LoadedPdk | null, saves?: string[]): Promise<{ seconds: number; peakMb: number | null; raw: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-bench-"));
  const text = saves ? netlist.replace(/\.end\s*$/, `.save ${saves.join(" ")}\n.end\n`) : netlist;
  writeFileSync(join(dir, "circuit.cir"), text);
  writeFileSync(join(dir, ".spiceinit"), pdk ? buildInit(pdk, pdk.simulator.ngspice.plugins.map((p) => pluginPath(pdk, p))) : "set filetype=binary\n");
  writeFileSync(join(dir, "spinit"), "* latchworks\n");
  const started = performance.now();
  const child = spawn(findNgspice(), ["-b", "-r", "out.raw", "-o", "out.log", "circuit.cir"], { cwd: dir, env: { ...process.env, SPICE_SCRIPTS: dir }, stdio: "ignore", windowsHide: true });
  let peak: number | null = null;
  const poll = setInterval(() => {
    try {
      const m = /VmHWM:\s+(\d+) kB/.exec(readFileSync(`/proc/${child.pid}/status`, "utf8"));
      if (m) peak = Math.max(peak ?? 0, Number(m[1]) / 1024);
    } catch {
      // Not Linux, or the process has gone.
    }
  }, 15);
  const code: number | null = await new Promise((r) => child.on("exit", r));
  clearInterval(poll);
  const seconds = (performance.now() - started) / 1000;
  const raw = join(dir, "out.raw");
  if (code !== 0 || !existsSync(raw)) {
    const log = existsSync(join(dir, "out.log")) ? readFileSync(join(dir, "out.log"), "utf8") : "";
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`ngspice failed (${code}):\n${log.slice(-2000)}`);
  }
  return { seconds, peakMb: peak, raw, dir };
}

export async function measure(label: string, transistors: number, netlist: string, pdk: LoadedPdk | null, opts: { saves?: string[]; json?: boolean } = {}): Promise<Run> {
  const r = await ngspice(netlist, pdk, opts.saves);
  try {
    const rawMb = statSync(r.raw).size / 2 ** 20;
    let t = performance.now();
    const plots = parseRaw(readFileSync(r.raw));
    const parseSeconds = (performance.now() - t) / 1000;
    const plot = plots[plots.length - 1];
    let jsonSeconds: number | null = null;
    let jsonMb: number | null = null;
    let jsonFails = false;
    if (opts.json !== false) {
      t = performance.now();
      try {
        const text = JSON.stringify(plots.map((p) => ({ name: p.name, vars: p.variables, data: p.data.map((d) => Array.from(d)) })));
        JSON.parse(text);
        jsonSeconds = (performance.now() - t) / 1000;
        jsonMb = text.length / 2 ** 20;
      } catch {
        // Past about half a gigabyte of text the result cannot be sent as JSON at all.
        jsonFails = true;
      }
    }
    const view = (f: Uint8Array) => f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
    t = performance.now();
    const whole = resultFrame(r.raw, { log: "", seconds: 0 }, 1, Infinity);
    decodeFrame(view(whole.frame));
    const binarySeconds = (performance.now() - t) / 1000;
    t = performance.now();
    const first = resultFrame(r.raw, { log: "", seconds: 0 }, 1, 0);
    decodeFrame(view(first.frame));
    const firstSeconds = (performance.now() - t) / 1000;
    t = performance.now();
    decodeFrame(view(columnsFrame(r.raw, first.plots, first.plots.length - 1, [plot.variables.length - 1])));
    const columnSeconds = (performance.now() - t) / 1000;
    return { label, transistors, seconds: r.seconds, peakMb: r.peakMb, rawMb, points: plot.points, signals: plot.variables.length, parseSeconds, jsonSeconds, jsonMb, jsonFails, binarySeconds, binaryMb: whole.frame.byteLength / 2 ** 20, firstSeconds, firstMb: first.frame.byteLength / 2 ** 20, columnSeconds };
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
}

const netlistOf = (c: Circuit, pdk: LoadedPdk, save?: "nets" | "all") => buildNetlist(c, pdk, { modelsDir: modelsDir(pdk), save });

async function best(times: number, fn: () => Promise<Run>): Promise<Run> {
  let out: Run | null = null;
  for (let i = 0; i < times; i++) {
    const r = await fn();
    if (!out || r.seconds < out.seconds) out = r;
  }
  return out!;
}

async function main() {
  const args = process.argv.slice(2);
  const quick = args.includes("--quick");
  const outIdx = args.indexOf("--out");
  const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
  const ids = args.filter((a, i) => !a.startsWith("--") && (outIdx < 0 || i !== outIdx + 1));
  const pdks = (ids.length ? ids : listPdkIds()).map(loadPdk);
  const machine = `${cpus()[0].model.trim()}, ${cpus().length} threads, ${(totalmem() / 2 ** 30).toFixed(0)} GB, ${process.platform}-${process.arch}, node ${process.version}`;
  console.log(`machine: ${machine}\n`);

  const start = await best(5, () => measure("start (no models)", 0, "* divider\nV1 a 0 dc 1\nR1 a b 1k\nR2 b 0 1k\n.op\n.end\n", null));
  console.log(`ngspice start-up, no PDK: ${(start.seconds * 1000).toFixed(0)} ms\n`);
  const report: Record<string, unknown> = { machine, startSeconds: start.seconds, pdks: {} };

  for (const pdk of pdks) {
    checkInstalled(pdk);
    const rows: Run[] = [];
    const one = inverterChain(1);
    const load = await best(5, () => measure("model load (1 inverter, op)", 2, netlistOf({ ...one, analyses: [{ type: "op" }] }, pdk), pdk));
    rows.push(load);
    const sizes = quick ? [5, 50, 500] : [5, 50, 500, 2500];
    for (const stages of sizes) {
      for (const hierarchical of [false, true]) {
        const c = inverterChain(stages, { hierarchical });
        rows.push(await best(stages <= 50 ? 3 : 1, () => measure(`chain ${hierarchical ? "hier" : "flat"}`, stages * 2, netlistOf(c, pdk), pdk)));
      }
    }
    // The largest circuit again, writing every node inside every device model as well
    // (what every run did before only the nets were saved).
    const big = sizes[sizes.length - 1];
    rows.push(await measure("chain flat, every node saved", big * 2, netlistOf(inverterChain(big), pdk, "all"), pdk));
    // Long run: 7 transistors, about two million time points.
    const points = quick ? 200_000 : 2_000_000;
    const long = ringOscillator(3, points * 1e-12, 1e-12);
    const m = `${(points / 1e6).toFixed(1)}M points`;
    rows.push(await measure(`ring, ${m}`, 7, netlistOf(long, pdk), pdk));
    rows.push(await measure(`ring, ${m}, every node saved`, 7, netlistOf(long, pdk, "all"), pdk));
    rows.push(await measure(`ring, ${m}, one signal saved`, 7, netlistOf(long, pdk, "all"), pdk, { saves: ["v(n0)"] }));

    console.log(`== ${pdk.id} ${pdk.version}`);
    console.log(`model load beyond start-up: ${((load.seconds - start.seconds) * 1000).toFixed(0)} ms`);
    const f = (v: number | null, d = 2) => (v === null ? "-" : v.toFixed(d));
    console.log(["run".padEnd(38), "MOS".padStart(5), "ngspice s".padStart(10), "peak MB".padStart(8), "points".padStart(9), "signals".padStart(8), "raw MB".padStart(8), "read s".padStart(7), "json s".padStart(7), "json MB".padStart(8), "binary s".padStart(9), "bin MB".padStart(8), "first s".padStart(8), "first MB".padStart(9), "column s".padStart(9)].join(" "));
    for (const r of rows) {
      console.log([r.label.padEnd(38), String(r.transistors).padStart(5), f(r.seconds, 3).padStart(10), f(r.peakMb, 0).padStart(8), String(r.points).padStart(9), String(r.signals).padStart(8), f(r.rawMb, 1).padStart(8), f(r.parseSeconds, 3).padStart(7), (r.jsonFails ? "FAILS" : f(r.jsonSeconds, 3)).padStart(7), f(r.jsonMb, 1).padStart(8), f(r.binarySeconds, 3).padStart(9), f(r.binaryMb, 1).padStart(8), f(r.firstSeconds, 3).padStart(8), f(r.firstMb, 2).padStart(9), f(r.columnSeconds, 3).padStart(9)].join(" "));
    }
    console.log("");
    (report.pdks as Record<string, unknown>)[pdk.id] = { version: pdk.version, loadSeconds: load.seconds - start.seconds, runs: rows };
  }
  if (outFile) {
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, JSON.stringify(report, null, 2) + "\n");
    console.log(`written to ${outFile}`);
  }
}

if (import.meta.main) await main();
