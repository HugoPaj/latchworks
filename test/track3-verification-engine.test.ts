// Track 3 with the real simulator on every bundled PDK: the optimizer sizes a real inverter,
// sensitivity and per-device noise come out of ngspice runs of a common-source amplifier,
// and the SOA linter catches a real gate-oxide overstress in the DC point and the transient.
//
// Select PDKs with LATCHWORKS_PDKS=sky130,gf180mcu (default: the three bundled packages).

import assert from "node:assert/strict";
import { test } from "node:test";
import { lintInputFromPlots, runAnalogLint } from "../core/analog-lint.ts";
import { buildNetlist, type Circuit, type Instance } from "../core/netlist.ts";
import { runNetlist, simulate } from "../core/ngspice.ts";
import { optimizeWithNgspice, plotVector, type OptParam, type PlotLike } from "../core/optimizer.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { findDevice } from "../core/pdk.ts";
import { analyzeDeviceNoise, buildTornadoRows, estimateDeviceNoise, runMismatchContribution, runSensitivity } from "../core/sensitivity.ts";
import { opPlan, readOp } from "../core/oppoint.ts";

const ids = process.env.LATCHWORKS_PDKS ? process.env.LATCHWORKS_PDKS.split(",") : ["sky130", "gf180mcu", "ihp-sg13g2"];

const src = (id: string, p: string, dc: number, extra: Partial<Extract<Instance, { source: "voltage" | "current" }>> = {}): Instance => ({ id, source: "voltage", conn: { p, n: "0" }, dc, ...extra });
const circuitOf = (instances: Instance[], analyses: Circuit["analyses"]): Circuit => ({ format: "latchworks.circuit/0", name: "track3", ground: "0", instances, analyses });
const first = (plot: PlotLike, name: string) => {
  const v = plotVector(plot, name);
  assert.ok(v, `${plot.name} has ${name}`);
  return v[0];
};

function sizes(pdk: LoadedPdk) {
  const n = findDevice(pdk, "nmos");
  const p = findDevice(pdk, "pmos");
  const vdd = pdk.supplies[n.supply].nominal;
  const wMin = Math.max(p.params.w.min ?? 0.15, n.params.w.min ?? 0.15);
  const lMin = Math.max(n.params.l.min ?? n.params.l.default, p.params.l.min ?? p.params.l.default);
  return { n, p, vdd, wMin, lMin };
}

