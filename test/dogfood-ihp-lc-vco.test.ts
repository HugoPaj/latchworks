// Dogfood round: an IHP SG13G2 LC VCO around a custom spiral, designed through the MCP tools as an
// agent would (rf_layout's coil, em_extract with its model inserted into the schematic, the
// cross-coupled pair, a transient with phase noise, the lint, the layout, density and fill). What it
// turned up: nf on a package that counts fingers as ng was refused; a width past the package's
// widest said only the range, not how to reach it; em_extract's insert refused the coil's ground
// pin, which the model returns to ground inside it, and left a half-wired block behind; density and
// fill on the coil cell asked for fill the coil's keep-out forbids; an .ic far from the operating
// point kicked the tank to 15 V with nothing saying why; and the phase noise left the coil's model,
// the tank's main loss, noiseless. The simulator half is test/dogfood-ihp-lc-vco-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { patchProject } from "../core/agent-ops.ts";
import { injectPhaseNoise, rlckSubcircuit } from "../core/device-noise.ts";
import { buildNetlist } from "../core/netlist.ts";
import { runChecks } from "../core/model/checks.ts";
import { findDevice } from "../core/pdk.ts";
import { loadPdk } from "../core/pdk-node.ts";
import type { Circuit } from "../core/netlist.ts";
import type { Project } from "../core/model/types.ts";
import { icKickWarning } from "../app/src/model/run.ts";
import type { PlotData } from "../app/src/bridge.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const pdk = loadPdk("ihp-sg13g2");
const empty = (): Project => ({ format: "latchworks.project/0", name: "vco", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [] }) as never;

let nextId = 1;
async function call(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text?: string }[]; structuredContent?: Record<string, any> } };
  return { error: r.result.isError ? r.result.content.map((c) => c.text).join("\n") : null, json: r.result.structuredContent ?? {} };
}

test("a finger count under another package's name is read as this package's, with a warning", () => {
  const nmos = findDevice(pdk, "nmos");
  assert.equal(nmos.params.ng !== undefined && nmos.params.nf === undefined, true, "IHP counts fingers as ng");
  const r = patchProject(empty(), "vco", [{ op: "add_device", name: "M1", device: "nmos", params: { w: 10, l: 0.13, nf: 4 }, connections: { d: "a", g: "b", s: "0", b: "0" } }] as never, pdk, { allowErrors: true, createIfMissing: true });
  assert.ok(r.ok, r.errors.join("; "));
  const m1 = r.project.cells[0].parts.find((p) => p.name === "M1")!;
  assert.equal(Number(m1.params!.ng), 4);
  assert.equal(m1.params!.nf, undefined);
  assert.ok(r.warnings.some((w) => /^M1: .* counts fingers as ng; nf was read as ng\.$/.test(w)), r.warnings.join("\n"));
  const s = patchProject(r.project, "vco", [{ op: "set_params", name: "M1", params: { nf: 2 } }] as never, pdk, { allowErrors: true });
  assert.ok(s.ok, s.errors.join("; "));
  assert.equal(Number(s.project.cells[0].parts.find((p) => p.name === "M1")!.params!.ng), 2);
  assert.ok(s.warnings.some((w) => /nf was read as ng/.test(w)), s.warnings.join("\n"));
});

test("a width past the package's widest says how to reach it: copies in parallel", () => {
  const nmos = findDevice(pdk, "nmos");
  const max = nmos.params.w.max!;
  const r = patchProject(empty(), "vco", [{ op: "add_device", name: "M1", device: "nmos", params: { w: 2.5 * max, l: 0.13 }, connections: { d: "a", g: "b", s: "0", b: "0" } }] as never, pdk, { allowErrors: true, createIfMissing: true });
  const env = { pdk, project: r.project } as never;
  const issue = runChecks(r.project.cells[0], env).find((i) => i.id.endsWith("-w") && i.severity === "error");
  assert.ok(issue, JSON.stringify(runChecks(r.project.cells[0], env).map((i) => i.title)));
  const m = /put copies in parallel: w = ([\d.]+) um with m = (\d+)\./.exec(issue.fix);
  assert.ok(m, issue.fix);
  assert.equal(Number(m[2]), 3);
  assert.ok(Number(m[1]) <= max && Number(m[1]) * 3 <= 2.5 * max + 1e-9, issue.fix);
});

