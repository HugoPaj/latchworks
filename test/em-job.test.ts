// EM jobs (core/em-job.ts): the FastHenry job a layout makes, FastHenry's Zc.mat as it really
// writes it (test/fixtures/em: captured from FastHenry 3.0.1 built by
// tools/signoff-tools/build-fasthenry.sh), the network between the pins with the substrate
// capacitance, the report (L, R, Q, self-resonance, passivity, the sparam model), how a run that
// did not work is told, the bundled tool's tool.json, the Node runner with a stand-in program,
// and the CLI's `em` command running it. The real solver runs in test/em-correlation-engine.test.ts.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { spiralInductorCell, transformerBalunCell } from "../core/layout.ts";
import { parseFastHenryImpedance, parseFastHenryZ, zToS } from "../core/em-extract.ts";
import { stackupOf } from "../core/rf-stackup.ts";
import { openEmsProbeFiles, probeName, smoothMeshLines } from "../core/em-openems.ts";
import { admittanceToS, buildEmJob, drivenImpedance, EM_TOOL_INFO, emReportJson, readEmRun, sToZ, terminalAdmittance, type EmJob, type EmRun } from "../core/em-job.ts";
import { detectEmTools, emToolLaunch, runEmJob } from "../core/physical-tools.ts";
import { bundledTool } from "../core/signoff-tools.ts";
import { parseTouchstone } from "../core/touchstone.ts";
import { sparamModel } from "../core/model/sparam.ts";
import { loadPdk } from "../core/pdk-node.ts";
import { runCli, writeProjectDir } from "../tools/cli.ts";

const FIX = join(import.meta.dirname, "fixtures", "em");
const fixture = (name: string) => readFileSync(join(FIX, name), "utf8");
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  temps.push(d);
  return d;
};
const unixOnly = process.platform === "win32" ? "stand-in programs are shell scripts" : false;

/** A stand-in FastHenry: checks it got the deck, prints like FastHenry and writes the fixture as Zc.mat. */
function standIn(dir: string, zc: string, opts: { exit?: number; sleep?: number } = {}): string {
  const f = join(dir, "fasthenry");
  writeFileSync(f, `#!/bin/sh\ntest -f "$1" || { echo "no deck $1" >&2; exit 9; }\n${opts.sleep ? `sleep ${opts.sleep}\n` : ""}echo "All impedance matrices dumped to file Zc.mat"\ncp '${join(FIX, zc)}' Zc.mat\nexit ${opts.exit ?? 0}\n`);
  chmodSync(f, 0o755);
  return f;
}

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  const restore = () => {
    for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  };
  try {
    const r = fn();
    if (r instanceof Promise) return r.finally(restore) as T;
    restore();
    return r;
  } catch (e) {
    restore();
    throw e;
  }
}

// ---------- Zc.mat as FastHenry writes it ----------

test("parseFastHenryImpedance reads real Zc.mat files: the wire, a spiral and a 2-port balun with its rows out of order", () => {
  const wire = parseFastHenryImpedance(fixture("wire.Zc.mat"));
  assert.deepEqual(wire.freq, [1e6, 1e7, 1e8, 1e9]);
  assert.deepEqual(wire.ports, [{ name: "p1", from: "n1", to: "n2" }]);
  // R = l / (σ w t) = 1000 / (58·10·2) at low frequency, the skin effect above; L ≈ 1.12 nH (Grover).
  assert.ok(Math.abs(wire.z[0][0][0].re - 0.862069) < 1e-6);
  assert.ok(wire.z[3][0][0].re > wire.z[0][0][0].re);
  assert.ok(Math.abs(wire.z[3][0][0].im / (2 * Math.PI * 1e9) - 1.1215e-9) < 1e-12);

  const sp = parseFastHenryImpedance(fixture("ihp-spiral.Zc.mat"));
  assert.equal(sp.freq.length, 11);
  assert.ok(Math.abs(sp.freq[10] - 2e10) / 2e10 < 1e-3, "the sweep ends at fmax (ndec is written exact)");
  assert.equal(sp.ports[0].name, "p1");

  const bal = parseFastHenryImpedance(fixture("sky130-balun.Zc.mat"));
  assert.deepEqual(bal.ports.map((p) => p.name), ["p1", "p2"], "\"Row 2\" comes first in the file");
  assert.equal(bal.ports[0].from, "n1");
  for (const m of bal.z) {
    assert.equal(m.length, 2);
    assert.ok(Math.abs(m[0][1].im - m[1][0].im) / m[0][1].im < 1e-3, "reciprocal");
    assert.ok(m[0][1].im > 0 && m[0][1].im < m[0][0].im, "coupled, k < 1");
  }
  // The legacy reader still gives one S port per FastHenry port.
  assert.equal(parseFastHenryZ(fixture("sky130-balun.Zc.mat")).ports, 2);
});

test("parseFastHenryImpedance refuses what is not a usable impedance matrix, and says what to do", () => {
  assert.throws(() => parseFastHenryImpedance("nothing"), /No impedance matrix found/);
  assert.throws(() => parseFastHenryImpedance("ADMITTANCE matrix for frequency = 1e+09 2 x 1\n 1 +1j\n 1 +1j\n"), /admittance matrix.*Give every conductor a port/);
  assert.throws(() => parseFastHenryImpedance("Impedance matrix for frequency = 1e+09 2 x 2\n 1 +1j 2 +2j\n"), /cut short/);
  assert.throws(() => parseFastHenryImpedance("Impedance matrix for frequency = 1e+09 1 x 1\n nan +nanj\n"), /inf or nan.*degenerate/);
  const z = parseFastHenryImpedance("Impedance matrix for frequency = 1e9 2 x 2\n -1.5e-03   -2.5E+01j      0.1 +1e-05j\n 1 +2j 3 -4j\n").z[0];
  assert.deepEqual(z, [[{ re: -0.0015, im: -25 }, { re: 0.1, im: 1e-5 }], [{ re: 1, im: 2 }, { re: 3, im: -4 }]]);
});

