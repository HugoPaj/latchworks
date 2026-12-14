// Dogfood round: a SKY130 current-starved ring VCO (a bias mirror, five starved inverters, a
// control voltage sweep), its row layout, the extraction, and its phase noise before and after
// layout. What it turned up in the tool: MCP's operating-point figure gave a supply's current
// with SPICE's sign (into the source, so negative while it delivers); a run too short for the
// default offsets gave no L at all; after layout the extraction was SPICE text, so phase noise
// modelled nothing (its transistors were inside it); and once it modelled them, ngspice stalled:
// trnoise on current sources (the wires' 4kT/R) beside trnoise on voltage sources (the
// transistors'), and the induced gate noise following the drain current at once while the gate
// sits on wiring resistance instead of a source.

import assert from "node:assert/strict";
import { test } from "node:test";
import { templateProject } from "../core/model/templates.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { generateLayoutFromCell } from "../core/layout.ts";
import { backAnnotate, backAnnotatePorts, extractParasiticSubckt } from "../core/pex.ts";
import { injectPhaseNoise } from "../core/device-noise.ts";
import { buildNetlist } from "../core/netlist.ts";
import { transientPhaseNoise } from "../core/rf-phase-noise.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { quickFigures } from "../tools/mcp-core.ts";
import { friendlyError } from "../app/src/model/errors.ts";
import { gaussian } from "./rf-cells.ts";

const pdk = loadPdk("sky130");

test("MCP's operating-point figure gives what a supply delivers, positive", () => {
  const plot = { name: "Operating Point", vars: [{ name: "v(vdd)" }, { name: "i(vsupply_core)" }], data: [[1.8], [-1.25e-4]], points: 1 };
  const out = quickFigures([plot as never]);
  assert.equal(out["I(core supply)"], 1.25e-4);
});

test("phase noise on a run too short for the offsets asked gives L at the decades it spans, else its 1-2-5 steps, and says so", () => {
  const g = gaussian(5);
  const f0 = 2e9, per = 40, dt = 1 / (f0 * per), n = per * 1000, D = 1e3;
  const time = new Float64Array(n), wave = new Float64Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    time[i] = i * dt;
    wave[i] = Math.sin(2 * Math.PI * f0 * time[i] + ph);
    ph += Math.sqrt(D * dt) * g();
  }
  const r = transientPhaseNoise(time, wave, { from: 0, offsets: [1e5, 1e6, 1e7] });
  assert.ok(r.at.length > 0, "some L is given");
  for (const a of r.at) assert.equal(Math.log10(a.offset) % 1, 0, `${a.offset} is a decade`);
  // 200 cycles: a range holding no decade gives its 1-2-5 steps.
  const narrow = transientPhaseNoise(time.subarray(0, per * 200), wave.subarray(0, per * 200), { from: 0, offsets: [1e5] });
  assert.ok(narrow.range.min > 1e8 && narrow.range.max < 1e9, JSON.stringify(narrow.range));
  assert.ok(narrow.at.length > 0, "some L is given");
  for (const a of narrow.at) {
    assert.ok([1, 2, 5].includes(Number((a.offset / 10 ** Math.floor(Math.log10(a.offset))).toPrecision(2))), `${a.offset} is a 1-2-5 step`);
    assert.ok(a.offset >= narrow.range.min && a.offset <= narrow.range.max);
  }
  assert.match(narrow.warnings.join(" "), /so L is given at [^ ]+ Hz instead/);
  assert.match(r.warnings.join(" "), /No L at 1\.00e\+5, 1\.00e\+6, 1\.00e\+7 Hz: the result spans .* so L is given at 1\.00e\+8 Hz instead\. For 1\.00e\+5 Hz simulate about/);
});

const ring = () => {
  const project = templateProject("ring_vco", pdk);
  const cell = project.cells[0];
  const env = { pdk, project };
  const circuit = toCircuit(cell, env).circuit;
  const layout = generateLayoutFromCell(circuit, { pdk });
  const pex = extractParasiticSubckt(circuit, layout, { pdk }, { ports: backAnnotatePorts(circuit), mode: "distributed" });
  return { circuit, pex };
};

