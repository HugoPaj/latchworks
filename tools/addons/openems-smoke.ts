// The openEMS add-on's smoke deck: a 50 Ω microstrip thru in air (a copper strip 5 mm wide and
// 0.1 mm thick, 1 mm over a PEC ground, 20 mm long, meshed through its thickness as the layout
// decks mesh their metals) between two 50 Ω lumped ports, written with the same XML writer as
// the app's EM jobs (core/em-openems.ts) and read back with the same S-parameter code.
//
//   node tools/addons/openems-smoke.ts write <dir>   writes smoke_p1.xml and smoke_p2.xml
//   node tools/addons/openems-smoke.ts check <dir>   reads the probes, checks S, prints it
//
// Run `openEMS smoke_p1.xml` and `openEMS smoke_p2.xml` in <dir> between the two
// (tools/addons/build-openems.sh does). The check: the network is passive and reciprocal, and
// the thru passes the signal (|S21| > 0.8, |S11| < 0.35 over 0.2 to 4 GHz).

import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { linearFrequencies, openEmsDeckXml, openEmsSParameters, smoothMeshLines, type OpenEmsDeck } from "../../core/em-openems.ts";
import { checkTouchstonePassivity } from "../../core/touchstone.ts";

export const SMOKE_F = { start: 0.2e9, stop: 4e9, points: 20 };

export function smokeDeck(): OpenEmsDeck {
  const len = 20, w = 5, h = 1, t = 0.1, mesh = 0.5;
  const lines = (a: number[]) => smoothMeshLines(a, mesh, 1.5);
  return {
    unit: 1e-3,
    fStartHz: SMOKE_F.start,
    fStopHz: SMOKE_F.stop,
    boundary: ["PML_8", "PML_8", "PML_8", "PML_8", "PEC", "PML_8"],
    materials: [{ name: "strip", kappa: 5.8e7, primitives: [{ kind: "box", start: [0, -w / 2, h], stop: [len, w / 2, h + t], priority: 10 }] }],
    ports: [
      { number: 1, name: "P1", z0: 50, start: [0, -w / 2, 0], stop: [0, w / 2, h], dir: "z" },
      { number: 2, name: "P2", z0: 50, start: [len, -w / 2, 0], stop: [len, w / 2, h], dir: "z" },
    ],
    mesh: { x: lines([-12, -0.25, 0, 0.25, len - 0.25, len, len + 0.25, len + 12]), y: lines([-14, -w / 2, -w / 2 + 0.25, 0, w / 2 - 0.25, w / 2, 14]), z: lines([0, h / 2, h, h + t, 14]) },
    maxTimesteps: 200000,
    endCriteria: 1e-4,
  };
}

export function writeSmoke(dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  const deck = smokeDeck();
  return deck.ports.map((p) => {
    const file = `smoke_p${p.number}.xml`;
    writeFileSync(join(dir, file), openEmsDeckXml(deck, p.number));
    return file;
  });
}

export function checkSmoke(dir: string): { s11: number; s21: number; s12: number; maxSigma: number; problems: string[] } {
  const deck = smokeDeck();
  const freqs = linearFrequencies(SMOKE_F.start, SMOKE_F.stop, SMOKE_F.points);
  const s = openEmsSParameters(deck.ports, freqs, (e, k, kind) => {
    const f = join(dir, `e${e}_port_${kind}t${k}`);
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  });
  const mag = (c: { re: number; im: number }) => Math.hypot(c.re, c.im);
  const s11 = Math.max(...s.map((m) => mag(m[0][0])));
  const s21 = Math.min(...s.map((m) => mag(m[1][0])));
  const s12 = Math.max(...s.map((m) => Math.hypot(m[1][0].re - m[0][1].re, m[1][0].im - m[0][1].im)));
  const pass = checkTouchstonePassivity({ version: "1.1", ports: 2, parameter: "S", z0: 50, freq: freqs, matrix: s, comments: [], freqUnit: "HZ", format: "RI" }, 1e-6);
  const problems: string[] = [];
  if (pass.maxSigma > 1.02) problems.push(`not passive: largest singular value ${pass.maxSigma.toFixed(4)}`);
  if (s21 < 0.8) problems.push(`|S21| drops to ${s21.toFixed(3)}`);
  if (s11 > 0.35) problems.push(`|S11| rises to ${s11.toFixed(3)}`);
  if (s12 > 0.05) problems.push(`not reciprocal: |S21 − S12| up to ${s12.toFixed(3)}`);
  return { s11, s21, s12, maxSigma: pass.maxSigma, problems };
}

if (import.meta.main) {
  const [cmd, dir] = process.argv.slice(2);
  if (!dir || (cmd !== "write" && cmd !== "check")) {
    console.error("usage: node tools/addons/openems-smoke.ts write|check <dir>");
    process.exit(2);
  }
  if (cmd === "write") console.log(`wrote ${writeSmoke(dir).join(", ")} in ${dir}`);
  else {
    const r = checkSmoke(dir);
    console.log(`max |S11| ${r.s11.toFixed(4)}, min |S21| ${r.s21.toFixed(4)}, max |S21 − S12| ${r.s12.toFixed(4)}, max σ ${r.maxSigma.toFixed(4)}`);
    if (r.problems.length) {
      console.error(`openEMS smoke deck failed: ${r.problems.join("; ")}`);
      process.exit(1);
    }
  }
}