// ---------- the job ----------

test("a FastHenry job is files, one step, Zc.mat back, its pins and their substrate capacitance (every PDK)", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 20, points: 21, job: "em-1" });
    assert.equal(job.runnable, true);
    assert.equal(job.job, "em-1");
    assert.equal(job.pdkId, id);
    assert.deepEqual(job.steps, [{ tool: "fasthenry", args: [`${job.cell}.inp`] }]);
    assert.deepEqual(job.outputs, ["Zc.mat"]);
    assert.deepEqual(job.terminals, ["p", "n"]);
    assert.ok(job.substrateCFf.p > 10 && job.substrateCFf.n > 10, JSON.stringify(job.substrateCFf));
    assert.ok(job.files.every((f) => /^[A-Za-z0-9_.$-]+$/.test(f.name)));
    const inp = job.files.find((f) => f.name.endsWith(".inp"))!.content;
    // 20 intervals over log10(200) decades, so the last step lands on fmax.
    const ndec = Number(/ndec=([\d.]+)/.exec(inp)![1]);
    assert.ok(Math.abs(ndec - 20 / Math.log10(200)) < 1e-4, String(ndec));
    assert.match(inp, /^\.end$/m);
    // Through the job's JSON, as the backends receive it.
    assert.deepEqual(JSON.parse(JSON.stringify(job)).steps, job.steps);
  }
  // The underpass's via cuts are in the deck: a link far less conductive than the metals.
  const ihp = loadPdk("ihp-sg13g2");
  const inp = buildEmJob(spiralInductorCell(ihp, {}).layout, ihp, { solver: "fasthenry" }).files[0].content;
  const sigmas = [...inp.matchAll(/sigma=([\d.e+-]+)/g)].map((m) => Number(m[1]));
  assert.ok(Math.min(...sigmas) < Math.max(...sigmas) / 5, `via links: ${[...new Set(sigmas)].join(", ")}`);
  // openEMS runs its own XML, one run per excited port; Palace decks run by hand. With a ground
  // ring, a port from each pin to it; with none, one port across the coil, as FastHenry's.
  const oe = buildEmJob(spiralInductorCell(ihp, { guardRing: true }).layout, ihp, { solver: "openems" });
  assert.equal(oe.runnable, true);
  assert.deepEqual(oe.steps.map((s) => s.tool), ["openems", "openems"]);
  assert.deepEqual(oe.outputs, openEmsProbeFiles(2));
  const bare = buildEmJob(spiralInductorCell(ihp, {}).layout, ihp, { solver: "openems" });
  assert.deepEqual(bare.ports.map((p) => [p.plus, p.minus]), [["p", "n"]]);
  assert.deepEqual(bare.terminals, ["p", "n"]);
  assert.deepEqual(bare.outputs, openEmsProbeFiles(1));
  assert.ok(bare.notes.some((n) => /No on-chip ground: each port is between a conductor's two ends \(p→n\)/.test(n)), bare.notes.join("\n"));
  assert.equal(buildEmJob(spiralInductorCell(ihp, {}).layout, ihp, { solver: "palace" }).runnable, false);
});

// ---------- openEMS: the XML it reads, the probes it writes ----------

test("an openEMS job is CSXCAD XML openEMS runs itself: one file per excited port, metals as thick polygons, lumped ports, probes", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    const sp = spiralInductorCell(pdk, { guardRing: true }).layout;
    const job = buildEmJob(sp, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 20, points: 41 });
    assert.equal(job.points, 41);
    const xmls = job.files.filter((f) => f.name.endsWith(".xml"));
    assert.deepEqual(xmls.map((f) => f.name), [`${sp.name}_p1.xml`, `${sp.name}_p2.xml`]);
    assert.ok(job.files.some((f) => f.name.endsWith("_openems.py")), "the Python script stays for those who want it");
    assert.deepEqual(job.steps.map((s) => s.args), [[`${sp.name}_p1.xml`, "--disable-dumps"], [`${sp.name}_p2.xml`, "--disable-dumps"]]);
    for (const [i, f] of xmls.entries()) {
      const x = f.content;
      assert.match(x, /^<\?xml version="1\.0"/);
      assert.match(x, /<FDTD NumberOfTimesteps="\d+" endCriteria="[\d.e-]+" f_max="20000000000"/);
      assert.match(x, /<Excitation Type="0" f0="[\d.e+]+" fc="[\d.e+]+"/);
      assert.match(x, /<RectilinearGrid DeltaUnit="0\.000001"/);
      for (const axis of ["X", "Y", "Z"]) {
        const lines = x.match(new RegExp(`<${axis}Lines[^>]*>([^<]*)</${axis}Lines>`))![1].split(",").map(Number);
        assert.ok(lines.length > 4 && lines.every((v, k) => k === 0 || v > lines[k - 1]), `${axis} mesh lines go up`);
      }
      assert.ok((x.match(/<LinPoly /g) ?? []).length > 3, "the metals are extruded polygons");
      assert.match(x, /<Material Name="[^"]+"[^>]*><Property Epsilon="1" Mue="1" Kappa="[\d.e+]+"/, "metals are conductive materials");
      assert.equal((x.match(/<LumpedElement /g) ?? []).length, 2, "both ports terminate in their resistance");
      // Only the excited port carries the excitation; every port has its U and I probe.
      assert.equal((x.match(/<Excitation Name=/g) ?? []).length, 1);
      for (let k = 1; k <= 2; k++) {
        assert.match(x, new RegExp(`<ProbeBox Name="e${i + 1}_port_ut${k}" Number="0" Type="0"`));
        assert.match(x, new RegExp(`<ProbeBox Name="e${i + 1}_port_it${k}" Number="0" Type="1"`));
      }
      for (const m of x.matchAll(/<(Box|LinPoly) ([^>]*)>/g)) assert.match(m[2], /Priority="\d+"/, "openEMS refuses a primitive without a priority");
    }
  }
});

