// Xyce on a real Xyce, beyond harmonic balance (test/xyce-hb-engine.test.ts): the operating point,
// AC, transient, DC sweep and noise Latchworks asks of any engine, read back under ngspice's names.
// - an RC with a subcircuit: the operating point beside an AC sweep (Xyce runs one analysis per
//   netlist), |H| = 1/√2 at the corner, the step's time constant, a DC sweep and √(4kTR) noise;
// - SKY130's starter templates through `cli sim --engine xyce`, every spec near ngspice's (Xyce runs
//   SKY130's BSIM4 4.5 cards as 4.6.1 and lacks some of its PNP's temperature parameters, which the
//   run says);
// - GF180MCU and IHP SG13G2, whose model files Xyce 7.9 cannot read, refused with the reason.
// Skipped when no Xyce is found (LATCHWORKS_XYCE, the Xyce add-on, PATH) unless
// LATCHWORKS_XYCE_REQUIRED=1.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadPdk } from "../core/pdk-node.ts";
import { SIMULATORS, type Plot } from "../core/simulators.ts";
import { STARTER_TEMPLATES, templateProject } from "../core/model/templates.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const required = process.env.LATCHWORKS_XYCE_REQUIRED === "1";
const found = await SIMULATORS.xyce.detect();
if (!found.available && required) throw new Error(`LATCHWORKS_XYCE_REQUIRED=1 but no Xyce was found: ${found.install}`);
const skip = found.available ? false : "Xyce is not installed (set LATCHWORKS_XYCE, install the Xyce add-on, or put Xyce on PATH)";
const sky = loadPdk("sky130");
const dir = mkdtempSync(join(tmpdir(), "latchworks-xyce-engine-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const RC = "* rc\nV1 in 0 dc 1 ac 1 pulse(1 0 1e-6 1e-12 1e-12 1 2)\nR1 in out 1000\nC1 out 0 1e-9\nXd a b div\n.subckt div a b\nR1 a mid 1k\nR2 mid b 1k\n.ends\nVa a 0 dc 2\nRb b 0 2k\n";
async function run(analyses: string): Promise<Plot[]> {
  const r = await SIMULATORS.xyce.run(`${RC}${analyses}\n.end\n`, sky, { timeout: 600 });
  assert.ok(r.ok, r.ok ? "" : `${r.message}\n${r.log}\n${r.netlist}`);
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
const near = (got: number, want: number, rel: number, what: string) => assert.ok(Math.abs(got - want) <= rel * Math.abs(want), `${what}: ${got} against ${want} (±${rel * 100} %)`);

test("an RC on Xyce: the operating point beside AC, the corner, the step, a DC sweep and its noise, under ngspice's names", { skip }, async () => {
  const r = 1e3;
  const c = 1e-9;
  const fc = 1 / (2 * Math.PI * r * c);
  const plots = await run(".op\n.ac dec 50 1 1e9");
  const op = plotOf(plots, "Operating Point");
  near(op.data[col(op, "v(out)")][0], 1, 1e-6, "v(out)");
  near(op.data[col(op, "v(xd.mid)")][0], 1.5, 1e-6, "a node inside the subcircuit");
  near(-op.data[col(op, "i(va)")][0], 2 / 4000, 1e-6, "the source's current");
  const ac = plotOf(plots, "AC Analysis");
  const k = col(ac, "v(out)");
  const f = ac.data[0];
  const i = f.findIndex((x) => x >= fc);
  const mag = (j: number) => Math.hypot(ac.data[k][j], ac.imag![k][j]);
  near(mag(i - 1) + ((fc - f[i - 1]) / (f[i] - f[i - 1])) * (mag(i) - mag(i - 1)), Math.SQRT1_2, 0.01, "|H| at the corner");

  const tran = plotOf(await run(".tran 1e-8 1e-5"), "Transient Analysis");
  const t = tran.data[0];
  const y = tran.data[col(tran, "v(out)")];
  const at = t.findIndex((x) => x >= 1e-6 + r * c);
  near(y[at - 1] + ((1e-6 + r * c - t[at - 1]) / (t[at] - t[at - 1])) * (y[at] - y[at - 1]), Math.exp(-1), 0.01, "the step down after one time constant");

  const dc = plotOf(await run(".dc Va 0 2 1"), "DC transfer characteristic");
  assert.equal(dc.variables[0].name, "v(v-sweep)");
  assert.deepEqual([...dc.data[col(dc, "v(b)")]].map((v) => Math.round(v * 1e9) / 1e9), [0, 0.5, 1]);

  const noise = await run(".noise v(out) V1 dec 10 1 1e6");
  const nz = plotOf(noise, "Noise Spectral Density Curves");
  near(nz.data[col(nz, "onoise_spectrum")][0], Math.sqrt(4 * 1.380649e-23 * 300.15 * r), 0.01, "the resistor's noise at 1 Hz, in V/√Hz");
  const totals = plotOf(noise, "Integrated Noise");
  assert.ok(totals.data[col(totals, "v(onoise_total)")][0] > 0);
});

// Specs ngspice measures that Xyce cannot: the LNA's noise figure (Xyce's .lin has no noise).
const NOT_ON_XYCE: Record<string, string[]> = { rf_lna: ["NF at 2.4 GHz"] };
// How far apart the engines may be: oscillators and the mixer by their time steps, the PA's match by
// BSIM4 4.6.1 against the cards' 4.5, the bandgap's drift not at all (Xyce's PNP lacks its temperature
// parameters, which the run says).
const TOLERANCE: Record<string, number> = { ring_vco: 0.03, rf_lc_vco: 0.03, rf_mixer: 0.04, rf_pa: 0.06, bandgap: 0.02 };

test("sky130: starter templates on Xyce measure what ngspice measures", { skip }, async () => {
  for (const id of STARTER_TEMPLATES.map((t) => t.id)) {
    const folder = join(dir, `sky130-${id}`);
    writeProjectDir(folder, templateProject(id, sky));
    const sim = async (engine: string) => {
      const r = await runCli(["sim", folder, "--json", "--engine", engine]);
      assert.equal(r.code, 0, `${id} on ${engine}: ${r.stdout}${r.stderr}`);
      return JSON.parse(r.stdout).cells[0] as { measurements: Record<string, { name: string; unit?: string; value: number | null }>; warnings?: string[] };
    };
    const [ng, xy] = [await sim("ngspice"), await sim("xyce")];
    assert.ok(Object.values(ng.measurements).some((m) => m.value !== null), `${id}: ngspice measured nothing`);
    for (const [key, m] of Object.entries(ng.measurements)) {
      if (m.value === null || NOT_ON_XYCE[id]?.includes(m.name)) continue;
      if (id === "bandgap" && /drift/i.test(m.name)) {
        assert.ok(xy.warnings?.some((w) => /Xyce ignored model parameters .*pnp.*tnf/i.test(w)), `the bandgap's PNP parameters Xyce ignores are said: ${xy.warnings}`);
        continue;
      }
      const v = xy.measurements[key]?.value;
      assert.ok(typeof v === "number", `${id} ${m.name}: not measured on Xyce`);
      const abs = m.unit === "V" ? 0.01 : 1e-3;
      assert.ok(Math.abs(v - m.value) <= (TOLERANCE[id] ?? 0.01) * Math.abs(m.value) + abs, `${id} ${m.name}: Xyce ${v}, ngspice ${m.value}`);
    }
  }
});

test("GF180MCU and IHP SG13G2, whose model files Xyce cannot read, are refused with the reason", { skip }, async () => {
  for (const [pdkId, why] of [["gf180mcu", /unbraced l=l and w=w/], ["ihp-sg13g2", /PSP 103 models loaded as OSDI/]] as const) {
    const folder = join(dir, `${pdkId}-miller`);
    writeProjectDir(folder, templateProject("miller_opamp", loadPdk(pdkId)));
    const r = await runCli(["sim", folder, "--engine", "xyce"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout + r.stderr, why);
  }
});
