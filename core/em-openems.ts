// openEMS without Python: the CSXCAD XML deck the `openEMS` program reads, and the port probes
// it writes turned into S-parameters. Pure and PDK-agnostic (core/em-extract.ts gives the
// geometry, core/em-job.ts reads a run back).
//
// The XML is what openEMS's own Python front end writes (openEMS.Write2XML with CSXCAD's
// Write2XML), checked against the readers in openEMS (openems.cpp: <FDTD>, <Excitation>,
// <BoundaryCond>) and CSXCAD (ContinuousStructure.cpp: <RectilinearGrid>, <Properties>; the
// property and primitive classes' ReadFromXML):
//
//   <openEMS>
//     <FDTD NumberOfTimesteps endCriteria f_max>
//       <Excitation Type="0" f0 fc/>                  Gaussian pulse, f0 ± fc (−20 dB)
//       <BoundaryCond xmin.. zmax/>                   "PML_8", "PEC", "MUR"
//     </FDTD>
//     <ContinuousStructure CoordSystem="0">
//       <RectilinearGrid DeltaUnit><XLines/><YLines/><ZLines/></RectilinearGrid>
//       <Properties>
//         <Material Name><Property Epsilon Kappa/><Primitives><Box|LinPoly .../></Primitives></Material>
//         <Metal Name><Primitives>...</Primitives></Metal>   a perfect conductor
//         <LumpedElement Name Direction R Caps="1">   the port's resistance
//         <Excitation Name Type="0" Excite="x,y,z">   the port's E-field source (one port per run)
//         <ProbeBox Name Type="0|1" Weight NormDir>   voltage / current probes, one file each
//       </Properties>
//     </ContinuousStructure>
//   </openEMS>
//
// A lumped port is built as openEMS.ports.LumpedPort builds it: the resistor and the excitation
// on the port's box, a voltage probe along the excitation direction through the box's middle
// (weight −1) and a current probe across the box at half height (weight = the direction's
// sign). Each probe writes a text file named after it ("% ..." comment lines, then "t value"),
// and the waves are those of Port.CalcPort: a = (U + Z·I) / (2√Z), b = (U − Z·I) / (2√Z), with
// U and I the probes' Fourier transforms (openEMS.utilities.DFT_time2freq, 'pulse').
// One deck per excited port; the probe files of excitation e are named `e<e>_port_ut<k>` and
// `e<e>_port_it<k>`, so every run shares the job folder.

import type { Complex } from "./rf.ts";

export type Axis = "x" | "y" | "z";
export type Vec3 = [number, number, number];

export interface OpenEmsPrimitiveBox {
  kind: "box";
  start: Vec3;
  stop: Vec3;
  priority: number;
}
export interface OpenEmsPrimitivePoly {
  kind: "linpoly";
  /** Outline in the x-y plane, drawing units. */
  points: [number, number][];
  /** Bottom (z) and extrusion length. */
  elevation: number;
  length: number;
  priority: number;
}
export type OpenEmsPrimitive = OpenEmsPrimitiveBox | OpenEmsPrimitivePoly;

export interface OpenEmsMaterial {
  name: string;
  /** A perfect conductor (CSXCAD <Metal>): for sheets thinner than a cell; otherwise a lossy material. */
  pec?: boolean;
  /** Relative permittivity (default 1). */
  epsilon?: number;
  /** Electric conductivity, S/m (default 0). */
  kappa?: number;
  primitives: OpenEmsPrimitive[];
}

export interface OpenEmsPort {
  /** 1-based; the probes are named after it. */
  number: number;
  name: string;
  /** Reference and lumped resistance, Ω. */
  z0: number;
  start: Vec3;
  stop: Vec3;
  /** Excitation direction; start and stop must differ along it. */
  dir: Axis;
}

export interface OpenEmsDeck {
  /** Drawing unit, metres (1e-6: coordinates in µm). */
  unit: number;
  fStartHz: number;
  fStopHz: number;
  /** xmin, xmax, ymin, ymax, zmin, zmax: "PEC", "PMC", "MUR" or "PML_<n>". */
  boundary: [string, string, string, string, string, string];
  materials: OpenEmsMaterial[];
  ports: OpenEmsPort[];
  /** Mesh lines, drawing units (smoothed with `smoothMeshLines`). */
  mesh: { x: number[]; y: number[]; z: number[] };
  /** Most timesteps, and the energy decay (e.g. 1e-4 = −40 dB) that ends the run sooner. */
  maxTimesteps: number;
  endCriteria: number;
}

