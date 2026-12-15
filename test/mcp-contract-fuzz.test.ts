/**
 * The MCP tools' contract, fuzzed: every tool is called with arguments made from its own input
 * schema (names taken from the project, so calls reach past the lookups), then with one or two
 * mutations (a wrong type, a required argument left out, an unknown key, a value off its enum, a
 * path out of the folder). Whatever the arguments:
 * - a call never fails inside the server (no TypeError, RangeError or ReferenceError: those are bugs,
 *   a refusal is an Error with a message saying what to do);
 * - what the agent reads never says `undefined`, `NaN` or `[object Object]`;
 * - a refused call leaves the project as it was;
 * - nothing is written outside the project folder;
 * - the JSON-RPC reply is a result, never a rejection.
 *
 * Seeded: LATCHWORKS_FUZZ_SEED picks the run, LATCHWORKS_FUZZ_CALLS how many calls per tool
 * (default 12), LATCHWORKS_FUZZ_TOOLS only some tools (a, b). A failure prints the seed, the tool and the arguments that broke it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPdk } from "../core/pdk-node.ts";
import { templateProject } from "../core/model/templates.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { MAX_DIE_UM, dieSizeProblem, generateLayoutFromCell, layoutExtentProblem, oversizeProblem, type LayoutCell, type LayoutRect } from "../core/layout.ts";
import { densityReport, dieAround } from "../core/density.ts";
import { SpatialIndex, type Box } from "../core/layout-spatial.ts";
import { addLabel, addRectangle, addTap } from "../core/layout-edit.ts";
import { addRouteSegment } from "../core/layout-route.ts";
import { runMagicScript } from "../core/tcl-magic.ts";
import { assistRoute } from "../core/layout-router.ts";
import { readGds, writeGds } from "../core/gds.ts";
import { readOasis, writeOasis } from "../core/oasis.ts";
import { importGds } from "../core/gds-import.ts";
import { drawnSizeProblem } from "../core/layout-generate.ts";
import { momCapCell } from "../core/layout-rf.ts";
import { findDevice } from "../core/pdk.ts";
import { addFill } from "../core/fill.ts";
import { generatePadRing, suggestPads } from "../core/pad-ring.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { TOOL_SCHEMAS, badShapeArgs, wrapLoneItems } from "../tools/mcp-schemas.ts";
import { COMMAND_FLAGS, readProjectDir, writeProjectDir } from "../tools/cli.ts";
import type { Project } from "../core/model/types.ts";

const SEED = Number(process.env.LATCHWORKS_FUZZ_SEED ?? 20261215);
const CALLS = Number(process.env.LATCHWORKS_FUZZ_CALLS ?? 12);
const ONLY = process.env.LATCHWORKS_FUZZ_TOOLS?.split(",");

/** Tools that run a simulator, a deck, Yosys or a solver on valid arguments: called here only with arguments that make them refuse or stay cheap. */
const HEAVY = new Set(["run_sim", "run_specs_matrix", "optimize_circuit", "analyze_sensitivity_and_noise", "harden_digital_block", "run_digital_flow", "signoff_macro", "em_extract", "build_tapeout_bundle"]);
/** Arguments that start a long run; left out of every call (each is covered by its own engine test). */
const LONG_ARGS = new Set(["simulate", "signoff", "rerun", "decks", "pex", "checkEmIr", "emIr"]);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[]; minItems?: number; maxItems?: number; additionalProperties?: boolean | Schema };

interface Pools {
  cells: string[];
  parts: string[];
  nets: string[];
  specs: string[];
  devices: string[];
  layers: string[];
}