test("smoothMeshLines keeps every given line, fills to the step and grades by at most the ratio", () => {
  const lines = smoothMeshLines([0, 0.1, 0.2, 50, 50.05, 100], 5, 1.5);
  for (const v of [0, 0.1, 0.2, 50, 50.05, 100]) assert.ok(lines.some((x) => Math.abs(x - v) < 1e-9), `${v} kept`);
  const d = lines.slice(1).map((x, k) => x - lines[k]);
  assert.ok(Math.max(...d) <= 5 + 1e-9, `largest step ${Math.max(...d)}`);
  for (let k = 1; k < d.length; k++) assert.ok(d[k] / d[k - 1] <= 2.01 && d[k - 1] / d[k] <= 2.01, `steps ${d[k - 1]} then ${d[k]}`);
  assert.ok(lines.length < 60, `${lines.length} lines`);
});

/** openEMS's probe files of a 2-port: an incident Gaussian pulse at port e, Γ of it back after δ, and 1 − Γ of it at the other port after τ (passive whatever the phases). */
function thruProbes(gamma: number, delay: number, z0 = 50): Record<string, string> {
  const dt = 1e-12, n = 2000, t0 = 100e-12, tau = 20e-12;
  const u = (t: number) => Math.exp(-(((t - t0) / tau) ** 2));
  const file = (f: (t: number) => number) => ["% time-domain probe by openEMS 0.0.36", "% t/s\tvalue", ...Array.from({ length: n }, (_, k) => `${(k * dt).toExponential(9)}\t${f(k * dt).toExponential(12)}`)].join("\n");
  const out: Record<string, string> = {};
  const t21 = 1 - gamma;
  for (const e of [1, 2]) {
    const k = 3 - e;
    out[probeName(e, e, "u")] = file((t) => u(t) + gamma * u(t - 10e-12));
    out[probeName(e, e, "i")] = file((t) => (u(t) - gamma * u(t - 10e-12)) / z0);
    out[probeName(e, k, "u")] = file((t) => t21 * u(t - delay));
    out[probeName(e, k, "i")] = file((t) => (-t21 * u(t - delay)) / z0);
  }
  return out;
}

test("readEmRun on openEMS probes: a matched thru gives |S11| ≪ 0.05 and |S21| ≈ 1, passive and reciprocal; a reflection reads back as Γ·e^{−jωδ}", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const job = buildEmJob(spiralInductorCell(pdk, { guardRing: true }).layout, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 10, points: 10 });
  const run = (outputs: Record<string, string>): EmRun => ({ steps: job.steps.map(() => ({ tool: "openems", code: 0, stdout: "RunFDTD: end-criteria of -50dB reached", stderr: "" })), outputs });
  const thru = readEmRun(job, run(thruProbes(0, 50e-12)));
  assert.equal(thru.status, "ok", thru.summary);
  assert.ok(thru.touchstone && thru.touchstone.ports === 2 && thru.touchstone.freq.length === 10);
  const mag = (c: { re: number; im: number }) => Math.hypot(c.re, c.im);
  for (const [i, m] of thru.touchstone!.matrix.entries()) {
    assert.ok(mag(m[0][0]) < 1e-3 && mag(m[1][1]) < 1e-3, `|S11| ${mag(m[0][0])}`);
    assert.ok(Math.abs(mag(m[1][0]) - 1) < 1e-3, `|S21| ${mag(m[1][0])}`);
    assert.ok(mag({ re: m[1][0].re - m[0][1].re, im: m[1][0].im - m[0][1].im }) < 1e-6, "reciprocal");
    // The delay is the phase: S21 = e^{−jωτ}.
    const w = 2 * Math.PI * thru.touchstone!.freq[i] * 50e-12;
    assert.ok(mag({ re: m[1][0].re - Math.cos(w), im: m[1][0].im + Math.sin(w) }) < 2e-3);
  }
  assert.equal(thru.passive, true);
  assert.ok(thru.maxSigma! < 1.001);
  assert.equal(thru.touchstoneName, `${job.cell.replace(/[^A-Za-z0-9_]/g, "_")}_openems.s2p`);
  assert.deepEqual(parseTouchstone(thru.touchstoneText!, 2).freq.length, 10);
  assert.match(thru.summary, /^openEMS solved/);

  const refl = readEmRun(job, run(thruProbes(0.3, 50e-12)));
  for (const [i, m] of refl.touchstone!.matrix.entries()) {
    const w = 2 * Math.PI * refl.touchstone!.freq[i] * 10e-12;
    assert.ok(mag({ re: m[0][0].re - 0.3 * Math.cos(w), im: m[0][0].im + 0.3 * Math.sin(w) }) < 2e-3, `S11 at ${refl.touchstone!.freq[i]}`);
  }
  assert.equal(refl.passive, true);

  // A missing probe: the run of that port stopped early, and the report says so.
  const partial = thruProbes(0, 50e-12);
  delete partial[probeName(2, 1, "i")];
  const bad = readEmRun(job, run(partial));
  assert.equal(bad.ok, false);
  assert.match(bad.summary, /e2_port_it1/);
  assert.ok(bad.fix);
});

