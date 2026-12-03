// Engine checks for Section 4 fixes: RF port as AC / noise input, and SKY130 native W/L size pairs
// against the real ngspice models.

import assert from "node:assert/strict";
import { test } from "node:test";
import { sizePairProblem } from "../core/device-offer.ts";
import type { Circuit } from "../core/netlist.ts";
import { simulate, SimulationError } from "../core/ngspice.ts";
import { loadPdk } from "../core/pdk-node.ts";

const sky = loadPdk("sky130");

test("an RF port drives .ac and is the .noise input in ngspice", () => {
  const circuit: Circuit = {
    format: "latchworks.circuit/0",
    name: "port_ac",
    ground: "0",
    instances: [
      { id: "P1", port: 1, z0: 50, conn: { p: "in", n: "0" }, dc: 0, ac: { mag: 1, phase: 0 } },
      { id: "R1", passive: "r", conn: { p: "in", n: "out" }, value: 1000 },
      { id: "R2", passive: "r", conn: { p: "out", n: "0" }, value: 10000 },
    ] as Circuit["instances"],
    analyses: [
      { type: "ac", scale: "dec", points: 5, start: 1e3, stop: 1e6 },
      { type: "noise", output: "out", input: "P1", scale: "dec", points: 5, start: 1e3, stop: 1e6 },
    ],
  };
  const r = simulate(circuit, sky, { corner: "tt" });
  const ac = r.plots.find((p) => /ac/i.test(p.name));
  assert.ok(ac, "an AC plot");
  const col = (name: string) => ac.variables.findIndex((v) => v.name.toLowerCase() === name);
  const vin = Math.hypot(ac.data[col("v(in)")][0], ac.imag?.[col("v(in)")]?.[0] ?? 0);
  const vout = Math.hypot(ac.data[col("v(out)")][0], ac.imag?.[col("v(out)")]?.[0] ?? 0);
  // 1 V behind 50 Ω into 11 kΩ, then the 1k/10k divider.
  assert.ok(Math.abs(vin - 11000 / 11050) < 1e-4, `v(in) = ${vin}`);
  assert.ok(Math.abs(vout - (11000 / 11050) * (10 / 11)) < 1e-4, `v(out) = ${vout}`);
  const noise = r.plots.find((p) => /noise spectral/i.test(p.name));
  assert.ok(noise && noise.variables.some((v) => v.name === "inoise_spectrum"), "the noise referred to the port");
});

test("size pairs match the models: every listed pair simulates in ngspice and an unlisted one does not", () => {
  const run = (device: string, w: number, l: number) => {
    const circuit: Circuit = {
      format: "latchworks.circuit/0",
      name: "pair",
      ground: "0",
      instances: [
        { id: "VD", source: "voltage", conn: { p: "d", n: "0" }, dc: 1 },
        { id: "M1", device, conn: { d: "d", g: "d", s: "0", b: "0" }, params: { w, l, m: 1 } },
      ] as Circuit["instances"],
      analyses: [{ type: "op" }],
    };
    return simulate(circuit, sky, { corner: "tt" });
  };
  for (const dev of sky.devices.filter((d) => d.sizePairs)) {
    for (const [w, l] of dev.sizePairs!.pairs) assert.doesNotThrow(() => run(dev.id, w, l), `${dev.id} W ${w} L ${l}`);
  }
  // An unlisted pair of offered values: the models have no bin for it.
  assert.ok(sizePairProblem(sky, "nfet_03v3_nvt", { w: 10, l: 0.8 }));
  assert.throws(
    () => run("nfet_03v3_nvt", 10, 0.8),
    (e: unknown) => e instanceof SimulationError && /could not find a valid modelname/i.test(e.log),
  );
});