function makeGen(seed: number, pools: Pools, outside: string) {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
  const junk = ["", " ", "x", "nope", "名前", "a/b", "../../escape", "null", "0", "x".repeat(300)];
  const numbers = [0, 1, -1, 0.5, 2, 3, 10, 100, 1e-9, 1e-15, 1e6, 1e300, -1e300, 0.1234567];
  const strFor = (key: string): string => {
    if (r() < 0.15) return pick(junk);
    const k = key.toLowerCase();
    if (/^cell|into|insertinto|^top$/.test(k)) return pick(pools.cells);
    if (/experiment/.test(k)) return pick(["", "nope", "fork1"]);
    if (/device|part|^id$/.test(k)) return pick([...pools.parts, ...pools.devices]);
    if (/net|ground|supply|^p$|^n$|^d$|^g$|^s$|^b$/.test(k)) return pick(pools.nets);
    if (/spec|^name$/.test(k)) return pick([...pools.specs, "fork1", "gain"]);
    if (/layer/.test(k)) return pick(pools.layers);
    if (/pdk|^to$/.test(k)) return pick(["sky130", "gf180mcu", "ihp-sg13g2", "nope"]);
    if (/corner/.test(k)) return pick(["tt", "ss", "ff", "nope"]);
    if (/outdir|dir|file/.test(k)) return pick(["out", "../../escape", outside, "sub/dir", "nope.gds"]);
    if (/verilog/.test(k)) return pick(["module m(input a, output y); assign y = ~a; endmodule", "module", ""]);
    if (/expr|value|signal|measure/.test(k)) return pick(["v(out)", "i(vdd)", "2*w", "1k", "v(", "out"]);
    return pick(["a", "out", "vdd", "in", "x1", "gain", "tran"]);
  };
  const valid = (s: Schema, key: string, depth: number): unknown => {
    if (s.enum) return pick(s.enum);
    switch (s.type) {
      case "string":
        return strFor(key);
      case "number":
        return pick(numbers);
      case "integer":
        return pick([0, 1, 2, 5, -1]);
      case "boolean":
        return r() < 0.5;
      case "array": {
        const n = s.minItems ?? (depth > 3 ? 0 : Math.floor(r() * 3));
        return Array.from({ length: n }, () => valid(s.items ?? {}, key, depth + 1));
      }
      case "object": {
        const out: Record<string, unknown> = {};
        if (s.properties) {
          for (const [k, v] of Object.entries(s.properties)) {
            if (LONG_ARGS.has(k)) continue;
            if ((s.required ?? []).includes(k) || (depth < 3 && r() < 0.35)) out[k] = valid(v, k, depth + 1);
          }
        } else if (typeof s.additionalProperties === "object") {
          for (let i = Math.floor(r() * 3); i > 0; i--) out[pick(pools.nets)] = valid(s.additionalProperties, key, depth + 1);
        }
        return out;
      }
      default:
        return pick([1, "x", true, null, [], {}]);
    }
  };
  const wrong = (s: Schema): unknown => {
    const all: unknown[] = [null, 7, "seven", true, [], [1, "a"], { zz: 1 }, -0.5, ""];
    const other = all.filter((v) => (s.type === "array" ? !Array.isArray(v) : s.type === "object" ? typeof v !== "object" || Array.isArray(v) || v === null : typeof v !== s.type));
    return pick(other.length ? other : all);
  };
  /** One mutation somewhere in `value`, following its schema. */
  const mutate = (s: Schema, value: unknown, depth = 0): unknown => {
    const obj = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    const choice = r();
    if (obj && s.properties) {
      const keys = Object.keys(s.properties).filter((k) => !LONG_ARGS.has(k));
      if (choice < 0.15 && (s.required ?? []).length) {
        const { [pick(s.required!)]: _gone, ...rest } = obj;
        return rest;
      }
      if (choice < 0.22) return { ...obj, [pick(["zz", "Cell", "postLayout", "rot", "nets2"])]: 1 };
      const k = pick(keys);
      if (!k) return obj;
      const sub = s.properties[k];
      if (choice < 0.6 || depth > 3) return { ...obj, [k]: sub.enum ? pick(["nope", 3, ""]) : wrong(sub) };
      return { ...obj, [k]: mutate(sub, k in obj ? obj[k] : valid(sub, k, depth + 1), depth + 1) };
    }
    if (Array.isArray(value) && s.items) {
      if (choice < 0.2) return [...value, ...Array.from({ length: 40 }, () => valid(s.items!, "", 4))];
      if (choice < 0.4 || !value.length) return [...value, wrong(s.items)];
      const i = Math.floor(r() * value.length);
      return value.map((v, j) => (j === i ? mutate(s.items!, v, depth + 1) : v));
    }
    return wrong(s);
  };
  return { valid, mutate, r };
}

const BUG = /^(TypeError|RangeError|ReferenceError|SyntaxError|InternalError)\b|Cannot read properties|is not a function|is not iterable|Maximum call stack/;
/** The same inside a reply a tool gave normally (an op's error in `patch_schematic`'s `errors`). */
const BUG_IN_REPLY = /\b(TypeError|RangeError|ReferenceError|InternalError)\b|Cannot read properties|is not a function|is not iterable|Maximum call stack/;
const LEAK = /\bundefined\b|\bNaN\b|\[object Object\]/;

function hasNaN(v: unknown): boolean {
  if (typeof v === "number") return Number.isNaN(v);
  if (Array.isArray(v)) return v.some(hasNaN);
  if (v && typeof v === "object") return Object.values(v).some(hasNaN);
  return false;
}

