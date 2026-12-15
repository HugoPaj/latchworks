// Dogfood round: a SKY130 current-mirror OTA designed through the MCP tools as an agent would
// (gm/ID sizing, the schematic, loop-gain specs, sensitivity, noise, a PVT matrix, the layout and
// the figures after it). What it turned up: a loop wired to the non-inverting input sat latched at
// a rail and read −68 dB of loop gain with nothing saying the feedback was positive; a "supply"
// current spec named no source; run_sim's refusal of a postLayout argument did not say where the
// figures after layout come from; the sensitivity tornado listed rows of nulls for specs with no
// value; the mirrors' copies, sized each on its own, took other finger widths than their diodes;
// and the loop probe between two pins dropped one pin from the layout without saying so.
// The simulator half is test/dogfood-sky130-mirror-ota-engine.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { bode, stbMeasures } from "../core/measure.ts";
import { fingerSplit } from "../core/gmid.ts";
import { pinsJoinedByProbes } from "../core/chip-parts.ts";
import type { Circuit } from "../core/netlist.ts";
import { measureAll, sourceId } from "../app/src/model/specs.ts";
import type { ResultSet } from "../app/src/model/results.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage } from "../tools/mcp-server.ts";
import { mirrorOtaOps, otaProject } from "./dogfood-sky130-mirror-ota-fixture.ts";

const pdk = loadPdk("sky130");

/** A loop gain of `k` (sign included) with one pole at 1 kHz, as an stb result set. */
function loop(k: number): ResultSet {
  const n = 81, x = new Float64Array(n), re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const f = 10 ** (i / 10), u = f / 1e3, d = 1 + u * u;
    x[i] = f;
    re[i] = k / d;
    im[i] = (-k * u) / d;
  }
  return { kind: "stb", x: { name: "frequency", unit: "Hz", log: true }, familyName: null, variables: ["loop_gain"], families: [{ label: "", value: null, x, columns: new Map([["loop_gain", { re, im }]]) }] } as never;
}

/** A loop from its value at each frequency, as an stb result set. */
function loopOf(fn: (f: number) => [number, number], from = 0.1, to = 1e8, n = 101): ResultSet {
  const x = new Float64Array(n), re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = from * (to / from) ** (i / (n - 1));
    [re[i], im[i]] = fn(x[i]);
  }
  return { kind: "stb", x: { name: "frequency", unit: "Hz", log: true }, familyName: null, variables: ["loop_gain"], families: [{ label: "", value: null, x, columns: new Map([["loop_gain", { re, im }]]) }] } as never;
}

const specs = ["gain", "ugf", "pm", "gm"].map((kind) => ({ id: kind, name: kind, analysis: "stb", kind, signal: "loop_gain" })) as never[];