test("readEmRun on a port between two pins: the network between the pins, each referred to ground", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 10, points: 10 });
  // The port sees 100 Ω (Γ = 1/3 against 50 Ω, no delay): a 100 Ω series element between p and n.
  const dt = 1e-12, t0 = 100e-12, tau = 20e-12, gamma = 1 / 3;
  const file = (k: number) => ["% t/s\tvalue", ...Array.from({ length: 2000 }, (_, i) => `${(i * dt).toExponential(9)}\t${(k * Math.exp(-(((i * dt - t0) / tau) ** 2))).toExponential(12)}`)].join("\n");
  const r = readEmRun(job, { steps: job.steps.map(() => ({ tool: "openems", code: 0, stdout: "", stderr: "" })), outputs: { [probeName(1, 1, "u")]: file(1 + gamma), [probeName(1, 1, "i")]: file((1 - gamma) / 50) } });
  assert.equal(r.status, "ok", r.summary);
  assert.equal(r.touchstone!.ports, 2);
  assert.equal(r.touchstoneName, `${job.cell.replace(/[^A-Za-z0-9_]/g, "_")}_openems.s2p`);
  assert.ok(Math.abs(r.ports[0].rOhm - 100) < 0.5, `R ${r.ports[0].rOhm}`);
  for (const m of r.touchstone!.matrix) {
    for (const [i, j, want] of [[0, 0, 0.5], [1, 1, 0.5], [1, 0, 0.5], [0, 1, 0.5]] as const) {
      assert.ok(Math.abs(m[i][j].re - want) < 5e-3 && Math.abs(m[i][j].im) < 5e-3, `S${i + 1}${j + 1} ${JSON.stringify(m[i][j])}`);
    }
  }
  assert.ok(r.touchstone!.comments!.some((c) => /network port 2: pin n, referred to ground/.test(c)));
  // Even if a job's terminals list omits a port's minus pin (or is empty), both pins become network ports.
  const stale = readEmRun({ ...job, terminals: ["p"] }, { steps: job.steps.map(() => ({ tool: "openems", code: 0, stdout: "", stderr: "" })), outputs: { [probeName(1, 1, "u")]: file(1 + gamma), [probeName(1, 1, "i")]: file((1 - gamma) / 50) } });
  assert.equal(stale.status, "ok", stale.summary);
  assert.equal(stale.touchstone!.ports, 2);
});

test("openEMS and Palace ports to ground end on the chip: on the nearest on-chip ground, else on a contact at the silicon surface, never down through the wafer", () => {
  const pdk = loadPdk("ihp-sg13g2");
  const zOf = (x: string) => [...x.matchAll(/<LumpedElement [^]*?<\/LumpedElement>/g)].flatMap((m) => [...m[0].matchAll(/ Z="(-?[\d.e+-]+)"/g)].map((z) => Number(z[1])));
  // No ground conductor, ports to ground asked for: from z = 0 (a contact pad on the surface) up to
  // the pin, and the deck says why that reads nearly open.
  const toGround = [{ name: "P1", plus: "p", minus: "ground" }, { name: "P2", plus: "n", minus: "ground" }];
  const bare = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "openems", ports: toGround });
  const x = bare.files.find((f) => f.name.endsWith("_p1.xml"))!.content;
  const zs = zOf(x);
  assert.equal(zs.length, 4);
  assert.ok(zs.every((z) => z >= 0), `port z ${zs}`);
  assert.ok(zs.includes(0));
  assert.match(x, /<Metal Name="port_ground"><Primitives><Box Priority="\d+"><P1 [^>]*Z="0"\/><P2 [^>]*Z="0"\/>/, "a contact pad on the surface");
  assert.ok(bare.notes.some((n) => /contact on the silicon surface .*spreading resistance \(about [\d.]+ kΩ\)/.test(n)), bare.notes.join("\n"));
  // A guard ring under the pins: the port runs from the ring to the pin.
  const ring = buildEmJob(spiralInductorCell(pdk, { guardRing: true }).layout, pdk, { solver: "openems" });
  const xr = ring.files.find((f) => f.name.endsWith("_p1.xml"))!.content;
  const m1 = stackupOf(pdk).layers.MET1!;
  assert.ok(zOf(xr).every((z) => z >= m1.zUm - 1e-6), `port z ${zOf(xr)} above Metal 1 at ${m1.zUm}`);
  assert.ok(ring.notes.some((n) => /on-chip ground \(gnd/.test(n)));
  assert.ok(!ring.notes.some((n) => /contact on the silicon/.test(n)));
  // Palace: the ports' boxes too, and the python of both.
  const pal = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "palace", ports: toGround });
  const geo = JSON.parse(pal.files.find((f) => f.name === "geometry.json")!.content);
  for (const g of geo.ports) assert.ok(g.start[2] >= 0 && g.stop[2] >= 0, JSON.stringify(g));
  const py = bare.files.find((f) => f.name.endsWith("_openems.py"))!.content;
  for (const m of py.matchAll(/dict\(name="[^"]+", z0=[\d.]+, start=\[([^\]]+)\], stop=\[([^\]]+)\]/g)) {
    assert.ok(Number(m[1].split(",")[2]) >= 0 && Number(m[2].split(",")[2]) >= 0, m[0]);
  }
});

test("a vertical port ends on the bottom of its pin's own stack, never running through the pin's vias and lower metal", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    {
      // openEMS takes the same port geometry (portGeom), so Palace's geometry.json stands for both.
      const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "palace", ports: [{ name: "P1", plus: "p", minus: "ground" }, { name: "P2", plus: "n", minus: "ground" }] });
      const geo = JSON.parse(job.files.find((f) => f.name === "geometry.json")!.content) as { ports: { name: string; start: number[]; stop: number[]; dir: string }[]; solids: { zUm: number; thicknessUm: number; points: [number, number][] }[] };
      for (const p of geo.ports.filter((q) => q.dir === "z")) {
        const [x1, x2] = [Math.min(p.start[0], p.stop[0]), Math.max(p.start[0], p.stop[0])];
        const [y1, y2] = [Math.min(p.start[1], p.stop[1]), Math.max(p.start[1], p.stop[1])];
        const [z1, z2] = [Math.min(p.start[2], p.stop[2]), Math.max(p.start[2], p.stop[2])];
        const through = geo.solids.filter((s) => {
          const xs = s.points.map((q) => q[0]), ys = s.points.map((q) => q[1]);
          return Math.min(...xs) < x2 && Math.max(...xs) > x1 && Math.min(...ys) < y2 && Math.max(...ys) > y1 && s.zUm < z2 - 1e-6 && s.zUm + s.thicknessUm > z1 + 1e-6;
        });
        assert.deepEqual(through, [], `${id} ${p.name} runs through metal`);
      }
    }
  }
});