for (const id of ids) {
  const pdk = loadPdk(id);

  test(`optimizer sizes a real ${id} inverter's PMOS width to centre its switching threshold`, async () => {
    const { n, p, vdd, wMin, lMin } = sizes(pdk);
    const vm = vdd / 2;
    const wn = Math.max(1, wMin);
    const params: OptParam[] = [{ name: "wp", min: wMin, max: 30 * wn, initial: wn, scale: "log", step: 0.01, kind: "deviceParam", partRef: "MP", paramKey: "w" }];
    // At vin = VDD/2 a centred inverter's output is also VDD/2.
    const build = (v: Record<string, number>): Circuit =>
      circuitOf(
        [
          src("VDD", "vdd", vdd),
          src("VIN", "in", vm),
          { id: "MN", device: n.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: wn, l: lMin } },
          { id: "MP", device: p.id, conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: { w: v.wp, l: lMin } },
        ],
        [{ type: "op" }],
      );
    const result = await optimizeWithNgspice({
      pdk,
      circuit: build,
      measure: (plots) => ({ verr: first(plots[0], "v(out)") - vm }),
      params,
      constraints: [{ name: "verr", min: -0.02 * vdd, max: 0.02 * vdd }],
      objective: { kind: "max-margin" },
      opts: { method: "hybrid", maxEvals: 30, seed: 5 },
    });
    const e0 = Math.abs(result.initial.metrics.verr!);
    const e1 = Math.abs(result.best.metrics.verr!);
    assert.ok(e0 > 0.02 * vdd, `${id}: an equal-width inverter is off-centre (${e0.toFixed(3)} V)`);
    assert.ok(result.best.feasible, `${id}: ${result.message}`);
    assert.ok(e1 < e0 / 4, `${id}: error ${e0.toFixed(3)} V -> ${e1.toFixed(4)} V`);
    assert.ok(result.best.values.wp > wn, `${id}: the PMOS gets wider (${result.best.values.wp} µm)`);
    assert.ok(result.evaluations <= 30);
    // Values stay on the 0.01 µm grid the optimizer was given.
    const steps = (result.best.values.wp - wMin) / 0.01;
    assert.ok(Math.abs(steps - Math.round(steps)) < 1e-6, `${result.best.values.wp} on grid`);
  });

  /** A resistor-loaded common-source amplifier biased so its output sits at mid-supply. */
  function csAmp(): { instances: (w: number, rl: number, vin: number) => Instance[]; vin: number; w: number; rl: number; vdd: number } {
    const { n, vdd, wMin, lMin } = sizes(pdk);
    const w = Math.max(2, wMin);
    const l = Math.max(lMin, 0.5);
    const rl = 20e3;
    const instances = (wv: number, rlv: number, vin: number): Instance[] => [
      src("VDD", "vdd", vdd),
      src("VIN", "in", vin, { ac: { mag: 1 } }),
      { id: "M1", device: n.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w: wv, l } },
      { id: "RL", passive: "r", conn: { p: "vdd", n: "out" }, value: rlv },
    ];
    // Bias: the input at which the output crosses VDD/2, from one DC sweep.
    const sweep = simulate(circuitOf(instances(w, rl, 0), [{ type: "dc", source: "VIN", start: 0, stop: vdd, step: vdd / 400 }]), pdk).plots[0];
    const x = sweep.data[0];
    const y = plotVector(sweep, "v(out)")!;
    let vin = vdd / 2;
    for (let i = 1; i < x.length; i++) {
      if (y[i - 1] >= vdd / 2 && y[i] < vdd / 2) {
        vin = x[i - 1] + ((y[i - 1] - vdd / 2) * (x[i] - x[i - 1])) / (y[i - 1] - y[i]);
        break;
      }
    }
    return { instances, vin, w, rl, vdd };
  }

  test(`real ngspice sensitivity tornado of a ${id} common-source amplifier`, async () => {
    const amp = csAmp();
    const r = await runSensitivity(
      [
        { name: "w", nominal: amp.w },
        { name: "rl", nominal: amp.rl },
        { name: "vin", nominal: amp.vin, deltaPct: 1 },
      ],
      (v) => {
        const res = simulate(circuitOf(amp.instances(v.w, v.rl, v.vin), [{ type: "op" }, { type: "ac", scale: "dec", points: 1, start: 1e3, stop: 1e4 }]), pdk);
        const op = res.plots.find((p) => /operating point/i.test(p.name))!;
        const ac = res.plots.find((p) => /ac analysis/i.test(p.name))!;
        const i = (ac.variables ?? []).findIndex((x) => x.name.toLowerCase() === "v(out)");
        const gain = Math.hypot(ac.data[i][0], ac.imag![i][0]);
        return { gain, vout: first(op, "v(out)") };
      },
      { deltaPct: 5 },
    );
    assert.equal(r.evaluations, 7);
    const nominalGain = r.nominal.gain!;
    assert.ok(nominalGain > 1.5, `${id}: amplifies (${nominalGain.toFixed(2)} V/V)`);
    const byParam = Object.fromEntries(r.entries.gain.map((e) => [e.param, e]));
    assert.ok(byParam.rl.normalizedSensitivity! > 0, `${id}: more load resistance, more gain (${byParam.rl.normalizedSensitivity})`);
    assert.ok(byParam.w.normalizedSensitivity! > 0, `${id}: wider device, more gm`);
    // The output voltage falls with every one of them (the device pulls harder).
    for (const e of r.entries.vout) assert.ok(e.derivative! < 0, `${id}: dvout/d${e.param} = ${e.derivative}`);
    // A 1 % input step moves the biased output more than a 5 % width step: the tornado says so.
    const rows = buildTornadoRows(r, "vout");
    for (let k = 1; k < rows.length; k++) assert.ok(Math.abs(rows[k - 1].span!) >= Math.abs(rows[k].span!));
    assert.equal(rows[0].relative, 1);
  });

  test(`real ngspice mismatch contributions of a ${id} common-source amplifier: a Vth shift acts like an input step`, async () => {
    const amp = csAmp();
    const vout = (c: Circuit) => first(simulate(c, pdk).plots[0], "v(out)");
    const circuit = circuitOf(amp.instances(amp.w, amp.rl, amp.vin), [{ type: "op" }]);
    const res = await runMismatchContribution(circuit, pdk, (c) => ({ vout: vout(c) }));
    assert.equal(res.devices.length, 1);
    const row = res.contributions.vout[0];
    assert.equal(row.id, "M1");
    assert.equal(row.share, 1);
    // A higher threshold on the input device is the same as a lower input voltage.
    const dv = row.sigmaVth;
    const slope = (vout(circuitOf(amp.instances(amp.w, amp.rl, amp.vin + dv), [{ type: "op" }])) - vout(circuitOf(amp.instances(amp.w, amp.rl, amp.vin - dv), [{ type: "op" }]))) / (2 * dv);
    assert.ok(slope < -1, `${id}: the stage inverts and amplifies (${slope.toFixed(2)} V/V)`);
    assert.ok(Math.abs(row.derivative! + slope) < 0.02 * Math.abs(slope), `${id}: dVout/dVth ${row.derivative} vs -dVout/dVin ${-slope}`);
    assert.ok(Math.abs(res.total.vout! - Math.abs(slope) * dv) < 0.02 * Math.abs(slope) * dv);
  });

  test(`real ngspice per-device noise breakdown of a ${id} common-source amplifier`, async () => {
    const amp = csAmp();
    const circuit = circuitOf(amp.instances(amp.w, amp.rl, amp.vin), []);
    const wide = await analyzeDeviceNoise({ circuit, pdk, output: "out", input: "VIN", band: [10, 1e7], points: 10 });
    assert.equal(wide.source, "ngspice", `${id}: per-device vectors parsed`);
    const names = wide.devices.map((d) => d.device);
    assert.ok(names.includes("M1") && names.includes("RL"), `${id}: ${names.join(", ")}`);
    const share = wide.devices.reduce((a, d) => a + d.sharePct, 0);
    assert.ok(Math.abs(share - 100) < 1e-6, `${id}: shares sum to ${share}`);
    // The per-device parts add up to the simulator's own total.
    const sum = wide.devices.reduce((a, d) => a + d.totalV2, 0);
    assert.ok(Math.abs(sum / wide.totalV2 - 1) < 0.02, `${id}: Σ devices ${sum} vs total ${wide.totalV2}`);
    // A gain above ~1.5 makes the transistor the dominant contributor; R is pure thermal.
    assert.equal(wide.devices[0].device, "M1", `${id}: ${JSON.stringify(wide.devices.map((d) => [d.device, d.sharePct.toFixed(1)]))}`);
    const rl = wide.devices.find((d) => d.device === "RL")!;
    assert.equal(rl.kind, "resistor");
    assert.ok(rl.flickerV2 <= rl.thermalV2 * 1e-6, `${id}: an ideal resistor has no 1/f noise`);
    assert.ok(rl.thermalV2 > 0);
    assert.ok(wide.inputReferredRms! > 0 && wide.inputReferredRms! < wide.totalRms, `${id}: input-referred below output (gain > 1)`);
    // At low frequency the transistor's 1/f noise dominates its white noise.
    const low = await analyzeDeviceNoise({ circuit, pdk, output: "out", input: "VIN", band: [1, 100], points: 10 });
    const m1 = low.devices.find((d) => d.device === "M1")!;
    assert.ok(m1.flickerV2 > m1.thermalV2, `${id}: 1/f ${m1.flickerV2} vs white ${m1.thermalV2} below 100 Hz`);
    // The physical estimate built from the real operating point agrees on the dominant device.
    const opRun = simulate(circuitOf(amp.instances(amp.w, amp.rl, amp.vin), [{ type: "op" }]), pdk).plots[0];
    const names2 = (opRun.variables ?? []).map((v) => v.name.toLowerCase());
    const op = readOp(opPlan(circuit, pdk).entries, (v) => {
      const i = names2.indexOf(v.toLowerCase());
      return i < 0 ? undefined : opRun.data[i][0];
    });
    const est = estimateDeviceNoise({ circuit, pdk, op, band: [1e5, 1e7] });
    assert.equal(est.devices[0].device, "M1", `${id}: estimate ${JSON.stringify(est.devices.map((d) => [d.device, d.sharePct.toFixed(1)]))}`);
  });

  test(`real ngspice DC + transient overvoltage on ${id} is caught by the SOA linter`, () => {
    const { n, p, vdd, wMin, lMin } = sizes(pdk);
    const lim = n.ratings.vgsMax!;
    const w = Math.max(1, wMin);
    // An inverter whose input rings to 1.3× the oxide rating, and a device biased 1.2× over it.
    const spike = 1.3 * lim;
    const instances: Instance[] = [
      src("VDD", "vdd", vdd),
      { id: "VIN", source: "voltage", conn: { p: "in", n: "0" }, pwl: [[0, 0], [1e-9, 0], [1.1e-9, spike], [1.3e-9, vdd], [3e-9, vdd]] },
      src("VG", "g3", 1.2 * lim),
      { id: "MN", device: n.id, conn: { d: "out", g: "in", s: "0", b: "0" }, params: { w, l: lMin } },
      { id: "MP", device: p.id, conn: { d: "out", g: "in", s: "vdd", b: "vdd" }, params: { w: 2 * w, l: lMin } },
      { id: "M3", device: n.id, conn: { d: "vdd", g: "g3", s: "0", b: "0" }, params: { w, l: lMin } },
    ];
    const circuit = circuitOf(instances, [{ type: "op" }, { type: "tran", step: 5e-12, stop: 3e-9 }]);
    const plots = runNetlist(buildNetlist(circuit, pdk), pdk).plots;
    const input = lintInputFromPlots(circuit, pdk, plots);
    assert.ok(input.netVoltages && Math.abs(input.netVoltages.g3 - 1.2 * lim) < 1e-6, `${id}: DC net voltages read`);
    assert.ok(input.transient && input.transient.nets.in, `${id}: transient waveforms read`);
    const report = runAnalogLint({ circuit, pdk, ...input });
    const dc = report.findings.find((f) => f.rule === "soa-dc-vgs" && f.device === "M3");
    assert.ok(dc, `${id}: ${report.findings.map((f) => f.id).join(", ")}`);
    assert.equal(dc!.severity, "error");
    assert.equal(dc!.limit, lim);
    const tr = report.findings.find((f) => f.rule === "soa-tran-vgs" && f.device === "MN");
    assert.ok(tr, `${id}: transient overstress on MN`);
    assert.equal(tr!.severity, "error");
    assert.ok(tr!.value! > 1.2 * lim && tr!.value! <= spike + 1e-6, `${id}: peak ${tr!.value}`);
    // The PMOS sees the spike gate-to-source too (|VGS| = spike - vdd is under its rating), but
    // gate-to-drain at the overshoot is checked against its own limit.
    assert.ok(report.checked.dc && report.checked.transient);
    // Inside the rating: nothing to report on the inverter.
    const calm = circuitOf(
      instances.filter((x) => x.id !== "VG" && x.id !== "M3").map((x) => (x.id === "VIN" ? { id: "VIN", source: "voltage", conn: { p: "in", n: "0" }, pwl: [[0, 0], [1e-9, 0], [1.1e-9, vdd], [3e-9, vdd]] } : x)) as Instance[],
      [{ type: "op" }, { type: "tran", step: 5e-12, stop: 3e-9 }],
    );
    const calmReport = runAnalogLint({ circuit: calm, pdk, ...lintInputFromPlots(calm, pdk, runNetlist(buildNetlist(calm, pdk), pdk).plots) });
    assert.equal(calmReport.findings.filter((f) => f.category === "soa").length, 0, `${id}: ${calmReport.findings.map((f) => f.message).join(" | ")}`);
  });
}
