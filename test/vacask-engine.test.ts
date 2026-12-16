// VACASK on a real VACASK: the deck Latchworks writes (core/simulator-vacask.ts) runs, and its
// results read back under ngspice's names to the figures circuit theory gives and to ngspice's.
// - an RC: its operating point, |H| = 1/√2 at the corner, the step response's time constant and
//   the kT/C noise, each from VACASK's own analyses;
// - what VACASK 0.3.4's ngspice reader gets wrong and the adapter works round: a PWL supply ramp,
//   an RF port's Z0 and a frequency past 2^31, a behavioural source written with spaces, .ic;
// - starter templates on SKY130 and GF180MCU through `cli sim --engine vacask`, every spec within
//   a few per cent of ngspice's;
// - IHP SG13G2, whose model cards VACASK cannot read, refused with the reason.
// Skipped when no VACASK is found (LATCHWORKS_VACASK or PATH) unless LATCHWORKS_VACASK_REQUIRED=1.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { SIMULATORS, type Plot } from "../core/simulators.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const required = process.env.LATCHWORKS_VACASK_REQUIRED === "1";
const found = await SIMULATORS.vacask.detect();
if (!found.available && required) throw new Error(`LATCHWORKS_VACASK_REQUIRED=1 but no VACASK was found: ${found.install}`);
const skip = found.available ? false : "VACASK is not installed (set LATCHWORKS_VACASK, or put vacask on PATH)";
const sky = loadPdk("sky130");
const dir = mkdtempSync(join(tmpdir(), "latchworks-vacask-engine-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function run(netlist: string): Promise<Plot[]> {
  const r = await SIMULATORS.vacask.run(netlist, sky, { timeout: 600 });
  assert.ok(r.ok, r.ok ? "" : `${r.message}\n${r.log}\n${r.netlist}`);
  assert.deepEqual(r.warnings, [], "nothing left out");
  return r.plots;
}
const plotOf = (plots: Plot[], name: string) => {
  const p = plots.find((q) => q.name === name);
  assert.ok(p, `no ${name} plot: ${plots.map((q) => q.name).join(", ")}`);
  return p;
};
const col = (p: Plot, name: string) => {
  const k = p.variables.findIndex((v) => v.name === name);
  assert.ok(k >= 0, `${name} is not in ${p.name}: ${p.variables.map((v) => v.name).join(", ")}`);
  return k;
};
const at = (p: Plot, name: string, x: number) => {
  const t = p.data[0];
  const y = p.data[col(p, name)];
  let i = 1;
  while (i < t.length - 1 && t[i] < x) i++;
  return y[i - 1] + ((x - t[i - 1]) / (t[i] - t[i - 1])) * (y[i] - y[i - 1]);
};
const near = (got: number, want: number, rel: number, what: string) => assert.ok(Math.abs(got - want) <= rel * Math.abs(want), `${what}: ${got} against ${want} (±${rel * 100} %)`);

test("an RC on VACASK: operating point, the AC corner, the step's time constant and kT/C noise, under ngspice's names", { skip }, async () => {
  const r = 1e3;
  const c = 1e-9;
  const fc = 1 / (2 * Math.PI * r * c);
  const plots = await run(`* rc\nV1 in 0 dc 1 ac 1 pulse(1 0 1e-6 1e-12 1e-12 1 2)\nR1 in out ${r}\nC1 out 0 ${c}\n.op\n.ac dec 50 1 1e9\n.tran 1e-8 1e-5\n.noise v(out) V1 dec 50 1 1e13\n.end\n`);
  const op = plotOf(plots, "Operating Point");
  near(op.data[col(op, "v(out)")][0], 1, 1e-6, "v(out) at the operating point");
  near(op.data[col(op, "i(v1)")][0] + 1, 1, 1e-6, "no DC current through the capacitor");
  const ac = plotOf(plots, "AC Analysis");
  const k = col(ac, "v(out)");
  const f = ac.data[0];
  const i = f.findIndex((x) => x >= fc);
  const mag = (j: number) => Math.hypot(ac.data[k][j], ac.imag![k][j]);
  const m = mag(i - 1) + ((fc - f[i - 1]) / (f[i] - f[i - 1])) * (mag(i) - mag(i - 1));
  near(m, Math.SQRT1_2, 0.01, "|H| at the corner");
  const tran = plotOf(plots, "Transient Analysis");
  near(at(tran, "v(out)", 1e-6 + r * c), Math.exp(-1), 0.01, "the step down after one time constant");
  const totals = plotOf(plots, "Integrated Noise");
  near(totals.data[col(totals, "v(onoise_total)")][0], Math.sqrt((1.380649e-23 * 300.15) / c), 0.02, "the output noise, √(kT/C)");
  const nz = plotOf(plots, "Noise Spectral Density Curves");
  near(nz.data[col(nz, "onoise_spectrum")][0], Math.sqrt(4 * 1.380649e-23 * 300.15 * r), 0.01, "the resistor's white noise at 1 Hz");
});

test("what VACASK's ngspice reader gets wrong is worked round: a PWL ramp, an RF port at 2.4 GHz behind its Z0, a spaced behavioural source, .ic", { skip }, async () => {
  const plots = await run(
    [
      "* reader",
      "Vsupply_core vdd 0 dc 1.8 pwl(0 0 1e-9 1.8)",
      "Rl vdd 0 1000",
      "VP1 rf 0 dc 0 portnum 1 z0 50 sin(0 1 2400000000 0 0 0)",
      "Rt rf 0 50",
      "Bh half 0 V = 0.5 * v(vdd)",
      "Rh half 0 1000",
      "Ck cap 0 1e-12",
      "Rk cap 0 1e6",
      ".ic v(cap)=0.7",
      ".tran 1e-12 4e-9",
      ".end",
    ].join("\n"),
  );
  const t = plotOf(plots, "Transient Analysis");
  near(at(t, "v(vdd)", 0.5e-9), 0.9, 0.01, "the supply half way up its ramp");
  near(at(t, "v(vdd)", 3e-9), 1.8, 0.001, "the supply after its ramp");
  near(at(t, "v(half)", 3e-9), 0.9, 0.001, "the behavioural source");
  // The port's 1 V sine into 50 Ω behind its own 50 Ω: half, at 2.4 GHz (a quarter period is 104 ps).
  near(at(t, "v(rf)", 1 / 2.4e9 / 4), 0.5, 0.02, "the port's peak behind Z0");
  near(at(t, "v(cap)", 0), 0.7, 0.01, "the initial condition");
});

test("a DC sweep on VACASK reads back as ngspice's DC transfer characteristic", { skip }, async () => {
  const plots = await run("* divider\nV1 in 0 dc 0\nR1 in out 1000\nR2 out 0 3000\n.dc V1 0 2 0.5\n.end\n");
  const dc = plotOf(plots, "DC transfer characteristic");
  assert.deepEqual([...dc.data[0]], [0, 0.5, 1, 1.5, 2]);
  assert.deepEqual([...dc.data[col(dc, "v(out)")]].map((v) => Math.round(v * 1e6) / 1e6), [0, 0.375, 0.75, 1.125, 1.5]);
});

// Every starter but the two whose specs are S-parameters, which VACASK is not asked for.
const templates = STARTER_TEMPLATES.map((t) => t.id).filter((id) => id !== "rf_lna" && id !== "rf_pa");
for (const pdkId of ["sky130", "gf180mcu"]) {
  test(`${pdkId}: starter templates on VACASK measure what ngspice measures`, { skip }, async () => {
    const pdk = loadPdk(pdkId);
    for (const id of templates) {
      const folder = join(dir, `${pdkId}-${id}`);
      writeProjectDir(folder, templateProject(id, pdk));
      const sim = async (engine: string) => {
        const r = await runCli(["sim", folder, "--json", "--engine", engine]);
        assert.equal(r.code, 0, `${pdkId}/${id} on ${engine}: ${r.stdout}${r.stderr}`);
        return JSON.parse(r.stdout).cells[0].measurements as Record<string, { name: string; unit?: string; value: number | null }>;
      };
      const [ng, va] = [await sim("ngspice"), await sim("vacask")];
      assert.ok(Object.values(ng).some((m) => m.value !== null), `${pdkId}/${id}: ngspice measured nothing`);
      for (const [key, m] of Object.entries(ng)) {
        if (m.value === null) continue;
        const v = va[key]?.value;
        assert.ok(typeof v === "number", `${pdkId}/${id} ${m.name}: not measured on VACASK`);
        // Oscillators settle to a slightly different frequency with VACASK's time steps, and a
        // transient's extreme (a latch's undershoot below ground) moves by millivolts with them.
        const tol = /vco|mixer/.test(id) ? 0.02 : 0.01;
        const abs = m.unit === "V" ? 0.01 : 1e-3;
        assert.ok(Math.abs(v - m.value) <= tol * Math.abs(m.value) + abs, `${pdkId}/${id} ${m.name}: VACASK ${v}, ngspice ${m.value}`);
      }
    }
  });
}

test("IHP SG13G2's model cards are refused on VACASK with the reason, not run into an empty circuit", { skip }, async () => {
  const folder = join(dir, "ihp-miller");
  writeProjectDir(folder, templateProject("miller_opamp", loadPdk("ihp-sg13g2")));
  const r = await runCli(["sim", folder, "--engine", "vacask"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout + r.stderr, /cannot run on VACASK: VACASK 0\.3\.4 drops the \.if blocks/);
});