test("every flag a CLI command reads is in its usage line, so checkFlags never refuses a flag the command takes", () => {
  // Read from the source: each command's function, and every function it calls, with the flags they read.
  const src = readFileSync(new URL("../tools/cli.ts", import.meta.url), "utf8").split("\n");
  const fns: { name: string; start: number; end: number }[] = [];
  src.forEach((l, i) => {
    const m = /^(?:export )?(?:async )?function ([A-Za-z]+)/.exec(l);
    if (m) fns.push({ name: m[1], start: i, end: src.length });
  });
  fns.forEach((f, k) => (f.end = fns[k + 1]?.start ?? src.length));
  // A local helper that takes a flag's name (`const list = (k: string) => … a.flags[k] …`) reads the flag it is given.
  const helpers = new Set(["str", "num", "has", "flag"]);
  for (const l of src) {
    const m = /const ([A-Za-z]+) = \(k\b[^)]*\)/.exec(l);
    if (m) helpers.add(m[1]);
  }
  assert.ok(["list", "pair", "ghz"].every((h) => helpers.has(h)), `found the local flag helpers (${[...helpers].join(", ")})`);
  const READ = new RegExp(`flags\\[\\s*"([a-z][a-z0-9-]*)"\\s*\\]|flags\\.([a-zA-Z]+)\\b|\\b(?:${[...helpers].join("|")})\\(\\s*"([a-z][a-z0-9-]*)"`, "g");
  const body = (f: { start: number; end: number }) => src.slice(f.start, f.end).join("\n");
  const reads = (name: string, seen = new Set<string>()): string[] => {
    const f = fns.find((x) => x.name === name);
    if (!f || seen.has(name) || name === "runCli") return [];
    seen.add(name);
    const text = body(f);
    const own = [...text.matchAll(READ)].map((m) => m[1] ?? m[2] ?? m[3]);
    return [...own, ...fns.filter((g) => g.name !== name && new RegExp(`\\b${g.name}\\(`).test(text)).flatMap((g) => reads(g.name, seen))];
  };
  const dispatch = [...src.join("\n").matchAll(/a\.cmd === "([a-z-]+)"\) code = (?:await )?(cmd[A-Za-z]+)\(/g)];
  assert.ok(dispatch.length >= 20, `found the commands' dispatch (${dispatch.length})`);
  const missing: string[] = [];
  for (const [, cmd, fn] of dispatch) {
    const takes = COMMAND_FLAGS.get(cmd);
    assert.ok(takes, `${cmd} has a usage line`);
    const lacking = [...new Set(reads(fn))].filter((f) => !takes.has(f));
    if (lacking.length) missing.push(`${cmd}: --${lacking.join(", --")}`);
  }
  assert.deepEqual(missing, [], "flags read but not in the usage line (add them to USAGE in tools/cli.ts)");
});

test("a die or an edit past any reticle is refused with what to give, never drawn", () => {
  assert.equal(dieSizeProblem(1_000_000), null, "a 1 mm die");
  assert.equal(dieSizeProblem(MAX_DIE_UM * 1000), null, "the largest die");
  for (const [w, h] of [[MAX_DIE_UM * 1000 + 1, 1000], [1e303, 1e303], [0, 1000], [Number.NaN, 1000], [-5, -5]]) {
    assert.match(dieSizeProblem(w, h) ?? "", /at most 30000 µm/, `${w} × ${h}`);
  }
  const at = (x1: number, x2: number) => ({ bbox: { x1, y1: 0, x2, y2: 1000 } });
  assert.equal(layoutExtentProblem(at(-5000, 5000)), null);
  assert.match(layoutExtentProblem(at(0, 1e303)) ?? "", /past any die .* give a smaller move/);
  assert.match(layoutExtentProblem(at(Number.NEGATIVE_INFINITY, 0)) ?? "", /past any die/);
});

test("a layout already past any die is refused by density, fill and the pad planner, never stepped across", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const project = templateProject("miller_opamp", pdk) as Project;
  const cell = project.cells[0];
  const core = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { name: cell.name, route: true });
  assert.doesNotThrow(() => densityReport(core, pdk), "the block as drawn");
  const huge = MAX_DIE_UM * 1000 * 4;
  const boundary = { id: "b-huge", layer: "BOUNDARY", x1: 0, y1: 0, x2: huge, y2: 1000 } as LayoutRect;
  const over: LayoutCell = { ...core, shapes: [...core.shapes, boundary], bbox: { ...core.bbox, x2: huge } };
  const started = Date.now();
  assert.throws(() => densityReport(over, pdk), /larger than any die .* remove the oversized BOUNDARY/);
  assert.throws(() => addFill(over, pdk), /larger than any die/);
  assert.throws(() => suggestPads(over, pdk), /larger than any die/);
  assert.throws(() => generatePadRing(over, pdk, { pads: suggestPads(core, pdk) }), /larger than any die/);
  assert.ok(Date.now() - started < 5000, "refused at once");
  // A core just inside the limit whose ring would take the die past it.
  const near = MAX_DIE_UM * 1000 - 1000;
  const edge: LayoutCell = { ...core, shapes: [...core.shapes, { ...boundary, x2: near }], bbox: { ...core.bbox, x2: near } };
  assert.throws(() => generatePadRing(edge, pdk, { pads: suggestPads(edge, pdk) }), /needs a \d+ × \d+ µm die, larger than any .* make the core smaller/);
  assert.equal(oversizeProblem("flat", { x1: 0, y1: 0, x2: 0, y2: 0 }), null, "an empty cell is not larger than any die");
  assert.throws(() => dieAround(core, MAX_DIE_UM * 1000 + 1000), /at most 30000 µm/);
});