test("Palace models every metal and via by its conductivity and thickness, not as a perfect conductor", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "palace" });
    const cfg = JSON.parse(job.files.find((f) => f.name === "config.json")!.content);
    const geo = JSON.parse(job.files.find((f) => f.name === "geometry.json")!.content);
    const st = stackupOf(pdk);
    const cond = cfg.Boundaries.Conductivity as { Attributes: number[]; Conductivity: number; Permeability: number; Thickness?: number; External?: boolean }[];
    assert.ok(cond.length >= 2, `${id}: ${JSON.stringify(cond)}`);
    const metalAttrs = new Set<number>(geo.solids.map((s: { attribute: number }) => s.attribute));
    for (const a of metalAttrs) assert.ok(cond.some((c) => c.Attributes.includes(a)), `${id}: attribute ${a} has a conductivity`);
    assert.ok(!cfg.Boundaries.PEC.Attributes.some((a: number) => metalAttrs.has(a)), `${id}: no metal is PEC`);
    type S = { layer: string; attribute: number; thicknessUm: number; conductivitySm: number; points: [number, number][] };
    const area = (p: [number, number][]) => Math.abs(p.reduce((a, [x, y], i) => a + x * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * y, 0)) / 2;
    const perim = (p: [number, number][]) => p.reduce((a, [x, y], i) => a + Math.hypot(p[(i + 1) % p.length][0] - x, p[(i + 1) % p.length][1] - y), 0);
    for (const s of geo.solids as S[]) {
      const c = cond.find((q) => q.Attributes.includes(s.attribute))!;
      assert.ok(Math.abs(c.Conductivity / s.conductivitySm - 1) < 1e-3);
      const own = st.layers[s.layer as keyof typeof st.layers];
      if (own) assert.ok(Math.abs(c.Conductivity / own.conductivitySm - 1) < 1e-3, `${id} ${s.layer}: from the stackup`);
    }
    // Every face of the skin conducts σ·Thickness per square at DC (External doubles Thickness in
    // Palace's finite-thickness impedance), so the skin's DC conductance is the conductor's: a metal
    // along its top, bottom and sides (2A + P·t of skin for A·t of cross-section per unit length), a
    // via up its sides (P against A).
    for (const c of cond) {
      const layer = (geo.solids as S[]).filter((s) => s.attribute === c.Attributes[0]);
      const a = layer.reduce((x, s) => x + area(s.points), 0), p = layer.reduce((x, s) => x + perim(s.points), 0), t = layer[0].thicknessUm;
      assert.equal(c.External, true, `${id} ${layer[0].layer}`);
      const metal = stackupOf(pdk).layers[layer[0].layer as keyof typeof st.layers] !== undefined;
      const [skin, section] = metal ? [2 * a + p * t, a * t] : [p, a];
      assert.ok(Math.abs((c.Thickness! * skin) / section - 1) < 1e-6, `${id} ${layer[0].layer}: Thickness ${c.Thickness} against ${section / skin}`);
      if (metal) assert.ok(c.Thickness! < t / 2 && c.Thickness! > t / 4, `${id} ${layer[0].layer}: near half the thickness on a trace wider than it is thick`);
    }
    assert.ok(job.notes.some((n) => /finite-conductivity/.test(n)));
  }
});

test("each port keeps its own reference impedance: openEMS measures it against its own and the file is renormalised", () => {
  // sToZ and zToS with one z0 per port invert each other.
  const z = [[{ re: 30, im: 12 }, { re: 5, im: -2 }], [{ re: 5, im: -2 }, { re: 80, im: -40 }]];
  const back = sToZ(zToS(z, [50, 25]), [50, 25]);
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) assert.ok(Math.hypot(back[i][j].re - z[i][j].re, back[i][j].im - z[i][j].im) < 1e-9);
  // A diagonal Z: S11 = (R − z0)/(R + z0) with each port's own z0.
  const s = zToS([[{ re: 100, im: 0 }, { re: 0, im: 0 }], [{ re: 0, im: 0 }, { re: 10, im: 0 }]], [50, 25]);
  assert.ok(Math.abs(s[0][0].re - 1 / 3) < 1e-12 && Math.abs(s[1][1].re - -15 / 35) < 1e-12);

  const pdk = loadPdk("ihp-sg13g2");
  const ports = [{ name: "P1", plus: "p", minus: "ground", z0: 50 }, { name: "P2", plus: "n", minus: "ground", z0: 25 }];
  const job = buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "openems", fStartGhz: 1, fStopGhz: 10, points: 10, ports });
  assert.deepEqual(job.ports.map((p) => p.z0), [50, 25]);
  assert.match(job.files.find((f) => f.name.endsWith("_p1.xml"))!.content, /<LumpedElement Name="port_resist_2"[^>]*R="25"/);
  const py = job.files.find((f) => f.name.endsWith("_openems.py"))!.content;
  assert.match(py, /ref_impedance=z0\[k\]/);
  assert.match(py, /dict\(name="P2", z0=25,/);
  assert.ok(job.notes.some((n) => /own reference impedances \(50, 25 Ω\)/.test(n)));
  // Probes of two uncoupled resistive loads, 100 Ω and 10 Ω: each port's u = R·i.
  const dt = 1e-12, n = 2000;
  const file = (f: (t: number) => number) => ["% time-domain probe by openEMS 0.0.36", "% t/s\tvalue", ...Array.from({ length: n }, (_, k) => `${(k * dt).toExponential(9)}\t${f(k * dt).toExponential(12)}`)].join("\n");
  const g = (t: number) => Math.exp(-(((t - 100e-12) / 20e-12) ** 2));
  const R = [100, 10];
  const outputs: Record<string, string> = {};
  for (const e of [1, 2]) for (const k of [1, 2]) {
    outputs[probeName(e, k, "u")] = file((t) => (e === k ? g(t) : 0));
    outputs[probeName(e, k, "i")] = file((t) => (e === k ? g(t) / R[k - 1] : 0));
  }
  const r = readEmRun(job, { steps: job.steps.map(() => ({ tool: "openems", code: 0, stdout: "", stderr: "" })), outputs });
  assert.equal(r.status, "ok", r.summary);
  for (const m of r.touchstone!.matrix) {
    // Renormalised to the job's 50 Ω: (100 − 50)/150 and (10 − 50)/60.
    assert.ok(Math.abs(m[0][0].re - 1 / 3) < 1e-3 && Math.abs(m[0][0].im) < 1e-3, `S11 ${JSON.stringify(m[0][0])}`);
    assert.ok(Math.abs(m[1][1].re - -2 / 3) < 1e-3 && Math.abs(m[1][1].im) < 1e-3, `S22 ${JSON.stringify(m[1][1])}`);
  }
  assert.match(r.touchstoneText!, /measured against 50, 25 ohm per port, renormalised to 50 ohm/);
});

