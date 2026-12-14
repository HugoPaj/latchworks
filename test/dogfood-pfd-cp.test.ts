// Fixes from taking a SKY130 phase-frequency detector (two TSPC halves, a NAND and an inverter,
// each its own cell) and a charge pump through MCP, layout of cells of blocks, every foundry deck,
// Tiny Tapeout's analog tile, its precheck, and post-layout runs with both extractions:
// - the blocks' ground was joined only through the substrate (their supply rails abut nowhere):
//   Magic and Netgen called it one net, so LVS passed and nothing routed it, and Magic's extraction
//   measured 30 kΩ from the ground pin to the charge pump's bias, lifting its ground by 0.2 V. The
//   extraction now notes such soft joins, the ratsnest and the router wire them, and the built-in
//   LVS reports one left over;
// - the lint warned that the charge pump's current sources were in triode at the operating point,
//   where their switches are off and they carry no current;
// - a core too wide for the tile was told to be "laid out smaller", though rows would fit it;
// - `set_specs` replied without the edges, units and targets it had saved;
// - a NAND's series pull-down and a clocked stage were described as cascodes.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { describeCircuit } from "../core/agent-motifs.ts";
import { runAnalogLint } from "../core/analog-lint.ts";
import { placeInHarness } from "../core/harness.ts";
import { computeRatsnest, extractLayout, flattenLayout, routeOpenNets, runLvs, type LayoutCell } from "../core/layout.ts";
import type { Circuit } from "../core/netlist.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";
import { readProjectDir } from "../tools/cli.ts";
import { layoutCircuit } from "../core/model/circuit.ts";