test("text a tool also reads in another shape is neither made text nor refused", () => {
  const patch = (TOOL_SCHEMAS as unknown as Record<string, { inputSchema: Schema }>).patch_schematic.inputSchema;
  const args = wrapLoneItems(patch, { ops: [{ op: "set_view", kind: "spice", code: ".subckt top a\n.ends", macro: false }] }) as { ops: { macro: unknown }[] };
  assert.equal(args.ops[0].macro, false, "macro: false stays false (no macro read)");
  assert.deepEqual(badShapeArgs(patch, args), []);
  const sens = (TOOL_SCHEMAS as unknown as Record<string, { inputSchema: Schema }>).analyze_sensitivity_and_noise.inputSchema;
  assert.deepEqual(badShapeArgs(sens, wrapLoneItems(sens, { params: [{ target: "M1.w", deltaPct: 10 }, "M2.l"] })), []);
  assert.deepEqual(badShapeArgs(sens, { cell: { name: "top" } }), ["cell = an object (give text)"]);
  assert.deepEqual(wrapLoneItems(sens, { cell: 0 }), { cell: "0" }, "a number for a name is its text");
});

test("a point past any die is refused where it enters, never stepped over by the index, the DRC or the router", async () => {
  const started = Date.now();
  // The index: a shape with an endless side, and a query box past any die, both answered at once.
  const idx = new SpatialIndex<Box>([{ x1: 0, y1: 0, x2: 1000, y2: 1000 }, { x1: 5000, y1: 0, x2: 6000, y2: 1000 }]);
  idx.insert({ x1: Number.POSITIVE_INFINITY, y1: 0, x2: Number.POSITIVE_INFINITY, y2: 100 });
  idx.insert({ x1: 0, y1: 0, x2: 1e303, y2: 100 });
  assert.equal(idx.query({ x1: 0, y1: 0, x2: 1e300, y2: 100 }).length, 3, "the two boxes and the long shape");
  assert.equal(idx.query({ x1: Number.NEGATIVE_INFINITY, y1: Number.NEGATIVE_INFINITY, x2: Number.POSITIVE_INFINITY, y2: Number.POSITIVE_INFINITY }).length, 4);
  assert.deepEqual(idx.query({ x1: 4000, y1: 0, x2: 7000, y2: 500 }).map((b) => b.x1), [5000, 0], "a normal query as before");
  // An inverted box with an endless other side, as a shape and as a query: nothing, at once.
  idx.insert({ x1: 0, y1: 10_000, x2: Number.POSITIVE_INFINITY, y2: 0 });
  assert.equal(idx.query({ x1: 0, y1: 10_000, x2: Number.POSITIVE_INFINITY, y2: 0 }).length, 0);
  assert.equal(idx.query({ x1: 0, y1: 10_000, x2: 1e300, y2: 0 }).length, 0);

  const pdk = loadPdk("sky130");
  const project = templateProject("miller_opamp", pdk) as Project;
  const cell = project.cells[0];
  cell.layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { name: cell.name, route: true });
  assert.throws(() => addTap(cell.layout!, { at: { x: 0, y: 0 }, to: { x: 1e303, y: 0 }, net: "0" }), /The tap row's end .* past any die/);
  assert.throws(() => addLabel(cell.layout!, { text: "vdd", layer: "MET1", x: 1e303, y: 0 }), /The label .* past any die/);
  // On the die but billions of cuts: a cut-layer rectangle and a wide wire's via stack.
  assert.throws(() => addRectangle(cell.layout!, "VIA1", { x1: 0, y1: 0, x2: 30_000_000, y2: 30_000_000 }), /cuts in one array \(at most 250,000\): draw a smaller cut area/);
  assert.throws(() => addRouteSegment(cell.layout!, { net: "vdd", layer: "MET2", startLayer: "MET1", width: 30_000_000, points: [{ x: 0, y: 0 }, { x: 1000, y: 0 }] }), /cuts in one array/);
  assert.equal(addRectangle(cell.layout!, "VIA1", { x1: 0, y1: 0, x2: 2000, y2: 2000 }).added.length > 1, true, "a small cut field as before");
  for (const script of ["box 0 0 1e300um 1e300um\npaint via1", "box 0 0 1e300um 1um\npaint met1", "box 0 0 40000um 1um\npaint met1"]) {
    const run = runMagicScript(script, { pdk });
    assert.equal(run.ok, false, script);
    assert.match(run.error?.message ?? "", /past any die|cuts in one array/, script);
  }
  const routed = assistRoute(cell.layout!, { net: "vdd", from: { x: 0, y: 0 }, to: { x: 1e303, y: 0 }, startLayer: "MET1", endLayer: "MET1" });
  assert.equal(routed.ok, false);
  assert.match(routed.message, /The route's end .* past any die/);

  const server = await createMcpServer({ project, log: () => {} });
  for (const op of [
    { op: "add_tap", at: [0, 0], toUm: [1e300, 0], net: "0" },
    { op: "add_label", text: "vdd", layer: "MET1", at: [1e300, 0] },
    { op: "assist_route", net: "vdd", fromUm: [0, 0], toUm: [1e300, 0] },
    { op: "move", device: cell.layout.devices[0].id, dx: 1e300, dy: 0 },
    { op: "add_rect", layer: "VIA1", bboxUm: [0, 0, 30000, 30000] },
    { op: "route", net: "vdd", layer: "MET2", startLayer: "MET1", widthUm: 30000, points: [[0, 0], [1, 0]] },
  ]) {
    const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "patch_layout", arguments: { ops: [op] } } } as JsonRpcMessage;
    const text = JSON.stringify(((await handleJsonRpc(server, msg)) as { result: unknown }).result);
    assert.match(text, /past any die \(at most 30000 µm\)|cuts in one array/, `${op.op}: ${text.slice(0, 400)}`);
  }
  const wide = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "edit_layout", arguments: { op: "route", net: "vdd", layer: "MET2", startLayer: "MET1", width: 1e300, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] } } } as JsonRpcMessage;
  assert.match(JSON.stringify(((await handleJsonRpc(server, wide)) as { result: unknown }).result), /width is 1e\+300 µm, past any die/);

  const { runCli } = await import("../tools/cli.ts");
  const root = mkdtempSync(join(tmpdir(), "lw-farplace-"));
  try {
    const withSub: Project = { ...project, cells: [...project.cells, { ...cell, id: `${cell.id}-sub`, name: "sub", layout: undefined }] };
    writeProjectDir(root, withSub);
    const before = readFileSync(join(root, "project.json"), "utf8");
    for (const at of ["1e307,0", "1e300,0", "0,-40000"]) {
      const r = await runCli(["place", root, "--cell", cell.name, "--child", "sub", "--at", at, "--save"]);
      assert.equal(r.code, 2, `${at}: ${r.stderr}`);
      assert.match(r.stderr, /past any die/, at);
    }
    assert.equal(readFileSync(join(root, "project.json"), "utf8"), before, "nothing saved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(Date.now() - started < 60_000, "refused at once");
});