// ---------- the network ----------

test("the network between the pins: a series impedance gives S11 = Z/(Z+2z0) and S21 = 2z0/(Z+2z0); capacitance to ground adds jωC", () => {
  const Z = { re: 3, im: 40 };
  const y = terminalAdmittance([[Z]], [{ plus: "a", minus: "b" }], ["a", "b"], 1e9);
  const s = admittanceToS(y, 50);
  const d = { re: Z.re + 100, im: Z.im };
  const div = (a: { re: number; im: number }, b: { re: number; im: number }) => {
    const m = b.re * b.re + b.im * b.im;
    return { re: (a.re * b.re + a.im * b.im) / m, im: (a.im * b.re - a.re * b.im) / m };
  };
  const s11 = div(Z, d), s21 = div({ re: 100, im: 0 }, d);
  for (const [got, want] of [[s[0][0], s11], [s[1][0], s21], [s[0][1], s21], [s[1][1], s11]] as const) {
    assert.ok(Math.abs(got.re - want.re) < 1e-12 && Math.abs(got.im - want.im) < 1e-12);
  }
  const yc = terminalAdmittance([[Z]], [{ plus: "a", minus: "b" }], ["a", "b"], 1e9, { a: 1e-13 });
  assert.ok(Math.abs(yc[0][0].im - y[0][0].im - 2 * Math.PI * 1e9 * 1e-13) < 1e-15);
  assert.equal(yc[1][1].im, y[1][1].im);
  // Driven at a with b grounded, the third pin open: a two-coil network sees only the first coil.
  const y3 = terminalAdmittance([[Z, { re: 0, im: 10 }], [{ re: 0, im: 10 }, Z]], [{ plus: "a", minus: "b" }, { plus: "c", minus: "d" }], ["a", "b", "c", "d"], 1e9, { a: 1e-15, b: 1e-15, c: 1e-15, d: 1e-15 });
  const z = drivenImpedance(y3, 0, 1);
  assert.ok(Math.abs(z.re - Z.re) < 0.05 && Math.abs(z.im - Z.im) / Z.im < 0.01, JSON.stringify(z));
});

// ---------- the report ----------

function ihpJob(): EmJob {
  const pdk = loadPdk("ihp-sg13g2");
  return buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 20, points: 11 });
}
const ran = (zc: string, extra: Partial<EmRun> = {}): EmRun => ({ steps: [{ tool: "fasthenry", code: 0, stdout: fixture("ihp-spiral.stdout.txt"), stderr: "" }], outputs: { "Zc.mat": fixture(zc) }, durationMs: 400, ...extra });

test("readEmRun: L(f), R(f), Q(f), the self-resonance, a passive network and an sparam part that simulates", () => {
  const job = ihpJob();
  const r = readEmRun(job, ran("ihp-spiral.Zc.mat"));
  assert.equal(r.status, "ok", r.summary);
  assert.ok(r.ok && r.passive && r.maxSigma! <= 1 + 1e-6);
  assert.deepEqual(r.terminals, ["p", "n"]);
  const [p] = r.ports;
  assert.equal(p.plus, "p");
  assert.ok(p.lNh > 1.4 && p.lNh < 1.7, `L ${p.lNh}`);
  assert.ok(p.rOhm > 2 && p.rOhm < 2.8, `R ${p.rOhm}`);
  for (let i = 1; i < p.points.length; i++) assert.ok(p.points[i].rOhm >= p.points[i - 1].rOhm, "R rises with frequency (skin and proximity effect)");
  const se = p.singleEnded!;
  // The oxide in series with the silicon (R_sub ∥ C_sub) shrinks the shunt as f rises, so the
  // resonance lands just above this 20 GHz sweep, estimated with the shunt at that frequency.
  assert.ok(se.srfGhz! > 20 && se.srfGhz! < 35 && se.srfFrom === "estimate", `SRF ${se.srfGhz} ${se.srfFrom}`);
  assert.ok(se.peakQ > 5 && se.peakQGhz < se.srfGhz!);
  // Q peaks inside the sweep and rolls off towards the resonance; the substrate loss keeps it under the series Q.
  assert.ok(se.peakQGhz > 2 && se.peakQGhz < 15 && se.points[se.points.length - 1].q < se.peakQ / 2, JSON.stringify(se.points.map((q) => q.q.toFixed(1))));
  for (const q of se.points) assert.ok(q.q <= p.points.find((s) => s.fGhz === q.fGhz)!.q + 1e-9, `single-ended Q above the series Q at ${q.fGhz} GHz`);
  assert.ok(r.substrateNetwork?.p && r.substrateNetwork.p.cSubFf > 0 && Number.isFinite(r.substrateNetwork.p.rSubOhm), JSON.stringify(r.substrateNetwork));
  assert.ok(r.pinCapsFf?.some((q) => q.cFf > 0), "inter-turn and underpass capacitance between p and n");
  assert.match(r.touchstoneText!, /! shunts from the RLCK extraction .*Rsub/);
  assert.match(r.summary, /FastHenry solved .*SRF .* GHz.*passive/);
  // The Touchstone network and the model the sparam part holds.
  const ts = parseTouchstone(r.touchstoneText!);
  assert.equal(ts.ports, 2);
  assert.match(r.touchstoneText!, /! port 1: pin p, referred to ground/);
  const m = r.model!;
  assert.ok(m.maxError <= 0.02, `fit error ${m.maxError} at ${m.part.sparamFitOrder} poles per decade`);
  assert.equal(m.part.kind, "sparam");
  const part = sparamModel(m.part);
  assert.equal(part.error, null);
  assert.equal(part.ports, 2);
  // Without the substrate: FastHenry's series impedance alone, no resonance.
  const bare = readEmRun(job, ran("ihp-spiral.Zc.mat"), { substrateC: false, model: false });
  assert.equal(bare.ports[0].singleEnded, undefined);
  assert.deepEqual(bare.substrateCFf, {});
  assert.equal(bare.model, undefined);
  // JSON for the CLI and agents: no large texts.
  const j = emReportJson(r, 5) as { ports: { points: unknown[] }[]; touchstoneText?: string };
  assert.equal(j.ports[0].points.length, 5);
  assert.equal(j.touchstoneText, undefined);
});