const AXIS_INDEX: Record<Axis, number> = { x: 0, y: 1, z: 2 };
const n = (v: number) => (Number.isFinite(v) ? Number(v.toPrecision(10)).toString() : "0");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const pt = (tag: string, p: Vec3) => `<${tag} X="${n(p[0])}" Y="${n(p[1])}" Z="${n(p[2])}"/>`;
const box = (start: Vec3, stop: Vec3, priority: number) => `<Box Priority="${priority}">${pt("P1", start)}${pt("P2", stop)}</Box>`;

/** The probe file names of excitation `excite` (1-based) at port `port`. */
export const probeName = (excite: number, port: number, kind: "u" | "i") => `e${excite}_port_${kind}t${port}`;

/** Every probe file a job with `ports` ports leaves, in order (excitation, port, u then i). */
export function openEmsProbeFiles(ports: number): string[] {
  const out: string[] = [];
  for (let e = 1; e <= ports; e++) for (let k = 1; k <= ports; k++) out.push(probeName(e, k, "u"), probeName(e, k, "i"));
  return out;
}

/**
 * Mesh lines with no gap above `max` and cells that grow by at most `ratio` away from the small
 * features (the job of CSXCAD's SmoothMeshLines): lines closer than `merge` collapse into one;
 * each fixed line wants cells as small as its smallest neighbouring gap next to it, and every gap
 * fills with cells growing geometrically from both ends up to `max` (neighbouring cells stay
 * within about `ratio`, never more than 2×). Sorted, deduplicated.
 */
export function smoothMeshLines(lines: number[], max: number, ratio = 1.5, merge = 1e-3): number[] {
  if (!(max > 0)) throw new Error("The largest mesh step must be above zero.");
  if (!(ratio > 1)) throw new Error("The mesh grading ratio must be above 1.");
  const sorted = [...new Set(lines.filter(Number.isFinite))].sort((a, b) => a - b);
  const xs: number[] = [];
  for (const v of sorted) if (!xs.length || v - xs[xs.length - 1] > merge) xs.push(v);
  if (xs.length < 2) return xs;
  const gaps = xs.slice(1).map((x, i) => x - xs[i]);
  // The cell size each fixed line wants beside it: its smallest neighbouring gap, or what cells
  // growing by `ratio` from a smaller feature reach by then (c + (ratio − 1)·distance).
  const local = xs.map((_, i) => Math.min(max, gaps[i - 1] ?? Infinity, gaps[i] ?? Infinity));
  const want = xs.map((x, i) => Math.min(...local.map((c, j) => c + (ratio - 1) * Math.abs(x - xs[j]))));
  const out: number[] = [xs[0]];
  for (let i = 0; i < gaps.length; i++) {
    let left = xs[i], right = xs[i + 1];
    let sl = want[i], sr = want[i + 1];
    const tail: number[] = [];
    for (let guard = 0; guard < 1e6; guard++) {
      const rem = right - left;
      if (rem <= sl + sr) {
        // Finish: the rest in equal cells about the size the two sides have reached.
        const k = Math.max(1, Math.ceil(rem / Math.min(max, (sl + sr) / 2) - 1e-9));
        for (let j = 1; j < k; j++) out.push(left + (rem * j) / k);
        break;
      }
      if (sl <= sr) {
        left += sl;
        out.push(left);
        sl = Math.min(max, sl * ratio);
      } else {
        right -= sr;
        tail.unshift(right);
        sr = Math.min(max, sr * ratio);
      }
    }
    out.push(...tail, xs[i + 1]);
  }
  return out;
}

function primitiveXml(p: OpenEmsPrimitive): string {
  if (p.kind === "box") return box(p.start, p.stop, p.priority);
  const verts = p.points.map(([x, y]) => `<Vertex X1="${n(x)}" X2="${n(y)}"/>`).join("");
  return `<LinPoly Priority="${p.priority}" Elevation="${n(p.elevation)}" Length="${n(p.length)}" NormDir="2">${verts}</LinPoly>`;
}