test("a loop latched at a rail (positive feedback, gain below 0 dB) says so on its gain, UGF and margin", () => {
  // −68 dB at 180°: what the OTA with its feedback on the non-inverting input read.
  const set = loop(-4e-4);
  const col = set.families[0].columns.get("loop_gain")!;
  const { db, phase } = bode(col.re, col.im!);
  assert.equal(stbMeasures(set.families[0].x, db, phase)!.positiveAtDc, true);
  const got = measureAll(specs, { sets: [set], op: null, sources: {} });
  assert.ok(got.gain.value! < -60, JSON.stringify(got.gain));
  assert.match(got.gain.note ?? "", /positive at DC .*latched at a rail.*inverting input/);
  for (const k of ["ugf", "pm", "gm"]) {
    assert.equal(got[k].value, null);
    assert.match(got[k].why ?? "", /latched at a rail/, k);
  }
  // A loop of negative feedback below 0 dB (too little gain) keeps the plain messages.
  const weak = measureAll(specs, { sets: [loop(0.5)], op: null, sources: {} });
  assert.equal(weak.gain.note, undefined);
  assert.match(weak.ugf.why ?? "", /No unity-gain crossing/);
  // Its phase just past −180° (the other side of the branch cut) reads the same.
  // stbMeasures itself gives no margins either (the waveform viewer's stability table reads it).
  for (const sign of [1, -1]) {
    const c = set.families[0].columns.get("loop_gain")!;
    const b = bode(c.re, c.im!.map((v) => sign * (Math.abs(v) + 1e-12)));
    const m = stbMeasures(set.families[0].x, b.db, b.phase)!;
    assert.deepEqual([m.positiveAtDc, m.gainMargin, m.phaseCrossFreq, m.phaseMargin, m.unityFreq], [true, null, null, null, null], `phase ${b.phase[0]}`);
  }
  const below = measureAll(specs, { sets: [loop(-4e-4)].map((set) => { const c = set.families[0].columns.get("loop_gain")!; return { ...set, families: [{ ...set.families[0], columns: new Map([["loop_gain", { re: c.re, im: c.im!.map((v) => -Math.abs(v) - 1e-12) }]]) }] }; }) as never, op: null, sources: {} });
  assert.equal(below.gm.value, null);
  assert.match(below.gm.why ?? "", /latched at a rail/);
  // An AC-coupled loop starts below 0 dB near 180° and rises into a healthy midband: not latched.
  const whp = 2 * Math.PI * 10, wp = 2 * Math.PI * 1e4;
  const ac = loopOf((f) => {
    const w = 2 * Math.PI * f, num = -100 * (w / whp) ** 2, hR = 1 - (w / whp) ** 2, hI = (2 * w) / whp, dR = hR - hI * (w / wp), dI = hR * (w / wp) + hI, d2 = dR * dR + dI * dI;
    return [(num * dR) / d2, (-num * dI) / d2];
  });
  const got2 = measureAll(specs, { sets: [ac], op: null, sources: {} });
  assert.ok(got2.gain.value! < 0 && got2.gain.note === undefined, JSON.stringify(got2.gain));
  assert.ok(got2.pm.value! > 80, JSON.stringify(got2.pm));
  assert.ok(got2.ugf.value! > 1e5, JSON.stringify(got2.ugf));
  // Above 0 dB a positive loop keeps the note about margins (test/dogfood-gf180-ldo.test.ts).
  assert.match(measureAll(specs, { sets: [loop(-1000)], op: null, sources: {} }).pm.note ?? "", /margins read 0/);
});

test("a spec's source \"supply\" is the drawing's one supply; with two it stays ambiguous", () => {
  const one = { vcm: { p: "inp", n: "0" }, supply_core: { p: "vdd", n: "0" } };
  assert.equal(sourceId(one, "supply"), "supply_core");
  assert.equal(sourceId(one, "I(supply)"), "supply_core");
  assert.equal(sourceId({ ...one, supply_io: { p: "vddio", n: "0" } }, "supply"), null);
  // A source of that name wins, by its name and by its current.
  assert.equal(sourceId({ ...one, supply: { p: "a", n: "0" } }, "supply"), "supply");
  assert.equal(sourceId({ ...one, supply: { p: "a", n: "0" } }, "I(supply)"), "supply");
  assert.equal(sourceId(one, "i(supply"), null);
});

test("a mirror's copy built from its diode's finger width keeps the ratio exact", () => {
  const dev = pdk.devices.find((d) => d.id === pdk.defaultDevices.pmos)!;
  // The diode: 2 × 4.29 µm. The copy at twice the current wants about 17 µm.
  assert.deepEqual(fingerSplit(dev, 17.01, 5.72, 4.29), { fingers: 4, wFinger: 4.29 });
  assert.deepEqual(fingerSplit(dev, 17.01, 5.72), { fingers: 3, wFinger: 5.67 });
  // Whole fingers never take the instance past the package's widest.
  const max = dev.params.w.max!;
  const wide = fingerSplit(dev, max + 3, 5, 7);
  assert.ok(wide.fingers * wide.wFinger <= max, JSON.stringify(wide));
});