test("readEmRun on a 2-port balun: four pins, each coil's L, and the coupling in the network", () => {
  const pdk = loadPdk("sky130");
  const job = buildEmJob(transformerBalunCell(pdk, {}).layout, pdk, { solver: "fasthenry", fStartGhz: 0.1, fStopGhz: 20, points: 6 });
  const r = readEmRun(job, { steps: [{ tool: "fasthenry", code: 0, stdout: "", stderr: "" }], outputs: { "Zc.mat": fixture("sky130-balun.Zc.mat") } }, { model: false });
  assert.equal(r.status, "ok", r.summary);
  assert.equal(r.touchstone!.ports, 4);
  assert.equal(r.ports.length, 2);
  for (const p of r.ports) assert.ok(p.lNh > 0.6 && p.lNh < 1.1, `${p.plus}: ${p.lNh} nH`);
  // Port 1 driven, port 3 (the secondary's first pin) sees the coupling.
  const s31 = r.touchstone!.matrix[2][2][0];
  assert.ok(Math.hypot(s31.re, s31.im) > 0.01);
});

test("readEmRun says what happened when the run did not work, and what to do", () => {
  const job = ihpJob();
  const missing = readEmRun(job, { steps: [{ tool: "fasthenry", code: null, stdout: "", stderr: "", missing: true }], outputs: {} });
  assert.equal(missing.status, "missing");
  assert.match(missing.fix!, /npm run setup.*LATCHWORKS_FASTHENRY/);
  const failed = readEmRun(job, { steps: [{ tool: "fasthenry", code: 1, stdout: "", stderr: "Error: segment E3 has zero length" }], outputs: {} });
  assert.equal(failed.status, "failed");
  assert.match(failed.summary, /exit code 1 .*left no Zc.mat/);
  assert.match(failed.log, /zero length/);
  const cancelled = readEmRun(job, { steps: [{ tool: "fasthenry", code: null, stdout: "", stderr: "\nCancelled." }], outputs: {}, cancelled: true });
  assert.equal(cancelled.status, "cancelled");
  const garbled = readEmRun(job, ran("ihp-spiral.Zc.mat", { outputs: { "Zc.mat": "Impedance matrix for frequency = 1e9 1 x 1\n" } }));
  assert.equal(garbled.status, "failed");
  assert.match(garbled.summary, /could not be read/);
  const wrongDeck = readEmRun(job, ran("sky130-balun.Zc.mat"));
  assert.equal(wrongDeck.status, "failed");
  assert.match(wrongDeck.summary, /2 ports but the job has 1/);
  const pdk = loadPdk("ihp-sg13g2");
  const manual = readEmRun(buildEmJob(spiralInductorCell(pdk, {}).layout, pdk, { solver: "palace" }), { steps: [], outputs: {} });
  assert.equal(manual.status, "manual");
  assert.match(manual.summary, /runs by hand/);
});

// ---------- finding and running FastHenry ----------

test("FastHenry is found as LATCHWORKS_FASTHENRY, else from its tool.json beside the sign-off tools, else PATH", () => {
  const root = tmp("latchworks-em-tools-");
  const dir = join(root, "fasthenry");
  mkdirSync(join(dir, "bin"), { recursive: true });
  const binName = process.platform === "win32" ? "fasthenry.exe" : "fasthenry";
  writeFileSync(join(dir, "bin", binName), "");
  writeFileSync(join(dir, "tool.json"), JSON.stringify({ tool: "fasthenry", version: "3.0.1", program: `bin/${binName}`, args: [], env: {} }));
  const l = bundledTool("fasthenry", root)!;
  assert.equal(l.source, "bundled");
  assert.equal(l.version, "3.0.1");
  assert.equal(l.program, join(dir, "bin", binName));
  assert.equal(bundledTool("openems", root), null, "openEMS is not bundled");
  // No openEMS from the add-ons either (the add-on workflow runs this with openEMS installed).
  const noAddons = join(root, "no-addons");
  mkdirSync(noAddons);
  withEnv({ LATCHWORKS_SIGNOFF_TOOLS: root, LATCHWORKS_FASTHENRY: undefined, LATCHWORKS_OPENEMS: undefined, LATCHWORKS_ADDONS: noAddons, PATH: "" }, () => {
    assert.equal(emToolLaunch("fasthenry")?.source, "bundled");
    const d = detectEmTools("");
    assert.equal(d.fasthenry.available, true);
    assert.equal(d.fasthenry.version, "3.0.1");
    assert.equal(d.openems.available, false);
  });
  const own = join(root, "my-fasthenry");
  writeFileSync(own, "");
  withEnv({ LATCHWORKS_SIGNOFF_TOOLS: root, LATCHWORKS_FASTHENRY: own }, () => assert.deepEqual([emToolLaunch("fasthenry")?.source, emToolLaunch("fasthenry")?.program], ["env", own]));
  withEnv({ LATCHWORKS_SIGNOFF_TOOLS: "", LATCHWORKS_FASTHENRY: undefined }, () => assert.equal(emToolLaunch("fasthenry", join(root, "fasthenry", "bin"))?.source, "path"));
  assert.equal(EM_TOOL_INFO.openems.env, "LATCHWORKS_OPENEMS");
});