/** A GDSII library whose top places `child` as one AREF of cols × rows copies (writeGds writes SREFs only). */
function arefGds(cols: number, rows: number): Uint8Array {
  const src = writeGds({ name: "t", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: "child", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 100, y2: 100 }] }, { name: "top", refs: [{ cell: "child", x: 0, y: 0 }] }] });
  const out: number[] = [];
  const rec = (type: number, dt: number, payload: number[]) => out.push(((payload.length + 4) >> 8) & 0xff, (payload.length + 4) & 0xff, type, dt, ...payload);
  const i32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  for (let at = 0; at < src.length; ) {
    const len = (src[at] << 8) | src[at + 1], type = src[at + 2];
    const raw = [...src.subarray(at, at + len)];
    at += len;
    if (type === 0x0a) rec(0x0b, 0, []); // SREF → AREF
    else if (type === 0x10 && out.length && raw.length === 12 && out.some((_, k) => k > out.length - 40 && out[k] === 0x0b)) {
      rec(0x13, 2, [(cols >> 8) & 0xff, cols & 0xff, (rows >> 8) & 0xff, rows & 0xff]); // COLROW
      rec(0x10, 3, [...i32(0), ...i32(0), ...i32(cols * 200), ...i32(0), ...i32(0), ...i32(rows * 200)]); // XY: origin, column end, row end
    } else out.push(...raw);
  }
  return Uint8Array.from(out);
}