test("an argument a tool does not take names the tool that does its work", async () => {
  const server = await createMcpServer({ project: otaProject(pdk), appLink: false, log: () => {} });
  const call = async (name: string, args: Record<string, unknown>) => (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text: string }[] } };
  const post = await call("run_sim", { cell: "ota", afterLayout: true });
  assert.ok(post.result.isError);
  assert.match(post.result.content[0].text, /does not take the argument afterLayout .*postLayout: true.*generate_and_verify_layout with simulate: true/);
  const mode = await call("run_sim", { cell: "ota", pexMode: "lumped" });
  assert.ok(mode.result.isError);
  assert.match(mode.result.content[0].text, /pexMode chooses the extraction of a post-layout run: add postLayout: true/);
  const create = await call("patch_schematic", { cell: "new", create: true, ops: [] });
  assert.match(create.result.content[0].text, /creates a cell that does not exist yet/);
  // Another tool's argument: named with the tools that take it.
  const zero = await call("size_with_gmid", { device: "pmos", gmId: 10, id: 10e-6, l: 1, wFinger: 0 });
  assert.ok(zero.result.isError);
  assert.match(zero.result.content[0].text, /wFinger must be above zero: give the diode's finger width/);
  const other = await call("run_sim", { cell: "ota", matchPairs: "common-centroid" });
  assert.match(other.result.content[0].text, /matchPairs .*generate_and_verify_layout.* takes? matchPairs\./);
});

test("a loop probe between two pins says which pin the layout leaves out, and how to keep it", async () => {
  const server = await createMcpServer({ project: otaProject(pdk), appLink: false, log: () => {} });
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "generate_and_verify_layout", arguments: { cell: "ota" } } } as JsonRpcMessage)) as { result: { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, any> } };
  assert.ok(!r.result.isError, r.result.content[0].text);
  const layout = r.result.structuredContent.layout;
  assert.ok(!layout.ports.includes("inp") && layout.ports.includes("out"), layout.ports.join(" "));
  assert.ok(layout.notes.some((n: string) => /^IP1 joins inp to out: .*inp has no pin of its own .*test bench/.test(n)), layout.notes.join("\n"));
  assert.equal(r.result.structuredContent.lvs.clean, true);
  // A probe from a pin to an inner net leaves every pin: no such note.
  const inner = mirrorOtaOps(pdk).filter((o) => o.name !== "inp").map((o) => (o.name === "M1" ? { ...o, connections: { ...o.connections, g: "fb" } } : o.name === "IP1" ? { ...o, connections: { p: "out", n: "fb" } } : o));
  const plain = await createMcpServer({ project: otaProject(pdk, inner as never), appLink: false, log: () => {} });
  const p = (await handleJsonRpc(plain, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "generate_and_verify_layout", arguments: { cell: "ota" } } } as JsonRpcMessage)) as { result: { structuredContent: Record<string, any> } };
  assert.ok(!p.result.structuredContent.layout.notes.some((n: string) => /loop probe is a wire/.test(n)));
});

test("the pins a loop probe joins away follow the joins the chip makes: chains, globals and off-chip probes", () => {
  const probe = (id: string, p: string, n: string) => ({ id, probe: true, conn: { p, n } }) as never;
  const c = (instances: never[], ports: string[], extra: Partial<Circuit> = {}): Circuit => ({ format: "latchworks.circuit/0", name: "t", ground: "0", globals: ["vdd"], ports, instances, analyses: [], ...extra });
  // A chain through an inner net: inp goes into out.
  assert.deepEqual(pinsJoinedByProbes(c([probe("IP1", "out", "mid"), probe("IP2", "mid", "inp")], ["out", "inp"])).map((j) => [j.pin, j.into]), [["inp", "out"]]);
  // Three pins in a chain: b and c both go into a.
  assert.deepEqual(pinsJoinedByProbes(c([probe("IP1", "a", "b"), probe("IP2", "b", "c")], ["a", "b", "c"])).map((j) => [j.pin, j.into]), [["b", "a"], ["c", "a"]]);
  // A pin onto a global: the global's name stays.
  assert.deepEqual(pinsJoinedByProbes(c([probe("IP1", "vdd", "out")], ["out"])).map((j) => [j.pin, j.into, j.probes.join()]), [["out", "vdd", "IP1"]]);
  // An off-chip probe is still a wire to the layout (joinProbeNets joins it too).
  assert.deepEqual(pinsJoinedByProbes(c([probe("IP1", "out", "inp")], ["out", "inp"], { offChip: ["IP1"] })).map((j) => j.pin), ["inp"]);
  assert.deepEqual(pinsJoinedByProbes(c([probe("IP1", "out", "x")], ["out"])), []);
});