test("after layout the built-in extraction is a subcircuit: the same netlist, its inner nodes unsaved, its parts read by phase noise", () => {
  const { circuit, pex } = ring();
  const back = backAnnotate(circuit, pex);
  const sub = back.subcircuits?.find((s) => s.name === pex.name);
  assert.ok(sub?.hideInner, "the extraction is a subcircuit whose inner nodes are not saved");
  assert.ok(!(back.rawSubckts ?? []).some((t) => t.includes(`.subckt ${pex.name} `)), "and not SPICE text as well");
  const net = buildNetlist(back, pdk, { corner: "tt" });
  const block = (text: string) => text.slice(text.indexOf(`.subckt ${pex.name} `), text.indexOf(`.ends ${pex.name}`));
  assert.equal(block(net), block(pex.spice), "the netlister writes it as the extraction's text");
  assert.doesNotMatch(net, /^\.save .*xpex\./im);

  const { circuit: noisy, injection } = injectPhaseNoise(back, pdk, { fmax: 5e10, scale: 1, celsius: 27, stop: 1e-8 });
  assert.equal(injection.mos, 10, "the laid-out transistors are modelled");
  assert.ok(injection.resistors > 0, "and the wires' resistance");
  assert.deepEqual(injection.skipped, []);
  const text = buildNetlist(noisy, pdk, { corner: "tt" });
  // ngspice stalls when trnoise is on current sources as well as voltage sources: every noise is a voltage source's.
  assert.doesNotMatch(text, /^I\S* .*trnoise/im);
  assert.match(text, /^Gpn_pex\S+ \S+ \S+ pnu_pex\S+ 0 1$/m);
  // The induced gate noise follows |Id|/(W·m) through a low-pass of half a noise step (10 ps at
  // 50 GHz): a current in mA/µm into 1 Ω and a capacitor, its logarithm taken after.
  assert.match(text, /^Bpnig_MN1 \S+ \S+ I = .*pwl\(ln\(max\(v\(pnil_MN1\),1e-13\)\*1e-3\),/m);
  assert.match(text, /^Bpnia_MN1 0 pnil_MN1 I = sqrt\(i\(Vpns_MN1\)/m);
  assert.match(text, /^Rpnilr_MN1 pnil_MN1 0 1$/m);
  assert.match(text, /^Cpnilc_MN1 pnil_MN1 0 5e-12$/m);
});

test("after layout a block's own definition is dropped with it, and the operating point reads the extraction at its ports", () => {
  const { circuit, pex } = ring();
  // A block definition nothing places after layout (its devices are the extraction's now).
  const dead = { name: "inv_dead", ports: ["a", "y"], instances: [{ id: "MX", device: "nfet_01v8", conn: { d: "y", g: "a", s: "0", b: "0" }, params: { w: 1, l: 0.15 } }] } as never;
  const back = backAnnotate({ ...circuit, subcircuits: [dead] }, pex);
  assert.deepEqual(back.subcircuits?.map((s) => s.name), [pex.name]);
  assert.equal(injectPhaseNoise(back, pdk, { fmax: 5e10, scale: 1, celsius: 27, stop: 1e-8 }).injection.mos, 10, "no device counted twice");
  const op = buildNetlist({ ...back, analyses: [{ type: "op" }] }, pdk, { corner: "tt" });
  assert.doesNotMatch(op, /^\.(save|probe) .*xpex\./im, "no wiring node or parasitic of the extraction saved");
});

test("a run that stalls on the injected noise says to lower the noise scale, not the sources' edges", () => {
  const noisy = friendlyError("ngspice failed (exit code 1)", 'doAnalyses: TRAN:  Timestep too small; time = 1.5e-07, timestep = 6.25e-24: trouble with node "v.xpex.vpnrg_mb1#branch"');
  assert.match(noisy.hint, /Noise scale/);
  assert.match(friendlyError("", 'Timestep too small; trouble with node "xpex.pnia_mp4"').hint, /Noise scale/);
  assert.match(friendlyError("", 'Timestep too small; trouble with node "pnibr_q1"').hint, /Noise scale/, "a bipolar's base resistance noise");
  assert.match(friendlyError("", 'Timestep too small; trouble with node "v.xpex.vpnwc_q1#branch"').hint, /Noise scale/);
  assert.match(friendlyError("", 'Timestep too small; trouble with node "pnp_out"').hint, /rise and fall/);
});