test("a stream file, a generated device or an RF cell that would be larger than any chip is refused, not expanded", () => {
  // A 150-byte GDSII asking for a billion placements; a 2 × 3 array reads as six.
  assert.equal(readGds(arefGds(2, 3)).cells.find((c) => c.name === "top")!.refs!.length, 6);
  assert.throws(() => readGds(arefGds(32767, 32767)), /32767 × 32767 copies, more than the 4,194,304 .* flatten that array in KLayout/);
  // OASIS lengths a damaged varint makes enormous: said as a damaged file, not allocated.
  const oas = writeOasis({ name: "t", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: "top", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 100, y2: 100 }] }] });
  assert.equal(readOasis(oas).cells.length, 1);
  const lie = Uint8Array.from([...oas.subarray(0, 14), 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, ...oas.subarray(15)]); // START's version length
  assert.throws(() => readOasis(lie), /asks for \d+ bytes, more than the file holds/);
  // A database unit that puts a 100 nm box kilometres away.
  const far = writeGds({ name: "t", userUnit: 0.001, dbUnit: 1e-9, cells: [{ name: "top", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 2_000_000_000, y2: 100 }] }] });
  assert.throws(() => importGds(far, loadPdk("sky130")), /top reads at .* past any die .* check the file's database unit/);
  // Fingers or copies a schematic kept with allowErrors.
  const pdk = loadPdk("sky130");
  const project = templateProject("miller_opamp", pdk) as Project;
  const cell = project.cells[0];
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const mos = circuit.instances.find((i) => "device" in i && /fet/.test(String((i as { device: string }).device)))! as { id: string; params?: Record<string, number> };
  for (const params of [{ m: 1_000_000 }, { nf: 1_000_000 }, { w: 1e6 }]) {
    const big = { ...circuit, instances: circuit.instances.map((i) => (i === (mos as unknown) ? { ...i, params: { ...(mos.params ?? {}), ...params } } : i)) };
    assert.throws(() => generateLayoutFromCell(big, { pdk }), /fingers or copies \(at most 20,000\)|past any die/, JSON.stringify(params));
  }
  assert.equal(drawnSizeProblem("M1", findDevice(pdk, "nfet_01v8"), { w: 10, l: 0.15, nf: 200, m: 50 }), null, "an LDO's 10 000 fingers");
  const ihp = loadPdk("ihp-sg13g2");
  assert.match(drawnSizeProblem("C1", findDevice(ihp, "sg13_hv_svaricap"), { w: 1, l: 0.3, nx: 1e7, m: 1 }) ?? "", /fingers or copies/, "a varactor's comb, finger by finger");
  // A diode the die can hold whose contacts would number billions.
  const diode = pdk.devices.find((d) => d.kind === "diode" && !pdk.layout?.devices?.[d.id]?.cell)!;
  const one = { ...circuit, instances: [{ id: "D1", device: diode.id, params: { w: 30000, l: 30000 }, conn: Object.fromEntries(diode.pins.map((p, k) => [p.name, k ? "0" : "a"])) }] } as unknown as typeof circuit;
  assert.throws(() => generateLayoutFromCell(one, { pdk }), /cuts in one array/);
  // Every RF field in range, the cell larger than any die.
  assert.throws(() => momCapCell(pdk, { fingers: 2000, widthUm: 1, spacingUm: 10000 }), /MOM capacitor would be .* larger than any die .* fewer turns or fingers/);
  assert.doesNotThrow(() => momCapCell(pdk, {}));
});

test("set_view's macro given as anything but a name or true is refused with what it takes", async () => {
  const pdk = loadPdk("sky130");
  const server = await createMcpServer({ project: templateProject("miller_opamp", pdk) as Project, log: () => {} });
  for (const macro of [5, { name: "pwm" }, ["pwm"]]) {
    const msg = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "patch_schematic", arguments: { ops: [{ op: "set_view", kind: "behavioral", macro }] } } } as JsonRpcMessage;
    const reply = (await handleJsonRpc(server, msg)) as { result: { isError?: boolean; content: { text?: string }[] } };
    assert.equal(reply.result.isError, true, JSON.stringify(macro));
    assert.match(reply.result.content[0].text ?? "", /hardened macro's name in macros\/, or true|give text|an object|a list/, JSON.stringify(macro));
    assert.doesNotMatch(reply.result.content[0].text ?? "", /undefined|\[object Object\]/);
  }
});