test("em_extract wires the model's pins, drops the coil's ground side, and refuses a pin it lacks without a half-wired block", async () => {
  const server = await createMcpServer({ project: empty(), appLink: false, log: () => {} });
  assert.equal((await call(server, "rf_layout", { cell: "coil", kind: "inductor", turns: 2, innerDiameterUm: 120, widthUm: 8, spacingUm: 2, topology: "symmetric", guardRing: true, freqGhz: 5, nets: { p: "p", n: "n", ct: "ct", gnd: "gnd" }, save: true })).error, null);
  assert.equal((await call(server, "patch_schematic", { cell: "vco", ops: [{ op: "add_part", kind: "pin", name: "outp", props: { dir: "out" } }] })).error, null);
  const before = JSON.stringify(server.store.read());
  const bad = await call(server, "em_extract", { cell: "coil", solver: "rlc", insertInto: "vco", connections: { p: "outp", n: "outn", ct: "vdd", tap: "x" } });
  assert.match(bad.error ?? "", /has no pin tap: its pins are p, n, ct.*Nothing was changed/);
  assert.equal(JSON.stringify(server.store.read()), before);
  const ok = await call(server, "em_extract", { cell: "coil", solver: "rlc", insertInto: "vco", connections: { p: "outp", n: "outn", ct: "vdd", gnd: "0" } });
  assert.equal(ok.error, null);
  assert.deepEqual(ok.json.inserted.wired, { p: "outp", n: "outn", ct: "vdd" });
  assert.ok(ok.json.inserted.warnings.some((w: string) => /^gnd: the model has no such pin; its substrate and shunts return to ground \(0\) inside it\.$/.test(w)), JSON.stringify(ok.json.inserted));
});