/** The lumped port's parts, as openEMS.ports.LumpedPort makes them. */
function portXml(p: OpenEmsPort, excite: number, priority: number): string[] {
  const ny = AXIS_INDEX[p.dir];
  const direction = Math.sign(p.stop[ny] - p.start[ny]);
  if (!direction) throw new Error(`EM port ${p.name}: its start and stop are the same along ${p.dir}; give the port a length along its direction.`);
  if (!(p.z0 > 0)) throw new Error(`EM port ${p.name}: the reference impedance must be above zero.`);
  const out: string[] = [];
  out.push(`<LumpedElement Name="port_resist_${p.number}" Direction="${ny}" Caps="1" R="${n(p.z0)}"><Primitives>${box(p.start, p.stop, priority)}</Primitives></LumpedElement>`);
  if (excite === p.number) {
    const e: Vec3 = [0, 0, 0];
    e[ny] = -direction;
    out.push(`<Excitation Name="port_excite_${p.number}" Number="0" Enabled="1" Type="0" Excite="${e.map(n).join(",")}" Frequency="0" Delay="0"><Primitives>${box(p.start, p.stop, priority)}</Primitives></Excitation>`);
  }
  const mid = p.start.map((s, i) => (s + p.stop[i]) / 2) as Vec3;
  const uStart = [...mid] as Vec3, uStop = [...mid] as Vec3;
  uStart[ny] = p.start[ny];
  uStop[ny] = p.stop[ny];
  out.push(`<ProbeBox Name="${probeName(excite, p.number, "u")}" Number="0" Type="0" Weight="-1"><Primitives>${box(uStart, uStop, 0)}</Primitives></ProbeBox>`);
  const iStart = [...p.start] as Vec3, iStop = [...p.stop] as Vec3;
  iStart[ny] = iStop[ny] = mid[ny];
  out.push(`<ProbeBox Name="${probeName(excite, p.number, "i")}" Number="0" Type="1" Weight="${direction}" NormDir="${ny}"><Primitives>${box(iStart, iStop, 0)}</Primitives></ProbeBox>`);
  return out;
}