test("every MCP tool, fuzzed from its own schema, refuses cleanly and never breaks", { timeout: 15 * 60_000 }, async () => {
  const pdk = loadPdk("sky130");
  const project = templateProject("miller_opamp", pdk) as Project;
  const cell = project.cells[0];
  cell.layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { name: cell.name, route: true });
  const circuit = toCircuit(cell, { pdk, project }).circuit;
  const nets = [...new Set(circuit.instances.flatMap((i) => Object.values((i as unknown as { conn?: Record<string, string> }).conn ?? {})))];
  const pools: Pools = {
    cells: project.cells.map((c) => c.name),
    parts: cell.parts.filter((p) => p.name).map((p) => p.name),
    nets,
    specs: (cell.specs?.measurements ?? []).map((m) => m.name),
    devices: pdk.devices.map((d) => d.id).slice(0, 8),
    layers: ["MET1", "MET2", "MET3", "POLY", "LI", "nope"],
  };
  const root = mkdtempSync(join(tmpdir(), "lw-fuzz-"));
  const dir = join(root, "proj");
  const outside = join(root, "outside");
  mkdirSync(dir);
  writeProjectDir(dir, project);
  const logs: string[] = [];
  const server: McpServer = await createMcpServer({ projectDir: dir, log: (s) => logs.push(s) });
  const failures: string[] = [];
  let id = 1;
  const call = async (name: string, args: unknown) => {
    const before = readProjectDir(dir);
    logs.length = 0;
    const msg = { jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: JSON.parse(JSON.stringify(args)) } } as JsonRpcMessage;
    const where = `seed ${SEED}, ${name} ${JSON.stringify(args).slice(0, 600)}`;
    let reply: (JsonRpcMessage & { result?: { content: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean } }) | null;
    try {
      reply = (await handleJsonRpc(server, msg)) as typeof reply;
    } catch (e) {
      failures.push(`${where}: rejected: ${(e as Error).stack}`);
      return;
    }
    const result = reply?.result;
    if (!result) return void failures.push(`${where}: no result: ${JSON.stringify(reply)}`);
    const text = result.content.map((c) => c.text ?? "").join("\n");
    if (result.isError) {
      const stack = logs.find((l) => l.startsWith(`tool ${name} failed:`)) ?? "";
      const first = stack.replace(`tool ${name} failed: `, "").split("\n")[0];
      if (BUG.test(first) || BUG.test(text)) failures.push(`${where}: internal error: ${stack.split("\n").slice(0, 6).join("\n")}`);
      else if (LEAK.test(text)) failures.push(`${where}: error message leaks: ${text.slice(0, 400)}`);
      const after = readProjectDir(dir);
      if (!isDeepStrictEqual(after, before)) failures.push(`${where}: refused, but the project changed: ${text.slice(0, 300)}`);
    } else {
      if (BUG_IN_REPLY.test(text)) failures.push(`${where}: internal error in the reply: ${(text.match(new RegExp(`.{0,160}(${BUG_IN_REPLY.source}).{0,80}`)) ?? [text.slice(0, 200)])[0]}`);
      if (LEAK.test(text)) failures.push(`${where}: reply leaks: ${(text.match(new RegExp(`.{0,120}${LEAK.source}.{0,80}`)) ?? [text.slice(0, 200)])[0]}`);
      if (hasNaN(result.structuredContent)) failures.push(`${where}: NaN in structuredContent`);
    }
    if (existsSync(outside) || readdirSync(root).some((f) => f !== "proj")) failures.push(`${where}: wrote outside the project folder: ${readdirSync(root).join(", ")}`);
  };
  try {
    for (const [i, [name, t]] of Object.entries(TOOL_SCHEMAS).entries()) {
      if (ONLY && !ONLY.includes(name)) continue;
      const schema = (t as { inputSchema: Schema }).inputSchema;
      const gen = makeGen(SEED + i * 7919, pools, outside);
      for (let k = 0; k < CALLS; k++) {
        const args = gen.valid(schema, "", 0) as Record<string, unknown>;
        // A heavy tool is always given a mutated call (refused before it runs anything long).
        const n = HEAVY.has(name) ? 1 + Math.floor(gen.r() * 2) : k % 3 === 0 ? 0 : 1 + Math.floor(gen.r() * 2);
        let a: unknown = args;
        for (let m = 0; m < n; m++) a = gen.mutate(schema, a);
        if (process.env.LATCHWORKS_FUZZ_VERBOSE) console.log(`> ${name} ${JSON.stringify(a)}`);
        const t0 = Date.now();
        await call(name, a);
        const ms = Date.now() - t0;
        if (process.env.LATCHWORKS_FUZZ_VERBOSE) console.log(`${ms} ms ${name} ${JSON.stringify(a).slice(0, 200)}`);
      }
    }
  } finally {
    await server.close?.();
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(failures, [], `${failures.length} contract failures:\n${failures.slice(0, 25).join("\n\n")}`);
});

// ---------- the CLI ----------

/** Commands that run a simulator, the decks, Yosys or the network: fuzzed elsewhere (their engine tests), not here. */
const CLI_SKIP = new Set(["sim", "verify", "signoff", "harden", "help"]);
/** Flags that start a long run (the decks, a solver); left out of every command. */
const CLI_LONG = new Set(["check", "signoff", "timeout"]);