test("density and fill on a coil's own cell say the keep-out is why, and that the limits are the chip's", async () => {
  const server = await createMcpServer({ project: empty(), appLink: false, log: () => {} });
  await call(server, "rf_layout", { cell: "coil", kind: "inductor", turns: 2, innerDiameterUm: 120, widthUm: 8, spacingUm: 2, topology: "symmetric", guardRing: true, freqGhz: 5, nets: { p: "p", n: "n", ct: "ct", gnd: "gnd" }, save: true });
  const density = await call(server, "check_density", { cell: "coil" });
  assert.equal(density.error, null);
  const text = JSON.stringify(density.json);
  assert.match(text, /An RF device's keep-out covers most of .*The limits are the chip's/);
  const fill = await call(server, "add_fill", { cell: "coil" });
  assert.equal(fill.error, null);
  assert.match(JSON.stringify(fill.json), /an RF device's keep-out covers \d+% of the area, and no fill goes there/);
});

const RLCK = `* RLCK model of coil
.subckt coil_rlck p n ct
RB1_dc p B1_s0 0.65355
LB1 B1_s0 ct_j 3.09e-10
RB2_dc ct_j B2_s0 0.79
LB2 B2_s0 n 3.13e-10
+
COX_p p p_sub 20.97f
RSUB_p p_sub 0 2239.58
CSUB_p p_sub 0 9.4e-15 $ substrate
KB1B2 LB1 LB2 -0.12
LB3 ct_j ct 2.18e-11
.ends coil_rlck
`;

test("an EM coil's RLCK model written as text is read as a block, so its resistors make phase noise", () => {
  const block = rlckSubcircuit(RLCK)!;
  assert.ok(block);
  assert.equal(block.name, "coil_rlck");
  assert.deepEqual(block.ports, ["p", "n", "ct"]);
  assert.equal(block.instances.filter((i) => "passive" in i && i.passive === "r").length, 3);
  const cox = block.instances.find((i) => i.id === "OX_p" && "passive" in i) as { value: number };
  assert.ok(Math.abs(cox.value / 20.97e-15 - 1) < 1e-12, String(cox.value));
  assert.deepEqual(block.couplings, [{ id: "B1B2", l1: "B1", l2: "B2", k: -0.12 }]);
  // Anything else stays text: another element, a parameter, an expression, two blocks.
  for (const other of [
    RLCK.replace("LB3 ct_j ct 2.18e-11", "D1 ct_j 0 dmod"),
    RLCK.replace(".subckt coil_rlck p n ct", ".subckt coil_rlck p n ct params: r=1"),
    RLCK.replace("RSUB_p p_sub 0 2239.58", "RSUB_p p_sub 0 {r*2}"),
    `${RLCK}.subckt other a b\nR1 a b 1\n.ends\n`,
  ]) assert.equal(rlckSubcircuit(other), null, other);

  const circuit: Circuit = {
    format: "latchworks.circuit/0", name: "vco", ground: "0", ports: [], analyses: [],
    instances: [{ id: "X1", block: "coil_rlck", nets: ["outp", "outn", "vdd"] }, { id: "X2", block: "pex", nets: ["a"] }],
    rawSubckts: [RLCK, ".subckt pex a\nM1 a a 0 0 sg13_lv_nmos w=1u l=0.13u\n.ends"],
  } as never;
  const { circuit: noisy, injection } = injectPhaseNoise(circuit, pdk, { fmax: 1e11, scale: 1, celsius: 27, stop: 1e-8 });
  assert.equal(injection.inductors, 1);
  assert.equal(injection.resistors, 0, "the coil's resistors count as the coil");
  assert.deepEqual(injection.skipped, ["1 SPICE block written as text (pex): noiseless, since only a block of R, L, C and K with plain values can be given its noise here."]);
  assert.equal(noisy.rawSubckts!.length, 1);
  const coil = noisy.subcircuits!.find((s) => s.name === "coil_rlck")!;
  assert.equal(coil.instances.filter((i) => "controlled" in i).length, 3, "a noise current across each resistor");
  assert.equal(coil.couplings!.length, 1);
  // The netlist writes it once, its coupling between the inductors it named, and the text block left.
  const text = buildNetlist({ ...noisy, analyses: [{ type: "tran", step: 1e-12, stop: 1e-9 }] } as never, pdk, { corner: pdk.simulator.ngspice.defaultCorner });
  assert.equal(text.match(/^\.subckt coil_rlck /gim)?.length, 1, text);
  assert.match(text, /^KB1B2 LB1 LB2 -0\.12$/m);
  assert.equal(text.match(/^\.subckt pex /gim)?.length, 1);
});

test("an RLCK block is read only when the netlist will write it as given", () => {
  const ref = (k: string) => rlckSubcircuit(`.subckt t a b\nL1 a m 1n\nLL1 m b 1n\nR1 a b 1k\n${k}\n.ends`);
  // L1 and LL1 stay apart; a coupling to an inductor the block lacks, or to itself, is no block.
  assert.deepEqual(ref("K1 L1 LL1 0.5")!.couplings, [{ id: "1", l1: "1", l2: "L1", k: 0.5 }]);
  assert.equal(ref("K1 L1 L2 0.5"), null);
  assert.equal(ref("K1 L1 l1 0.5"), null);
  assert.equal(rlckSubcircuit(".subckt t a b\nR1 a b 1k\nr1 a b 2k\n.ends"), null, "two elements of one name");
  const noisy = (c: Partial<Circuit>) => injectPhaseNoise({ format: "latchworks.circuit/0", name: "t", ground: "0", ports: [], analyses: [], instances: [{ id: "X1", block: "coil_rlck", nets: ["a", "b", "c"] }], ...c } as never, pdk, { fmax: 1e11, scale: 1, celsius: 27, stop: 1e-8 });
  // The same text twice is read once; a block of a name the circuit already defines stays text.
  const twice = noisy({ rawSubckts: [RLCK, RLCK] });
  assert.deepEqual([twice.circuit.subcircuits!.filter((b) => b.name === "coil_rlck").length, twice.circuit.rawSubckts!.length], [1, 0]);
  const clash = noisy({ rawSubckts: [RLCK], subcircuits: [{ name: "coil_rlck", ports: ["p", "n", "ct"], instances: [{ id: "1", passive: "r", conn: { p: "p", n: "n" }, value: 1 }] }] as never });
  assert.equal(clash.circuit.rawSubckts!.length, 1);
  assert.equal(clash.injection.inductors ?? 0, 0);
  // A name that another, different text block defines stays text, whichever comes first.
  for (const order of [[".subckt coil_rlck p n ct\nD1 p n dmod\n.ends", RLCK], [RLCK, ".subckt coil_rlck p n ct\nD1 p n dmod\n.ends"]])
    assert.equal(noisy({ rawSubckts: order }).circuit.rawSubckts!.length, 2);
  assert.equal(rlckSubcircuit(RLCK.replace("RSUB_p p_sub 0 2239.58", "RSUB_p p_sub 0 1e400")), null, "a value past a double");
  // A circuit whose ground is not 0, when the block has a node of that name, keeps it as text (the netlister would make it 0).
  assert.equal(noisy({ ground: "gnd", rawSubckts: [RLCK.replace("RSUB_p p_sub 0", "RSUB_p p_sub gnd")] }).circuit.rawSubckts!.length, 1);
  assert.equal(noisy({ ground: "gnd", rawSubckts: [RLCK] }).circuit.rawSubckts!.length, 0);
  // A lossless tank has no noise to give: not counted.
  const lossless = noisy({ rawSubckts: [".subckt coil_rlck p n ct\nL1 p n 1n\nC1 p n 1p\n.ends"] });
  assert.deepEqual([lossless.injection.inductors ?? 0, lossless.circuit.rawSubckts!.length], [0, 0]);
});

/** A transient and an operating point as a run returns them. */
function run(o: { ic: [string, number][]; op: Record<string, number>; peak: number }): { netlist: string; plots: PlotData[] } {
  const n = 200, t = new Float64Array(n), outp = new Float64Array(n), outn = new Float64Array(n), vdd = new Float64Array(n).fill(1.2);
  for (let i = 0; i < n; i++) {
    t[i] = i * 1e-11;
    const ring = Math.exp(-i / 60) * Math.sin(i / 5);
    outp[i] = 1.2 + (o.peak - 1.2) * ring;
    outn[i] = 1.2 - (o.peak - 1.2) * ring;
  }
  const opNames = Object.keys(o.op);
  return {
    netlist: `* vco\nM1 outp outn tail 0 sg13_lv_nmos\n.ic ${o.ic.map(([k, v]) => `v(${k})=${v}`).join(" ")}\n.tran 1e-11 2e-9\n.end\n`,
    plots: [
      { name: "Operating Point", vars: opNames.map((name) => ({ name, type: "voltage" })), points: 1, data: opNames.map((k) => Float64Array.of(o.op[k])) },
      { name: "Transient Analysis", vars: [{ name: "time", type: "time" }, { name: "v(outp)", type: "voltage" }, { name: "v(outn)", type: "voltage" }, { name: "v(vdd)", type: "voltage" }], points: n, data: [t, outp, outn, vdd] },
    ] as never,
  };
}

test("an .ic far from the operating point that kicks the tank past the supplies says so, with what to set", async () => {
  const op = { "v(outp)": 1.199, "v(outn)": 1.199, "v(vdd)": 1.2 };
  const kicked = run({ ic: [["outp", 0.9], ["outn", 0.7]], op, peak: 15.5 });
  const w = await icKickWarning(kicked.netlist, kicked.plots);
  assert.ok(w);
  assert.match(w.message, /^The transient starts from \.ic values far from the operating point \(outp 900 mV against 1\.2 V, outn 700 mV against 1\.2 V\), and outp reaches 1\d\.\d+ V, far past the supplies \(1\.2 V\): .* kicks the circuit\. Set each \.ic within a few tens of mV of its operating point/);
  assert.match(w.short, /^The \.ic kicked the transient: outp reaches .* Set each \.ic near its operating point\.$/);
  // An .ic near the operating point (an oscillator's start), or a swing within the tank's own twice the supply: nothing.
  const near = run({ ic: [["outp", 1.25], ["outn", 1.15]], op, peak: 15.5 });
  assert.equal(await icKickWarning(near.netlist, near.plots), null);
  const swing = run({ ic: [["outp", 0.9]], op, peak: 2.4 });
  assert.equal(await icKickWarning(swing.netlist, swing.plots), null);
  // No .ic, no warning; without an operating point the swing alone says it.
  assert.equal(await icKickWarning(kicked.netlist.replace(/\.ic.*\n/, ""), kicked.plots), null);
  // Values with SPICE suffixes and continuation lines, an upper-case V.
  const suffixed = { ...kicked, netlist: kicked.netlist.replace(/\.ic .*/, ".IC V(outp)=900m\n+ v(outn)=700m") };
  assert.match((await icKickWarning(suffixed.netlist, suffixed.plots))?.message ?? "", /outp 900 mV against 1\.2 V, outn 700 mV against 1\.2 V/);
  // An operating point that lacks the .ic nets, or every other node, still lets the swing say it.
  const opOnly = (keep: string[]) => [{ ...kicked.plots[0], vars: kicked.plots[0].vars.filter((v) => keep.includes(v.name)), data: kicked.plots[0].vars.map((v, i) => [v.name, kicked.plots[0].data[i]] as const).filter(([n]) => keep.includes(n)).map(([, d]) => d) }, kicked.plots[1]];
  assert.match((await icKickWarning(kicked.netlist, opOnly(["v(vdd)"])))?.message ?? "", /^The transient starts from \.ic values, and outp reaches/);
  assert.match((await icKickWarning(kicked.netlist, opOnly(["v(outp)", "v(outn)"])))?.message ?? "", /far from the operating point \(outp 900 mV against 1\.2 V.*far past the supplies \(1\.2 V\)/);
  const noOp = await icKickWarning(kicked.netlist, kicked.plots.slice(1));
  assert.match(noOp?.message ?? "", /^The transient starts from \.ic values, and outp reaches/);
});