const pdk = loadPdk("sky130");
const dir = mkdtempSync(join(tmpdir(), "lw-pfd-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let server: McpServer;
let id = 0;
async function call(name: string, args: Record<string, unknown>): Promise<any> {
  server ??= await createMcpServer({ projectDir: dir, appLink: false, noApp: true, log: () => {} } as never);
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as any;
  const text = (r.result?.content ?? []).map((x: any) => x.text ?? "").join("\n");
  assert.ok(!r.result?.isError, `${name}: ${text}`);
  return JSON.parse(text);
}

const fet = (name: string, kind: "nmos" | "pmos", w: number, l: number, d: string, g: string, s: string) => ({ op: "add_device", name, device: kind, params: { w, l }, connections: { d, g, s, b: kind === "pmos" ? "vdd" : "0" } });
const pin = (name: string, dir: string) => ({ op: "add_part", kind: "pin", name, props: { dir }, connections: { p: name } });
const rails = [{ op: "add_part", kind: "vdd", connections: { p: "vdd" } }, { op: "add_part", kind: "gnd", connections: { p: "0" } }];
const block = (name: string, cell: string, connections: Record<string, string>) => ({ op: "add_part", kind: "block", name, props: { cell }, connections });

let built: Promise<void> | undefined;
function build() {
  built ??= (async () => {
    await call("patch_schematic", { cell: "inv", ops: [fet("MP", "pmos", 2, 0.15, "y", "a", "vdd"), fet("MN", "nmos", 1, 0.15, "y", "a", "0"), ...rails, pin("a", "in"), pin("y", "out")] });
    await call("patch_schematic", { cell: "nand2", ops: [fet("MPA", "pmos", 2, 0.15, "y", "a", "vdd"), fet("MPB", "pmos", 2, 0.15, "y", "b", "vdd"), fet("MNA", "nmos", 2, 0.15, "y", "a", "x"), fet("MNB", "nmos", 2, 0.15, "x", "b", "0"), ...rails, pin("a", "in"), pin("b", "in"), pin("y", "out")] });
    await call("patch_schematic", { cell: "nand3", ops: [fet("MPA", "pmos", 2, 0.15, "y", "a", "vdd"), fet("MPB", "pmos", 2, 0.15, "y", "b", "vdd"), fet("MPC", "pmos", 2, 0.15, "y", "c", "vdd"), fet("MNA", "nmos", 3, 0.15, "y", "a", "x1"), fet("MNB", "nmos", 3, 0.15, "x1", "b", "x2"), fet("MNC", "nmos", 3, 0.15, "x2", "c", "0"), ...rails, pin("a", "in"), pin("b", "in"), pin("c", "in"), pin("y", "out")] });
    await call("patch_schematic", {
      cell: "pfd_half",
      ops: [
        fet("M1", "pmos", 2, 0.15, "n1", "clk", "vdd"), fet("M2", "pmos", 2, 0.15, "x", "rst", "n1"), fet("M3", "nmos", 1, 0.15, "x", "rst", "0"),
        fet("M4", "pmos", 2, 0.15, "qb", "x", "vdd"), fet("M5", "nmos", 2, 0.15, "qb", "clk", "n2"), fet("M6", "nmos", 2, 0.15, "n2", "x", "0"),
        fet("M7", "pmos", 2, 0.15, "q", "qb", "vdd"), fet("M8", "nmos", 1, 0.15, "q", "qb", "0"),
        ...rails, pin("clk", "in"), pin("rst", "in"), pin("q", "out"), pin("qb", "out"),
      ],
    });
    await call("patch_schematic", {
      cell: "pfd",
      ops: [
        block("XU", "pfd_half", { clk: "ref", rst: "rst", q: "up", qb: "upb" }), block("XD", "pfd_half", { clk: "fb", rst: "rst", q: "dn", qb: "dnb" }),
        block("XN", "nand2", { a: "up", b: "dn", y: "rstb" }), block("XI", "inv", { a: "rstb", y: "rst" }),
        pin("ref", "in"), pin("fb", "in"), pin("up", "out"), pin("upb", "out"), pin("dn", "out"), pin("dnb", "out"),
      ],
    });
    for (const cell of ["inv", "nand2", "pfd_half"]) await call("generate_and_verify_layout", { cell, save: true });
    await call("generate_and_verify_layout", { cell: "pfd", save: true, useSavedBlocks: true });
  })();
  return built;
}

const pfd = async () => {
  await build();
  const project = readProjectDir(dir);
  const cell = project.cells.find((c) => c.name === "pfd")!;
  return { layout: cell.layout!, circuit: layoutCircuit(cell, { pdk, project }).circuit };
};

test("abutting blocks get their ground wired with metal, not left to the substrate", async () => {
  const { layout, circuit } = await pfd();
  const ex = extractLayout(flattenLayout(layout), pdk);
  assert.deepEqual(ex.softJoins ?? [], []);
  assert.equal(runLvs(circuit, layout, { pdk }).verdict, "clean");
  // The parent's own ground wiring taken away: the blocks' grounds meet only in the substrate.
  const bare: LayoutCell = { ...layout, shapes: layout.shapes.filter((s) => s.net !== "0") };
  const soft = extractLayout(flattenLayout(bare), pdk).softJoins ?? [];
  assert.equal(soft.length, 1, JSON.stringify(soft));
  assert.equal(soft[0].net, "0");
  assert.equal(soft[0].via, "substrate");
  assert.ok(soft[0].parts.length >= 4, JSON.stringify(soft[0]));
  const lvs = runLvs(circuit, bare, { pdk });
  assert.notEqual(lvs.verdict, "clean");
  assert.ok(lvs.netMismatches.some((m) => m.kind === "soft" && /joined only through the substrate.*Route open nets/.test(m.message)), JSON.stringify(lvs.netMismatches));
  // The ratsnest shows the ground pieces as open, and routing the open nets joins them.
  assert.ok(computeRatsnest(bare, extractLayout(flattenLayout(bare), pdk)).some((l) => l.net === "0"));
  const routed = routeOpenNets(bare);
  assert.deepEqual(extractLayout(flattenLayout(routed.layout), pdk).softJoins ?? [], []);
  assert.equal(runLvs(circuit, routed.layout, { pdk }).verdict, "clean");
});

test("taps, guard rings and dummies joined through the substrate are not soft joins", async () => {
  const { circuit } = await pfd();
  const half = readProjectDir(dir).cells.find((c) => c.name === "pfd_half")!;
  // A generated cell with dummies and a double guard ring: every tie is meant to meet in the well or substrate.
  const { generateLayoutFromCell } = await import("../core/layout.ts");
  const halfCircuit = layoutCircuit(half, { pdk, project: readProjectDir(dir) }).circuit;
  const l = generateLayoutFromCell(halfCircuit, { pdk }, { addDummies: true, guardRings: "double" });
  assert.deepEqual(extractLayout(l, pdk).softJoins ?? [], []);
  assert.ok(circuit.instances.length > 0);
});

test("a current source behind a switch that is off at the operating point is a note, not a warning", () => {
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "cp",
    ground: "0",
    globals: ["vdd"],
    instances: [
      { id: "MPS", device: "pfet_01v8", conn: { d: "p1", g: "vbp", s: "vdd", b: "vdd" }, params: { w: 4, l: 0.5 } },
      { id: "MPW", device: "pfet_01v8", conn: { d: "out", g: "upb", s: "p1", b: "vdd" }, params: { w: 2, l: 0.15 } },
      { id: "VDD", source: "voltage", conn: { p: "vdd", n: "0" }, dc: 1.8 },
    ],
    analyses: [{ type: "tran", stop: 1e-8, step: 1e-10 }],
  };
  const time = Float64Array.from({ length: 100 }, (_, i) => i * 1e-10);
  const op = [
    // As readOp gives them: magnitudes, a PMOS's too.
    { path: "MPS", kind: "pmos" as const, values: [["vgs", 0.9], ["vth", 0.45], ["vds", 1.5e-8], ["vdsat", 0.244], ["id", 2e-13]] as [string, number][] },
    { path: "MPW", kind: "pmos" as const, values: [["vgs", 0], ["vth", 0.45], ["vds", 0.9], ["vdsat", 0.04], ["id", 2e-13]] as [string, number][] },
  ];
  const lint = (upb: Float64Array, ops = op) => runAnalogLint({ circuit, pdk, op: ops, transient: { time, nets: { vdd: new Float64Array(100).fill(1.8), vbp: new Float64Array(100).fill(0.9), upb, out: new Float64Array(100).fill(0.9), p1: new Float64Array(100).fill(1.7) } } }).findings.find((f) => f.rule === "saturation" && f.device === "MPS");
  const switched = lint(Float64Array.from(time, (_, i) => (i % 20 < 10 ? 1.8 : 0)));
  assert.equal(switched?.severity, "info");
  assert.match(switched!.message, /MPW, the switch its current flows through, is off there/);
  // On a fixed gate MPW is no switch: the source really is in triode.
  assert.equal(lint(new Float64Array(100).fill(1.8))?.severity, "warning");
  // Without a measured current, nothing says the source carries none: still a warning.
  const unmeasured = op.map((o) => ({ ...o, values: o.values.filter(([k]) => k !== "id") }));
  assert.equal(lint(Float64Array.from(time, (_, i) => (i % 20 < 10 ? 1.8 : 0)), unmeasured)?.severity, "warning");
});

test("a core too wide for the tile but small enough is told to go in rows", async () => {
  await build();
  const project = readProjectDir(dir);
  const strip = project.cells.find((c) => c.name === "pfd")!.layout!;
  const wide: LayoutCell = { ...strip, bbox: { ...strip.bbox, x2: strip.bbox.x1 + 150000 } };
  assert.throws(() => placeInHarness(wide, pdk, { harness: "tt-analog-1x2", connections: { "ua[0]": "ref", "ua[1]": "fb" } }), /too wide, not too big: generate it in rows no wider than 147\.8 µm \(a cell of blocks: maxWidthUm 147 or blockRows/);
});

test("set_specs replies with every field it saved", async () => {
  await build();
  const r = await call("set_specs", { cell: "pfd", upsert: [{ name: "up_delay", analysis: "tran", kind: "delay", signal: "up", reference: "ref", edge: "rise", refEdge: "rise", nth: 2, unit: "s", max: 3e-10, target: 1e-10 }] });
  const s = r.specs.find((x: any) => x.name === "up_delay");
  assert.deepEqual({ edge: s.edge, refEdge: s.refEdge, nth: s.nth, unit: s.unit, target: s.target }, { edge: "rise", refEdge: "rise", nth: 2, unit: "s", target: 1e-10 });
  assert.equal(s.id, undefined);
});

test("a NAND's pull-down (also a NAND3's lower pair) and a clocked stage are not cascodes", async () => {
  await build();
  const project = readProjectDir(dir);
  for (const name of ["nand2", "nand3", "pfd_half"]) {
    const motifs = describeCircuit(project, project.cells.find((x) => x.name === name)!, { pdk, project }).motifs;
    assert.ok(motifs.length && !motifs.some((m) => m.type === "cascode"), `${name}: ${motifs.map((m) => m.note).join("; ")}`);
  }
});
