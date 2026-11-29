// Speed guard. Budgets are many times what a desktop machine needs (`npm run bench` and
// `npm run bench:editor` print the real numbers), so this only fails when something has become slow in kind, not in degree: an editor
// operation that no longer scales with the size of the drawing, or a simulation that no
// longer scales with the number of transistors.
//
// Also proves that saving only the top-level nets does not change a single value.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildNetlist, type Circuit } from "../core/netlist.ts";
import { runNetlist } from "../core/ngspice.ts";
import { listPdkIds, loadPdk, modelsDir } from "../core/pdk-node.ts";
import { editorTimes } from "../tools/bench-editor.ts";
import { inverterChain } from "../tools/scale-circuits.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : listPdkIds();

/** Milliseconds allowed at 1 000 parts; measured values are 0.1 to 20 ms. */
const EDITOR_BUDGET: Record<string, number> = {
  connectivity: 250,
  checks: 100,
  junctions: 100,
  "netlist (cell to SPICE text)": 400,
  "save (to files)": 100,
  "load (from files)": 100,
  "add a part": 50,
  "add a wire": 50,
  "move 40 parts": 100,
  "delete 40 parts": 50,
};

test("editor operations stay fast on a 1 000-part sheet", () => {
  const small = editorTimes(1000);
  assert.ok(small.parts >= 1000, "the generated sheet has at least 1 000 parts");
  for (const [name, limit] of Object.entries(EDITOR_BUDGET)) {
    assert.ok(small.ms[name] <= limit, `${name}: ${small.ms[name].toFixed(1)} ms is over the ${limit} ms budget at ${small.parts} parts`);
  }
});

test("editor operations grow with the size of the sheet, not with its square", () => {
  // Four times the parts may cost at most twelve times as long (plus a floor for timer noise).
  // Each size is timed three times and the fastest run kept, so a GC pause or a busy CI
  // runner does not read as a change in complexity.
  const best = (parts: number) => {
    const runs = [editorTimes(parts), editorTimes(parts), editorTimes(parts)];
    const ms: Record<string, number> = {};
    for (const name of Object.keys(runs[0].ms)) ms[name] = Math.min(...runs.map((r) => r.ms[name]));
    return { parts: runs[0].parts, ms };
  };
  const a = best(1000);
  const b = best(4000);
  for (const name of ["connectivity", "junctions", "checks", "netlist (cell to SPICE text)"]) {
    assert.ok(b.ms[name] <= Math.max(12 * a.ms[name], 150), `${name}: ${a.ms[name].toFixed(1)} ms at ${a.parts} parts but ${b.ms[name].toFixed(1)} ms at ${b.parts}`);
  }
});

for (const id of ids) {
  test(`a 1 000-transistor transient finishes in good time on ${id}`, () => {
    const pdk = loadPdk(id);
    const netlist = buildNetlist(inverterChain(500), pdk, { modelsDir: modelsDir(pdk) });
    const r = runNetlist(netlist, pdk);
    const plot = r.plots.find((p) => p.variables[0].name === "time")!;
    // 3 s (SKY130), 1.5 s (GF180MCU) and 8 s (IHP) on a 2020 desktop.
    assert.ok(r.seconds <= 90, `${id}: took ${r.seconds.toFixed(1)} s`);
    // The input, 500 chain nets and the supply; two source currents; time. Nothing from inside the device models.
    assert.equal(plot.variables.length, 505, `${id}: only top-level nets and source currents are saved`);
    // The circuit really ran: the end of the last chain switched.
    const last = plot.data[plot.variables.findIndex((v) => v.name === "v(c49_10)")];
    const vdd = pdk.supplies[pdk.defaultSupply].nominal;
    assert.ok(Math.max(...last) > 0.9 * vdd && Math.min(...last) < 0.1 * vdd, `${id}: the end of the chain swings rail to rail`);
  });

  test(`saving only the nets changes no value on ${id}`, () => {
    const pdk = loadPdk(id);
    const circuit = JSON.parse(readFileSync(join(resolve(import.meta.dirname, ".."), "examples", "nand2.circuit.json"), "utf8")) as Circuit;
    const run = (save: "nets" | "all") => runNetlist(buildNetlist(circuit, pdk, { modelsDir: modelsDir(pdk), save }), pdk).plots[0];
    const all = run("all");
    const nets = run("nets");
    assert.ok(nets.variables.length <= all.variables.length);
    assert.equal(nets.points, all.points, "the same time points");
    for (const [i, v] of nets.variables.entries()) {
      const j = all.variables.findIndex((x) => x.name === v.name);
      assert.ok(j >= 0, `${v.name} is also in the full result`);
      assert.deepEqual(nets.data[i], all.data[j], `${v.name} is identical, bit for bit`);
    }
    for (const name of ["time", "v(a)", "v(b)", "v(y)"]) assert.ok(nets.variables.some((v) => v.name === name), `${name} is saved`);
  });
}