test("runEmJob runs the step in a fresh folder, reads Zc.mat back and removes the folder", { skip: unixOnly }, async () => {
  const bin = tmp("latchworks-em-bin-");
  const job = ihpJob();
  const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith("latchworks-em-fasthenry-")));
  const run = await withEnv({ LATCHWORKS_FASTHENRY: standIn(bin, "ihp-spiral.Zc.mat") }, () => runEmJob(job));
  assert.equal(run.steps[0].code, 0, run.steps[0].stderr);
  assert.equal(run.steps[0].source, "env");
  assert.match(run.steps[0].stdout, /dumped to file Zc.mat/);
  assert.equal(run.outputs["Zc.mat"], fixture("ihp-spiral.Zc.mat"));
  assert.ok(run.durationMs! >= 0);
  assert.deepEqual(readdirSync(tmpdir()).filter((n) => n.startsWith("latchworks-em-fasthenry-") && !before.has(n)), [], "the job folder is gone");
  assert.equal(readEmRun(job, run).status, "ok");
  // A failing program: its exit code, and what it left is still read.
  const bad = await withEnv({ LATCHWORKS_FASTHENRY: standIn(bin, "ihp-spiral.Zc.mat", { exit: 3 }) }, () => runEmJob(job));
  assert.equal(bad.steps[0].code, 3);
  assert.equal(readEmRun(job, bad).status, "failed");
  // Cancelled through the signal.
  const stop = new AbortController();
  const slow = withEnv({ LATCHWORKS_FASTHENRY: standIn(bin, "ihp-spiral.Zc.mat", { sleep: 20 }) }, () => runEmJob(job, { signal: stop.signal }));
  setTimeout(() => stop.abort(), 150);
  const c = await slow;
  assert.equal(c.cancelled, true);
  assert.deepEqual(c.outputs, {});
  assert.equal(readEmRun(job, c).status, "cancelled");
});

test("runEmJob reports a missing FastHenry instead of failing", async () => {
  const run = await withEnv({ LATCHWORKS_SIGNOFF_TOOLS: "", LATCHWORKS_FASTHENRY: undefined }, () => runEmJob(ihpJob(), { path: tmp("latchworks-em-empty-") }));
  assert.equal(run.steps[0].missing, true);
  assert.equal(readEmRun(ihpJob(), run).status, "missing");
  assert.deepEqual((await runEmJob({ ...ihpJob(), steps: [{ tool: "sh" as never, args: ["-c", "true"] }] })).steps[0].stderr, "Not an EM program.");
});

test("cli em --solver fasthenry runs it here and writes the network, the model and a summary; --export-only and a missing FastHenry write the deck", { skip: unixOnly }, async () => {
  const pdk = loadPdk("ihp-sg13g2");
  const dir = tmp("latchworks-em-cli-");
  const ind = spiralInductorCell(pdk, {}).layout;
  writeProjectDir(dir, { format: "latchworks.project/0", name: "t", pdk: { id: pdk.id, version: pdk.version }, corner: pdk.simulator.ngspice.defaultCorner, cells: [{ id: "c1", name: "ind", parts: [], wires: [], layout: { ...ind, name: "ind" } }] } as never);
  const out = join(dir, "em-out");
  const fh = standIn(tmp("latchworks-em-bin-"), "ihp-spiral.Zc.mat");
  const r = await withEnv({ LATCHWORKS_FASTHENRY: fh }, () => runCli(["em", dir, "--solver", "fasthenry", "--fstart", "0.1", "--fstop", "20", "--points", "11", "--out", out, "--json"]));
  assert.equal(r.code, 0, r.stderr + r.stdout);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ran, true);
  assert.equal(j.status, "ok");
  assert.equal(j.ports[0].plus, "p");
  assert.ok(j.ports[0].singleEnded.srfGhz > 10);
  for (const f of ["ind.inp", "Zc.mat", "ind_fasthenry.s2p", "ind_em.sp", "ind_em.json"]) assert.ok(existsSync(join(out, f)), f);
  assert.equal(parseTouchstone(readFileSync(join(out, "ind_fasthenry.s2p"), "utf8")).ports, 2);
  const text = await withEnv({ LATCHWORKS_FASTHENRY: fh }, () => runCli(["em", dir, "--solver", "fasthenry", "--points", "11", "--no-substrate-c"]));
  assert.equal(text.code, 0);
  assert.match(text.stdout, /FastHenry solved ind/);
  assert.doesNotMatch(text.stdout, /single-ended/);
  const deck = await withEnv({ LATCHWORKS_FASTHENRY: fh }, () => runCli(["em", dir, "--solver", "fasthenry", "--export-only", "--json"]));
  assert.equal(JSON.parse(deck.stdout).command[0], "fasthenry");
  const none = { LATCHWORKS_FASTHENRY: join(dir, "absent"), LATCHWORKS_SIGNOFF_TOOLS: "", PATH: "", LATCHWORKS_EM_REQUIRED: undefined, LATCHWORKS_SIGNOFF_REQUIRED: undefined };
  const fallback = await withEnv(none, () => runCli(["em", dir, "--solver", "fasthenry"]));
  assert.equal(fallback.code, 0);
  assert.match(fallback.stdout, /FastHenry is not installed here, so only the deck is written/);
  const required = await withEnv({ ...none, LATCHWORKS_EM_REQUIRED: "1" }, () => runCli(["em", dir, "--solver", "fasthenry"]));
  assert.equal(required.code, 2);
});