/** The deck for exciting port `excite` (1-based): the whole structure, every port, one source. */
export function openEmsDeckXml(deck: OpenEmsDeck, excite: number): string {
  if (!(deck.fStartHz >= 0 && deck.fStopHz > deck.fStartHz)) throw new Error("The openEMS sweep must go up: set a stop frequency above the start.");
  if (!deck.ports.some((p) => p.number === excite)) throw new Error(`The openEMS deck has no port ${excite} to excite.`);
  for (const ax of ["x", "y", "z"] as const) if (deck.mesh[ax].length < 2) throw new Error(`The openEMS mesh needs at least two ${ax} lines.`);
  const f0 = (deck.fStartHz + deck.fStopHz) / 2, fc = (deck.fStopHz - deck.fStartHz) / 2;
  const names = ["xmin", "xmax", "ymin", "ymax", "zmin", "zmax"];
  const lines = (tag: string, v: number[]) => `<${tag} Qty="${v.length}">${v.map(n).join(",")}</${tag}>`;
  const props: string[] = [];
  for (const m of deck.materials) {
    if (!m.primitives.length) continue;
    if (m.pec) {
      props.push(`<Metal Name="${esc(m.name)}"><Primitives>${m.primitives.map(primitiveXml).join("")}</Primitives></Metal>`);
      continue;
    }
    props.push(`<Material Name="${esc(m.name)}" Isotropy="1"><Property Epsilon="${n(m.epsilon ?? 1)}" Mue="1" Kappa="${n(m.kappa ?? 0)}" Sigma="0"/><Primitives>${m.primitives.map(primitiveXml).join("")}</Primitives></Material>`);
  }
  for (const p of deck.ports) props.push(...portXml(p, excite, 100));
  return [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>`,
    `<!-- written by Latchworks (core/em-openems.ts): port ${excite} of ${deck.ports.length} excited; run: openEMS <this file> -->`,
    `<openEMS>`,
    `  <FDTD NumberOfTimesteps="${Math.round(deck.maxTimesteps)}" endCriteria="${n(deck.endCriteria)}" f_max="${n(f0 + fc)}" OverSampling="4">`,
    `    <Excitation Type="0" f0="${n(f0)}" fc="${n(fc)}"/>`,
    `    <BoundaryCond ${names.map((k, i) => `${k}="${esc(deck.boundary[i])}"`).join(" ")}/>`,
    `  </FDTD>`,
    `  <ContinuousStructure CoordSystem="0">`,
    `    <RectilinearGrid DeltaUnit="${n(deck.unit)}" CoordSystem="0">`,
    `      ${lines("XLines", deck.mesh.x)}`,
    `      ${lines("YLines", deck.mesh.y)}`,
    `      ${lines("ZLines", deck.mesh.z)}`,
    `    </RectilinearGrid>`,
    `    <BackgroundMaterial Epsilon="1" Mue="1" Kappa="0" Sigma="0"/>`,
    `    <ParameterSet/>`,
    `    <Properties>`,
    ...props.map((p) => `      ${p}`),
    `    </Properties>`,
    `  </ContinuousStructure>`,
    `</openEMS>`,
    "",
  ].join("\n");
}

/** One probe file: the time (s) and value columns. Throws with a plain message when it is not one. */
export function parseOpenEmsProbe(text: string, name = "probe"): { t: Float64Array; v: Float64Array } {
  const t: number[] = [], v: number[] = [];
  let header: string | null = null;
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("%")) {
      header = line.slice(1).trim();
      continue;
    }
    const cols = line.split(/\s+/).map(Number);
    if (cols.length < 2 || !Number.isFinite(cols[0]) || !Number.isFinite(cols[1])) continue;
    t.push(cols[0]);
    v.push(cols[1]);
  }
  if (header !== null && !/^t\/s\b/.test(header)) throw new Error(`${name}: the columns are "${header}", not a time-domain probe (t/s first).`);
  if (t.length < 4) throw new Error(`${name} has ${t.length} samples: openEMS stopped before the pulse went through. Look at its log.`);
  return { t: Float64Array.from(t), v: Float64Array.from(v) };
}

/** The single-sided spectrum of a pulse at `freqs`: 2·Σ v(t)·e^{−jωt}·Δt (openEMS.utilities.DFT_time2freq). */
export function dftPulse(t: ArrayLike<number>, v: ArrayLike<number>, freqs: ArrayLike<number>): Complex[] {
  const dt = t.length > 1 ? t[1] - t[0] : 0;
  const out: Complex[] = [];
  for (let k = 0; k < freqs.length; k++) {
    const w = 2 * Math.PI * freqs[k];
    let re = 0, im = 0;
    for (let i = 0; i < t.length; i++) {
      const a = w * t[i];
      re += v[i] * Math.cos(a);
      im -= v[i] * Math.sin(a);
    }
    out.push({ re: 2 * re * dt, im: 2 * im * dt });
  }
  return out;
}

/** Linearly spaced frequencies, `points` of them from start to stop. */
export const linearFrequencies = (startHz: number, stopHz: number, points: number) =>
  Array.from({ length: Math.max(2, points) }, (_, i) => startHz + ((stopHz - startHz) * i) / (Math.max(2, points) - 1));

/**
 * S-parameters from the probes of every excitation: S[f][k][e] = b_k / a_e with the power waves
 * a = (U + Z·I) / (2√Z), b = (U − Z·I) / (2√Z) of each port's own reference impedance.
 * `probe(e, k, "u" | "i")` returns that probe's file text (null when it is missing).
 */
export function openEmsSParameters(ports: { number: number; z0: number }[], freqs: number[], probe: (excite: number, port: number, kind: "u" | "i") => string | null): Complex[][][] {
  const np = ports.length;
  const s: Complex[][][] = freqs.map(() => Array.from({ length: np }, () => Array.from({ length: np }, () => ({ re: 0, im: 0 }))));
  for (let e = 0; e < np; e++) {
    const waves = ports.map((p) => {
      const read = (kind: "u" | "i") => {
        const name = probeName(ports[e].number, p.number, kind);
        const text = probe(ports[e].number, p.number, kind);
        if (text === null) throw new Error(`openEMS left no ${name}. The run of port ${ports[e].number} stopped early: look at its log.`);
        const { t, v } = parseOpenEmsProbe(text, name);
        return dftPulse(t, v, freqs);
      };
      const u = read("u"), i = read("i");
      const sq = Math.sqrt(p.z0);
      return {
        a: u.map((x, f) => ({ re: (x.re + p.z0 * i[f].re) / (2 * sq), im: (x.im + p.z0 * i[f].im) / (2 * sq) })),
        b: u.map((x, f) => ({ re: (x.re - p.z0 * i[f].re) / (2 * sq), im: (x.im - p.z0 * i[f].im) / (2 * sq) })),
      };
    });
    const a = waves[e].a;
    for (let f = 0; f < freqs.length; f++) {
      const d = a[f].re * a[f].re + a[f].im * a[f].im;
      if (!(d > 0)) throw new Error(`Port ${ports[e].number} took no power at ${freqs[f]} Hz: the excitation's spectrum is empty there. Keep the sweep inside the pulse's band.`);
      for (let k = 0; k < np; k++) {
        const b = waves[k].b[f];
        s[f][k][e] = { re: (b.re * a[f].re + b.im * a[f].im) / d, im: (b.im * a[f].re - b.re * a[f].im) / d };
      }
    }
  }
  return s;
}