test("every CLI command, fuzzed from its usage, exits 0, 1 or 2 with a message and never breaks", { timeout: 15 * 60_000 }, async () => {
  const { COMMAND_FLAGS, runCli } = await import("../tools/cli.ts");
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const repo = process.cwd();
  const gitStatus = () => execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" });
  const repoBefore = gitStatus();
  const pdk = loadPdk("sky130");
  const project = templateProject("miller_opamp", pdk) as Project;
  const cell = project.cells[0];
  cell.layout = generateLayoutFromCell(toCircuit(cell, { pdk, project }).circuit, { pdk }, { name: cell.name, route: true });
  const root = mkdtempSync(join(tmpdir(), "lw-clifuzz-"));
  const dir = join(root, "proj");
  mkdirSync(dir);
  writeProjectDir(dir, project);
  writeFileSync(join(root, "s.tcl"), "puts hello\nbox 0 0 10 10\n");
  const usage = (await runCli(["help"])).stdout;
  /** The values a flag's usage offers (`--format spice|xschem|…`), else []. */
  const offered = (flag: string) => (new RegExp(`--${flag} ([a-z0-9|_-]+\\|[a-z0-9|_-]+)`).exec(usage)?.[1].split("|") ?? []);
  const failures: string[] = [];
  process.chdir(root);
  try {
    for (const [ci, [cmd, flags]] of [...COMMAND_FLAGS].entries()) {
      if (CLI_SKIP.has(cmd) || (ONLY && !ONLY.includes(`cli:${cmd}`))) continue;
      const r = rng(SEED + 104729 * (ci + 1));
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
      const names = [...flags].filter((f) => f !== "help" && !CLI_LONG.has(f));
      const valueOf = (f: string): string => {
        const choices = offered(f);
        if (choices.length && r() < 0.8) return pick(choices);
        if (/^(cell|into|child|top|id|name)$/.test(f)) return pick([cell.name, "nope", "a b", "x".repeat(300)]);
        if (/^(pdk|to)$/.test(f)) return pick(["sky130", "gf180mcu", "ihp-sg13g2", "nope"]);
        if (/^(out|svg|dir|project|lib|from|sdc|verilog|archive|macro)$/.test(f)) return pick(["out", "sub/x", "proj", "nope.v", "s.tcl", ""]);
        if (/^(turns|inner|width|spacing|length|gap|fingers|freq|clock|util|rot|fstart|fstop|points|die)$/.test(f)) return pick(["1", "2", "0", "-1", "1e300", "abc", "100", "0.5", "2000x1000", "1u"]);
        return pick(["vdd", "out", "a=b", "S:analog:in,E:vdd", "MET2,MET3", "2x2", "1,2", "x", "VPWR=vdd,VGND=0", "ua[0]=out", ""]);
      };
      for (let k = 0; k < CALLS; k++) {
        const positional = cmd === "pdk" ? ["check", pick(["sky130", "nope", "proj"])] : cmd === "addons" ? [pick(["list", "status"])] : cmd === "script" ? [pick(["s.tcl", "nope.tcl"])] : cmd === "import-gds" ? [pick(["nope.gds", "s.tcl"])] : [pick(["proj", "proj", "proj", "nope", "proj/cells"]), ...(cmd === "diff-layout" ? ["proj"] : cmd === "import-xschem" ? [pick(["nope.sch", "proj"])] : [])];
        const argv = [cmd, ...positional];
        for (const f of names) if (r() < 0.3) argv.push(`--${f}`, ...(/^(json|save|fill|no-|include|keep|post|remove|export-only|mirror|unpack|pgs|guard|probe|via|bend|isolate|xspice|sdf)/.test(f) && !offered(f).length ? [] : [valueOf(f)]));
        if (cmd === "em") argv.push("--export-only");
        // One slip in three: an unknown flag, a value left off, or a stray word.
        const slip = r();
        if (slip < 0.11) argv.push(pick(["--cel", "--jsn", "--nope"]), "x");
        else if (slip < 0.22) argv.push(`--${pick(names.length ? names : ["cell"])}`);
        else if (slip < 0.33) argv.push(pick(["stray", "--", "-x"]));
        const before = readProjectDir(dir);
        const where = `seed ${SEED}, cli ${argv.map((a) => JSON.stringify(a)).join(" ").slice(0, 400)}`;
        let res: { code: number; stdout: string; stderr: string };
        try {
          if (process.env.LATCHWORKS_FUZZ_VERBOSE) console.log(`> ${argv.join(" ").slice(0, 300)}`);
          res = await runCli(argv);
        } catch (e) {
          failures.push(`${where}: threw: ${(e as Error).stack}`);
          continue;
        }
        const text = res.stdout + res.stderr;
        if (process.env.LATCHWORKS_FUZZ_VERBOSE) console.log(`exit ${res.code} ${argv.join(" ").slice(0, 160)} :: ${(res.stderr || res.stdout).split("\n")[0].slice(0, 140)}`);
        if (![0, 1, 2].includes(res.code)) failures.push(`${where}: exit ${res.code}`);
        if (/Internal error|Cannot read properties|is not a function|is not iterable/.test(text)) failures.push(`${where}: internal error: ${res.stderr.slice(0, 400)}`);
        else if (LEAK.test(text)) failures.push(`${where}: output leaks: ${(text.match(new RegExp(`.{0,120}${LEAK.source}.{0,80}`)) ?? [text.slice(0, 200)])[0]}`);
        // A failed check reports on stdout (exit 1); a usage error says why on stderr (exit 2).
        if ((res.code === 1 && !text.trim()) || (res.code === 2 && !res.stderr.trim())) failures.push(`${where}: exit ${res.code} with nothing said`);
        if (res.code === 2 && existsSync(join(dir, "project.json")) && !isDeepStrictEqual(readProjectDir(dir), before)) failures.push(`${where}: a usage error changed the project`);
        if (!existsSync(join(dir, "project.json"))) {
          failures.push(`${where}: the project folder lost its project.json`);
          writeProjectDir(dir, project);
        }
      }
    }
  } finally {
    process.chdir(repo);
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(gitStatus(), repoBefore, "nothing written into the repository");
  assert.deepEqual(failures, [], `${failures.length} contract failures:\n${failures.slice(0, 25).join("\n\n")}`);
});
